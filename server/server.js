const http = require('http');
const path = require('path');
const express = require('express');
const crypto = require('crypto');
require('./async-errors'); // before any route: a failed async route must answer, not hang
const { fingerprint } = require('./private-settings');
const { pollReply } = require('./poll-payload');
const dns = require('dns');

try {
    dns.setDefaultResultOrder('ipv4first');
} catch (_) {}
const db = require('./db');
const push = require('./push');
const bossReport = require('../public/js/boss-report.js'); // same report logic as the browser panel
const BossNames = require('../public/js/boss-names.js'); // Thai boss names, shared with the browser
const RiftSchedule = require('../public/js/rift-schedule.js'); // rift dungeon timeline, shared with the browser
const Servers = require('./servers'); // game servers: every page and write is scoped to one

const app = express();
const pkg = require('../package.json');
const APP_VERSION = `v${pkg.version || '1.2.0'}`;
const INERTIA_VERSION = '55c7f37e0516ec0f9ab5340e89e90c20';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const PRE_SPAWN_ALERT_WINDOW_MS = 5 * 60 * 1000;
const loginAttempts = new Map();
const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

// Vercel's proxy sets x-vercel-forwarded-for / x-real-ip to the real client address
// (clients cannot spoof them). Without this every user shares the proxy's address.
function clientIp(req) {
    if (process.env.VERCEL) {
        const forwarded = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || '').split(',')[0].trim();
        if (forwarded) return forwarded;
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
}

// Counts only failed logins, so a busy clan logging in from one place is not locked out.
// Per-instance memory only: no Firebase traffic is added to the login path.
function limitLogin(req, res, next) {
    const key = clientIp(req);
    const now = Date.now();
    const recent = (loginAttempts.get(key) || []).filter(time => now - time < LOGIN_FAILURE_WINDOW_MS);
    if (recent.length) loginAttempts.set(key, recent); else loginAttempts.delete(key);
    if (recent.length >= LOGIN_MAX_FAILURES) {
        const message = 'Too many failed attempts — กรุณารอ 10 นาทีแล้วลองใหม่';
        if (req.method === 'POST' && req.path === '/login' && !req.headers['x-inertia'] && !req.is('json')) {
            return res.status(429).send(renderLoginHtml({ component: 'auth/login', props: { errors: { password: message } } }, 'Boss Tracker'));
        }
        return res.status(429).json({ success: false, message });
    }
    res.on('finish', () => {
        if (res.statusCode === 401 || res.statusCode === 422) {
            const list = loginAttempts.get(key) || [];
            list.push(Date.now());
            loginAttempts.set(key, list);
        }
    });
    next();
}

let cachedSessionSecret = null;
function sessionSecret() {
    if (cachedSessionSecret) return cachedSessionSecret;
    let source = process.env.SESSION_SECRET || '';
    if (!source && process.env.FIREBASE_SERVICE_ACCOUNT) {
        try {
            const raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
            const credential = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
            source = `${credential.project_id}:${credential.client_email}:${credential.private_key}`;
        } catch (_) {}
    }
    if (!source) {
        try {
            const credential = require('./cloud-credentials').getCredentials();
            if (credential) source = `${credential.project_id}:${credential.client_email}:${credential.private_key}`;
        } catch (_) {}
    }
    // Stable local fallback; production normally uses one of the credentials above.
    if (!source) source = `boss-timel2m:${__dirname}:session`;
    cachedSessionSecret = crypto.createHash('sha256').update(source).digest();
    return cachedSessionSecret;
}

// Game servers (owner 2026-12-15): Admin has the server bar and sees every server; each server
// has its own Member password (settings.servers[id].memberPasswordHash). A Member session made
// with it carries the server and sees only that server; changing the password or deleting the
// server ends it like any password change.
function getPasswordFingerprint(role, guestId = null, serverId = null) {
    const settings = db.getSettings() || {};
    // Running from the Google Sheets copy: it holds no password hashes, only these fingerprints.
    const backupChecks = db.isBackupSnapshot() ? (settings.sessionChecks || {}) : null;
    if (serverId && serverId !== 'main' && role !== 'guest') {
        if (backupChecks) return backupChecks[`${role}:${serverId}`] || null;
        const entry = Servers.rawServers(settings)[serverId];
        const raw = entry && role === 'member' ? entry.memberPasswordHash : null;
        if (!raw) return null;
        return fingerprint(`${role}:${serverId}`, raw);
    }
    if (role === 'admin' || role === 'member') {
        if (backupChecks) return backupChecks[role] || null;
        return fingerprint(role, settings[`${role}PasswordHash`] || settings[`${role}Password`] || '');
    }
    if (role === 'guest') {
        const tempPasswords = settings.temporaryPasswords || [];
        const entry = tempPasswords.find(t => t.id === guestId);
        if (!entry) return null;
        if (new Date(entry.expiresAt).getTime() <= Date.now()) return null;
        if ((entry.server_id || null) !== (serverId && serverId !== 'main' ? serverId : null)) return null;
        const raw = entry.passwordHash || entry.password || '';
        return fingerprint(`guest:${entry.id}`, raw);
    }
    return null;
}

function createSession(role, maxAgeSeconds = SESSION_MAX_AGE_SECONDS, extra = {}) {
    const effectiveAge = Math.max(60, Number(maxAgeSeconds) || SESSION_MAX_AGE_SECONDS);
    const pfp = extra.pfp || getPasswordFingerprint(role, extra.guestId, extra.server);
    const payloadData = {
        role,
        exp: Date.now() + effectiveAge * 1000,
        pfp: pfp || ''
    };
    if (extra.guestId) payloadData.guestId = extra.guestId;
    if (extra.server && extra.server !== 'main') payloadData.server = String(extra.server);
    const payload = Buffer.from(JSON.stringify(payloadData)).toString('base64url');
    const signature = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
    return `${payload}.${signature}`;
}

function readSession(value) {
    if (!value || !value.includes('.')) return null;
    const [payload, signature] = value.split('.');
    const expected = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
    if (!signature || signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!['admin', 'member', 'guest'].includes(data.role) || Number(data.exp) <= Date.now()) return null;
        
        // Enforce password fingerprint validation to immediately invalidate sessions when password changes
        const currentPfp = getPasswordFingerprint(data.role, data.guestId, data.server || null);
        if (!currentPfp || data.pfp !== currentPfp) return null;

        return data;
    } catch (_) {
        return null;
    }
}

app.set('createSession', createSession);
app.set('readSession', readSession);
app.set('getPasswordFingerprint', getPasswordFingerprint);
app.set('passwordInUse', (...args) => passwordInUse(...args));
app.set('currentServerId', (req) => currentServer(req).id);
push.configure({ getPasswordFingerprint });

function verifyPassword(password, plaintext, storedHash) {
    if (plaintext && password === plaintext) return true;
    if (!storedHash) return false;
    if (storedHash.startsWith('scrypt$')) {
        const [, salt, expectedHex] = storedHash.split('$');
        if (!salt || !expectedHex) return false;
        const actual = crypto.scryptSync(password, salt, 64);
        const expected = Buffer.from(expectedHex, 'hex');
        return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    const legacyHash = crypto.createHash('sha256').update(password).digest('hex');
    return legacyHash === storedHash;
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

// Middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
});

// The dashboard (Inertia) shows a page reply in a pop-up, which is how Admin sees that a change
// failed. A JSON reply would appear there as raw text.
function sendMessagePage(res, message) {
    res.type('html').send(`<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Boss Tracker</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#fff;font-family:system-ui}main{max-width:420px;padding:24px;text-align:center;line-height:1.7}strong{color:#fbbf24}</style></head><body><main><strong>⚠️</strong><p>${escapeHtml(message)}</p></main></body></html>`);
}

app.use((req, res, next) => {
    const json = res.json.bind(res);
    if (req.headers['x-inertia']) res.json = body => (res.statusCode >= 400 && body?.message ? sendMessagePage(res, body.message) : json(body));
    next();
});

// Safe JSON parse error handler
app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
        return res.status(400).json({ error: 'Malformed JSON payload' });
    }
    next(err);
});

// Request Logger
app.use((req, res, next) => {
    console.log(`[REQ] ${req.method} ${req.url} (Inertia: ${req.headers['x-inertia'] || 'no'})`);
    next();
});

// Cookie Parser Middleware
app.use((req, res, next) => {
    const header = req.headers.cookie;
    req.cookies = {};
    if (header) {
        header.split(';').forEach(c => {
            const parts = c.trim().split('=');
            if (parts[0]) {
                const value = parts.slice(1).join('=') || '';
                try {
                    req.cookies[parts[0]] = decodeURIComponent(value);
                } catch (_) {
                    req.cookies[parts[0]] = value; // not ours: never refuse the page for it
                }
            }
        });
    }
    // Set XSRF-TOKEN cookie if missing
    if (!req.cookies['XSRF-TOKEN']) {
        const token = 'eyJpdiI6InhzcmZfdG9rZW4iLCJ2YWx1ZSI6InhzcmZfdmFsdWUifQ==';
        res.setHeader('Set-Cookie', `XSRF-TOKEN=${token}; Path=/; SameSite=Lax`);
        req.cookies['XSRF-TOKEN'] = token;
    }
    next();
});

// Serve static assets from public (do not serve index.html on root)
const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir, { index: false }));

// Firebase initialization guard middleware: Ensure cloud DB is ready
let firebaseInitPromise = null;
app.use(async (req, res, next) => {
    if (req.path.startsWith('/assets/') || req.path.startsWith('/sound/') || req.path.endsWith('.ico') || req.path.endsWith('.png') || req.path.endsWith('.jpg') || req.path.endsWith('.css') || req.path.endsWith('.js')) {
        return next();
    }
    if (!firebaseInitPromise) {
        firebaseInitPromise = (async () => {
            await db.initFirebase();
            if (process.env.VERCEL) {
                await db.ensureCloudDataReady();
            }
        })();
    }
    try {
        await firebaseInitPromise;
    } catch (e) {
        console.error('[Firebase Init Middleware Error]:', e.message);
    }
    if (process.env.VERCEL && !db.isCloudDataReady()) {
        // Cold start only: the first load attempt may lose the race with the RTDB listener.
        // Once the snapshot is loaded this branch is skipped, so normal requests add no reads.
        try {
            await db.ensureCloudDataReady();
        } catch (_) {}
        // Until the cloud snapshot is loaded the cache is the bundled store.json (old
        // passwords and timers). Refuse writes rather than copy it over Firebase. Login
        // handles this case itself so it can show a message on the form.
        if (!db.isCloudDataReady() && isCloudWriteRequest(req)) {
            res.set('Retry-After', '3');
            return res.status(503).json({ success: false, notReady: true, message: 'Server is starting. Try again in a few seconds. / ระบบกำลังเริ่มต้น กรุณาลองใหม่ในไม่กี่วินาที' });
        }
    }
    db.keepListening();
    // A change is worked out from the cache, so the cache must be current first.
    if (isCloudWriteRequest(req) && !(await db.catchUp())) return next(Object.assign(new Error('Firebase did not answer'), { code: 'CLOUD_WRITE_FAILED' }));
    next();
});

function isCloudWriteRequest(req) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
    return !['/login', '/logout', '/analytics/heartbeat', '/api/push/tick'].includes(req.path);
}

// Mount REST API
app.use('/api/v1', requireSession, requireSameOrigin, require('./routes/api'));
app.use('/api/settings', requireSession, requireSameOrigin, require('./routes/settings'));

// Helper: Escape HTML for data-page attribute
function escapeHtml(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function renderLoginHtml(pageData, title) {
    const error = escapeHtml(String(pageData?.props?.errors?.password || ''));
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Log in - ${escapeHtml(title)}</title><link rel="icon" href="/favicon.png" type="image/png"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/favicon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="BossTracker">
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#070708;color:#fff;font-family:system-ui,sans-serif}
.login{position:relative;width:min(360px,calc(100vw - 32px));padding:26px;border:1px solid #3f3f46;border-radius:18px;background:#101012;box-shadow:0 24px 70px #000}
.lang-toggle{position:absolute;top:18px;right:18px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.18);color:#38bdf8;padding:4px 8px;border-radius:6px;font-size:11px;font-weight:700;cursor:pointer;transition:all .15s}
.lang-toggle:hover{background:rgba(56,189,248,0.15);border-color:rgba(56,189,248,0.35);color:#7dd3fc}
.brand{text-align:center;color:#d97706;font-weight:800;margin-bottom:22px}
.tabs{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:18px}
.tabs label{padding:9px;text-align:center;border-radius:8px;background:#18181b;cursor:pointer;font-size:12px;font-weight:700;user-select:none;-webkit-user-select:none}
.tabs input{position:absolute;opacity:0}
.tabs label.active, .tabs label:has(input:checked){background:#78350f;color:#fcd34d}
.field{display:block;margin-bottom:7px;color:#a1a1aa;font-size:11px;font-weight:700}
.pwd-wrap{position:relative;width:100%}
.password{width:100%;padding:12px;padding-right:44px;border:1px solid #52525b;border-radius:9px;background:#09090b;color:#fff;font-size:16px}
.pwd-toggle{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:transparent;border:0;color:#a1a1aa;cursor:pointer;padding:6px;font-size:16px;user-select:none;-webkit-user-select:none}
.submit{width:100%;margin-top:16px;padding:12px;border:0;border-radius:9px;background:#d97706;color:#fff;font-weight:800;cursor:pointer}
.submit:disabled{opacity:.55}
.error{margin:12px 0 0;color:#f87171;font-size:13px}
.note{margin-top:14px;color:#71717a;text-align:center;font-size:11px}
</style></head><body><main class="login">
<button type="button" class="lang-toggle" id="login-lang-btn" onclick="toggleLoginLang()">🌐 EN</button>
<div class="brand">#madebyelon</div>
<form method="post" action="/login" onsubmit="this.querySelector('button').disabled=true;this.querySelector('button').textContent=window.loginLang==='th'?'กำลังเข้าสู่ระบบ...':'Signing in...'">
<div class="tabs"><label class="active"><input type="radio" name="name" value="kain7" checked>MEMBER</label><label><input type="radio" name="name" value="guest">GUEST</label><label><input type="radio" name="name" value="admin">ADMIN</label></div>
<label class="field" id="label-pwd" for="password">PASSWORD</label>
<div class="pwd-wrap">
<input class="password" id="password" name="password" type="password" required autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="text" placeholder="Enter password" autofocus onkeydown="if(event.key==='Enter'){event.preventDefault();this.form.requestSubmit()}">
<button type="button" class="pwd-toggle" id="btn-toggle-pwd" onclick="togglePasswordVisibility()" title="Show/Hide Password">👁️</button>
</div>
${error ? `<p class="error">${error}</p>` : ''}
<button class="submit" id="btn-submit" type="submit">SIGN IN</button>
</form><div class="note" id="login-footer-note">Boss Tracker ${APP_VERSION}</div></main>
<script>
window.loginLang = localStorage.getItem('tracker_lang') === 'th' ? 'th' : 'en';
function togglePasswordVisibility() {
    const pwd = document.getElementById('password');
    const btn = document.getElementById('btn-toggle-pwd');
    if (!pwd) return;
    if (pwd.type === 'password') {
        pwd.type = 'text';
        if (btn) btn.textContent = '🙈';
    } else {
        pwd.type = 'password';
        if (btn) btn.textContent = '👁️';
    }
}
function updateLoginLangUi() {
    const isTh = window.loginLang === 'th';
    document.documentElement.lang = window.loginLang;
    const btn = document.getElementById('login-lang-btn');
    if (btn) {
        btn.textContent = isTh ? '🌐 TH' : '🌐 EN';
        btn.title = isTh ? 'ภาษา: ไทย (กดเพื่อเปลี่ยนเป็น English)' : 'Language: English (Click to switch to Thai)';
    }
    const lbl = document.getElementById('label-pwd');
    if (lbl) lbl.textContent = isTh ? 'รหัสผ่าน (PASSWORD)' : 'PASSWORD';
    const pwdInput = document.getElementById('password');
    if (pwdInput) pwdInput.placeholder = isTh ? 'กรอกรหัสผ่าน' : 'Enter password';
    const subBtn = document.getElementById('btn-submit');
    if (subBtn && !subBtn.disabled) subBtn.textContent = isTh ? 'เข้าสู่ระบบ' : 'SIGN IN';
    const note = document.getElementById('login-footer-note');
    if (note) note.textContent = isTh ? 'ระบบติดตามบอส ${APP_VERSION}' : 'Boss Tracker ${APP_VERSION}';
}
function toggleLoginLang() {
    window.loginLang = window.loginLang === 'th' ? 'en' : 'th';
    localStorage.setItem('tracker_lang', window.loginLang);
    updateLoginLangUi();
}
document.querySelectorAll('.tabs input[type="radio"]').forEach(r => {
    r.addEventListener('change', () => {
        document.querySelectorAll('.tabs label').forEach(l => l.classList.remove('active'));
        if (r.checked && r.parentElement) r.parentElement.classList.add('active');
    });
});
updateLoginLangUi();
</script>
</body></html>`;
}

// Helper: HTML page wrapper matching boss.kain7.com exactly
function renderHtml(pageData, title = '#Kain7') {
    if (pageData?.component === 'auth/login') return renderLoginHtml(pageData, title);
    const jsonStr = escapeHtml(JSON.stringify(pageData));
    const isDashboard = Boolean(pageData && pageData.component === 'dashboard');
    const userRole = (pageData && pageData.props && pageData.props.auth && pageData.props.auth.user && pageData.props.auth.user.role) || 'guest';
    const isAdmin = userRole === 'admin';
    // Game servers: the Member password box belongs to the server being viewed (owner 2026-12-15).
    const viewedServerId = (pageData && pageData.props && pageData.props.currentServer) || 'main';
    const viewedServer = ((pageData && pageData.props && pageData.props.servers) || []).find(s => s.id === viewedServerId) || null;
    const viewedServerName = escapeHtml((viewedServer && viewedServer.name) || '');
    const viewedIsMain = viewedServerId === 'main';

    const adminPasswordSnippet = isAdmin ? `
    <style>
        /* Ensure Settings Dialog has comfortable width and does not clip or overflow */
        div[role="dialog"] {
            max-width: 520px !important;
            width: min(520px, calc(100vw - 24px)) !important;
        }

        /* Dedicated System Settings Sub-Bar placed neatly below React top tabs */
        #custom-admin-tabs-subbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 6px;
            padding: 8px 12px;
            background: rgba(0, 0, 0, 0.45);
            border-bottom: 1px solid rgba(255, 255, 255, 0.1);
            box-sizing: border-box;
            width: 100%;
        }

        .custom-admin-tab-btn {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 4px 10px;
            border-radius: 6px;
            font-size: 11px;
            font-weight: 500;
            color: rgba(255, 255, 255, 0.75);
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid rgba(255, 255, 255, 0.12);
            cursor: pointer;
            transition: all 0.15s ease;
            user-select: none;
            white-space: nowrap;
        }

        .custom-admin-tab-btn:hover {
            background: rgba(255, 255, 255, 0.12);
            color: #fff;
            border-color: rgba(255, 255, 255, 0.25);
        }

        .custom-admin-tab-btn.active {
            background: rgba(245, 158, 11, 0.22) !important;
            color: #fbbf24 !important;
            border-color: #f59e0b !important;
            font-weight: 700 !important;
            box-shadow: 0 0 10px rgba(245, 158, 11, 0.25) !important;
        }

        /* Embedded Admin Settings Panel inside main React Settings Modal */
        .admin-embedded-panel {
            width: 100%;
            max-height: 65vh;
            overflow-y: auto;
            padding: 14px 18px 24px 18px;
            box-sizing: border-box;
            color: #fff;
            animation: fadeInAdminPanel 0.15s ease;
        }
        @keyframes fadeInAdminPanel {
            from { opacity: 0; transform: translateY(4px); }
            to { opacity: 1; transform: translateY(0); }
        }
        .admin-embedded-panel::-webkit-scrollbar {
            width: 6px;
        }
        .admin-embedded-panel::-webkit-scrollbar-track {
            background: transparent;
        }
        .admin-embedded-panel::-webkit-scrollbar-thumb {
            background: rgba(255, 255, 255, 0.15);
            border-radius: 9999px;
        }
        .admin-embedded-panel::-webkit-scrollbar-thumb:hover {
            background: rgba(255, 255, 255, 0.25);
        }

        .settings-tab-pane {
            display: none;
            animation: fadeInAdminPane 0.15s ease;
        }
        .settings-tab-pane.active {
            display: block;
        }
        @keyframes fadeInAdminPane {
            from { opacity: 0; }
            to { opacity: 1; }
        }
        .pwd-group {
            margin-bottom: 14px;
        }
        .pwd-label-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 6px;
        }
        .pwd-label {
            font-size: 12px;
            font-weight: 600;
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .pwd-badge {
            font-size: 10px;
            padding: 2px 6px;
            border-radius: 4px;
            background: rgba(255, 255, 255, 0.08);
            color: rgba(255, 255, 255, 0.6);
            border: 1px solid rgba(255, 255, 255, 0.1);
        }
        .pwd-input-wrap {
            position: relative;
            display: flex;
            align-items: center;
        }
        .pwd-input {
            width: 100%;
            background: #09090b;
            border: 1px solid rgba(255, 255, 255, 0.15);
            border-radius: 8px;
            padding: 9px 42px 9px 12px;
            font-size: 13px;
            color: #fff;
            box-sizing: border-box;
            outline: none;
            transition: border-color 0.2s, box-shadow 0.2s;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }
        .pwd-input:focus {
            border-color: #f59e0b;
            box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.25);
        }
        .pwd-toggle-eye {
            position: absolute;
            right: 10px;
            background: none;
            border: none;
            color: rgba(255, 255, 255, 0.4);
            cursor: pointer;
            padding: 4px;
            font-size: 14px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: color 0.15s;
        }
        .pwd-toggle-eye:hover { color: #fff; }
        .pwd-subhint {
            margin: 5px 0 0 0;
            font-size: 10.5px;
            color: rgba(255, 255, 255, 0.4);
            line-height: 1.4;
        }
        .pwd-alert {
            display: none;
            padding: 9px 12px;
            border-radius: 8px;
            font-size: 11px;
            margin-bottom: 12px;
            line-height: 1.4;
        }
        .pwd-alert.success {
            display: block;
            background: rgba(16, 185, 129, 0.15);
            border: 1px solid rgba(16, 185, 129, 0.4);
            color: #34d399;
        }
        .pwd-alert.error {
            display: block;
            background: rgba(239, 68, 68, 0.15);
            border: 1px solid rgba(239, 68, 68, 0.4);
            color: #f87171;
        }
        .pwd-cloud-notice {
            display: flex;
            align-items: center;
            gap: 6px;
            background: rgba(56, 189, 248, 0.08);
            border: 1px solid rgba(56, 189, 248, 0.2);
            border-radius: 8px;
            padding: 8px 12px;
            font-size: 11px;
            color: #7dd3fc;
            margin-top: 14px;
        }
        .pwd-footer {
            display: flex;
            justify-content: flex-end;
            align-items: center;
            gap: 10px;
            border-top: 1px solid rgba(255, 255, 255, 0.1);
            padding-top: 14px;
            margin-top: 16px;
            flex-shrink: 0;
        }
        .pwd-btn-cancel {
            background: none;
            border: none;
            color: rgba(255, 255, 255, 0.6);
            font-size: 12px;
            font-weight: 500;
            padding: 7px 14px;
            border-radius: 8px;
            cursor: pointer;
            transition: all 0.15s;
        }
        .pwd-btn-cancel:hover {
            color: #fff;
            background: rgba(255, 255, 255, 0.08);
        }
        .pwd-server-name { color: #e0f2fe; }
        .pwd-server-note { color: #7dd3fc !important; }
        .pwd-save-row {
            display: flex;
            justify-content: flex-end;
            margin-top: 8px;
        }
        .pwd-btn-save.pwd-btn-save-member {
            background: linear-gradient(135deg, #38bdf8, #0284c7);
        }
        .pwd-btn-save {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: linear-gradient(135deg, #f59e0b, #d97706);
            color: #09090b;
            font-size: 12px;
            font-weight: 700;
            padding: 7px 18px;
            border: none;
            border-radius: 8px;
            cursor: pointer;
            box-shadow: 0 4px 15px rgba(245, 158, 11, 0.35);
            transition: all 0.15s;
        }
        .pwd-btn-save:hover {
            filter: brightness(1.1);
            transform: translateY(-1px);
        }
        .pwd-btn-secondary {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(255, 255, 255, 0.08);
            border: 1px solid rgba(255, 255, 255, 0.2);
            color: #fff;
            font-size: 11px;
            font-weight: 600;
            padding: 7px 14px;
            border-radius: 8px;
            cursor: pointer;
            transition: all 0.15s;
        }
        .pwd-btn-secondary:hover {
            background: rgba(255, 255, 255, 0.15);
            border-color: rgba(255, 255, 255, 0.35);
        }

        /* Guest table styling */
        .guest-table-wrap {
            max-height: 220px;
            overflow-y: auto;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 8px;
            margin-top: 12px;
        }
        .guest-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 11px;
            text-align: left;
        }
        .guest-table th {
            background: #18181b;
            padding: 8px 10px;
            font-weight: 600;
            color: rgba(255, 255, 255, 0.6);
            border-bottom: 1px solid rgba(255, 255, 255, 0.1);
            position: sticky;
            top: 0;
        }
        .guest-table td {
            padding: 8px 10px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.06);
            color: rgba(255, 255, 255, 0.85);
        }
        .guest-status-badge {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 6px;
            border-radius: 4px;
            font-size: 9.5px;
            font-weight: 600;
        }
        .guest-status-badge.active {
            background: rgba(34, 197, 94, 0.15);
            color: #4ade80;
            border: 1px solid rgba(34, 197, 94, 0.3);
        }
        .guest-status-badge.expired {
            background: rgba(239, 68, 68, 0.15);
            color: #f87171;
            border: 1px solid rgba(239, 68, 68, 0.3);
        }

        /* PIN Lock Box */
        .pin-lock-card {
            background: rgba(245, 158, 11, 0.08);
            border: 1px solid rgba(245, 158, 11, 0.3);
            border-radius: 12px;
            padding: 16px;
            text-align: center;
            margin: 10px 0;
        }

    </style>

    <div id="admin-settings-embedded-panel" class="admin-embedded-panel" style="display:none;">
        <div id="pwd-alert-box" class="pwd-alert"></div>

            <!-- Member Unlock Form if not yet authenticated as Admin -->
            <div id="pwd-verify-admin-section" style="${isAdmin ? 'display:none;' : 'display:block;'}">
                <div style="background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.35); border-radius: 10px; padding: 14px; margin-bottom: 16px;">
                    <p style="margin: 0 0 6px 0; font-size: 13px; font-weight: 700; color: #fbbf24;" data-i18n="verify_admin_title">🛡️ Admin Verification</p>
                    <p style="margin: 0 0 12px 0; font-size: 11px; color: rgba(255,255,255,0.7); line-height: 1.5;" data-i18n="verify_admin_desc">
                        Currently in Member/Guest mode. Please enter Admin password to unlock:
                    </p>
                    <div style="display:flex; gap:8px;">
                        <input type="password" id="modal-input-verify-admin" placeholder="Current Admin password" data-i18n-ph="verify_admin_ph" class="pwd-input" style="flex:1;">
                        <button type="button" class="pwd-btn-save" style="padding: 8px 16px; white-space: nowrap;" onclick="verifyAdminAndUnlock()" title="Verify Admin" data-i18n-title="verify_btn_title" data-i18n="verify_btn">🔓 Verify</button>
                    </div>
                    <div id="pwd-verify-error" style="color: #f87171; font-size: 11px; margin-top: 8px; display: none;"></div>
                </div>
            </div>

            <!-- TAB 1: SYSTEM PASSWORDS -->
            <div id="tab-pane-passwords" class="settings-tab-pane active" style="${isAdmin ? '' : 'display:none;'}">
                <div class="pwd-group">
                    <div class="pwd-label-row">
                        <span class="pwd-label" style="color: #fbbf24;" data-i18n="admin_pwd_label">🛡️ Admin Password</span>
                        <span class="pwd-badge" data-i18n="admin_badge">System Control</span>
                    </div>
                    <div class="pwd-input-wrap">
                        <input type="password" id="modal-input-admin-pwd" class="pwd-input" placeholder="New password (min 8 chars)" data-i18n-ph="admin_pwd_ph" autocomplete="off">
                        <button type="button" class="pwd-toggle-eye" onclick="togglePwdVisibility('modal-input-admin-pwd', this)" title="Show/Hide">👁️</button>
                    </div>
                    <p class="pwd-subhint" data-i18n="admin_pwd_hint">For Admin mode: record boss kill times, add/delete bosses, manage events</p>
                    <div class="pwd-save-row">
                        <button type="button" id="btn-save-admin-pwd" class="pwd-btn-save" onclick="submitAdminPasswords('admin')">
                            <span data-i18n="save_admin_pwd_btn">💾 Save Admin password</span>
                        </button>
                    </div>
                </div>

                <div class="pwd-group" style="margin-top: 14px;">
                    <div class="pwd-label-row">
                        <span class="pwd-label" style="color: #38bdf8;"><span data-i18n="member_pwd_label">👥 Member Password</span>${viewedServerName ? ` · <span class="pwd-server-name">${viewedServerName}</span>` : ''}</span>
                        <span class="pwd-badge" data-i18n="member_badge">View Access</span>
                    </div>
                    <div class="pwd-input-wrap">
                        <input type="password" id="modal-input-member-pwd" class="pwd-input" placeholder="New password (min 8 chars)" data-i18n-ph="member_pwd_ph" autocomplete="off">
                        <button type="button" class="pwd-toggle-eye" onclick="togglePwdVisibility('modal-input-member-pwd', this)" title="Show/Hide">👁️</button>
                    </div>
                    <p class="pwd-subhint" data-i18n="member_pwd_hint">For clan members: view boss timetable, countdown timers, and audio alerts</p>
                    <p class="pwd-subhint pwd-server-note" data-i18n="${viewedIsMain ? 'member_pwd_main_note' : 'member_pwd_server_note'}">${viewedIsMain ? 'This is the main server\'s Member password. Each other server sets its own on its own page.' : 'This password opens only this server. The main server and other servers keep their own.'}</p>
                    <div class="pwd-save-row">
                        <button type="button" id="btn-save-member-pwd" class="pwd-btn-save pwd-btn-save-member" onclick="submitAdminPasswords('member')">
                            <span data-i18n="save_member_pwd_btn">💾 Save Member password</span>
                        </button>
                    </div>
                </div>

                <div class="pwd-cloud-notice">
                    <span>☁️</span>
                    <span data-i18n="pwd_cloud_notice">Changes will sync to Firebase Cloud automatically</span>
                </div>

                <div class="pwd-footer">
                    <button type="button" class="pwd-btn-cancel" onclick="closeAdminPwdModal()" data-i18n="cancel_btn">Cancel</button>
                </div>
            </div>

            <!-- TAB 2: GUEST ACCESS -->
            <div id="tab-pane-guest" class="settings-tab-pane">
                <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 14px; margin-bottom: 14px;">
                    <div style="font-size: 12px; font-weight: 700; color: #a855f7; margin-bottom: 8px; display: flex; align-items: center; gap: 6px;">
                        <span>🎟️</span><span data-i18n="guest_section_title">Generate Temporary Passwords (Guest Access)</span>
                    </div>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px;">
                        <div>
                            <label style="display:block; font-size:10.5px; color:#a1a1aa; margin-bottom:4px;" data-i18n="guest_label_field">Name / Note</label>
                            <input type="text" id="guest-input-label" class="pwd-input" placeholder="e.g. Guest #1 / Friend" data-i18n-ph="guest_label_ph" style="padding-right:12px;">
                        </div>
                        <div>
                            <label style="display:block; font-size:10.5px; color:#a1a1aa; margin-bottom:4px;" data-i18n="guest_duration_field">Expiration Duration</label>
                            <select id="guest-input-duration" class="pwd-input" style="padding-right:12px; cursor:pointer;">
                                <option value="1" data-i18n="guest_dur_1">1 Hour (1 hr)</option>
                                <option value="6" data-i18n="guest_dur_6">6 Hours (6 hrs)</option>
                                <option value="12" data-i18n="guest_dur_12">12 Hours (12 hrs)</option>
                                <option value="24" data-i18n="guest_dur_24" selected>1 Day (24 hrs)</option>
                                <option value="72" data-i18n="guest_dur_72">3 Days (72 hrs)</option>
                                <option value="168" data-i18n="guest_dur_168">7 Days (1 week)</option>
                            </select>
                        </div>
                    </div>
                    <div>
                        <label style="display:block; font-size:10.5px; color:#a1a1aa; margin-bottom:4px;" data-i18n="guest_pwd_field">Guest Password (or generate random)</label>
                        <div style="display:flex; gap:8px;">
                            <input type="text" id="guest-input-pwd" class="pwd-input" placeholder="Type password or generate random" data-i18n-ph="guest_pwd_ph" style="flex:1;">
                            <button type="button" class="pwd-btn-secondary" onclick="generateRandomGuestPassword()" data-i18n="guest_random_btn" title="Generate Random">🎲 Random</button>
                            <button type="button" class="pwd-btn-save" onclick="createGuestPassword()" style="white-space:nowrap;" data-i18n="guest_create_btn">➕ Create</button>
                        </div>
                    </div>
                </div>

                <div style="font-size: 11.5px; font-weight: 700; color: rgba(255,255,255,0.7); margin-top: 10px; display: flex; justify-content: space-between; align-items: center;">
                    <span data-i18n="guest_table_title">📋 All Temporary Passwords</span>
                    <button type="button" class="pwd-btn-secondary" style="padding: 3px 8px; font-size: 10px;" onclick="fetchGuestPasswords()" data-i18n="guest_refresh_btn">🔄 Refresh</button>
                </div>
                <div class="guest-table-wrap">
                    <table class="guest-table">
                        <thead>
                            <tr>
                                <th data-i18n="guest_col_name">Name / Note</th>
                                <th data-i18n="guest_col_pwd">Password</th>
                                <th data-i18n="guest_col_expires">Expires</th>
                                <th data-i18n="guest_col_status">Status</th>
                                <th style="text-align:right;" data-i18n="guest_col_action">Actions</th>
                            </tr>
                        </thead>
                        <tbody id="guest-table-body">
                            <tr><td colspan="5" style="text-align:center; padding:16px; color:#71717a;" data-i18n="guest_loading">Loading...</td></tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <!-- TAB 3: GOOGLE SHEETS (PROTECTED ACCESS) -->
            <div id="tab-pane-sheets" class="settings-tab-pane">
                <!-- Lock screen -->
                <div id="sheets-locked-view" class="pin-lock-card">
                    <div style="font-size: 32px; margin-bottom: 8px;">🔒</div>
                    <div style="font-size: 14px; font-weight: 700; color: #fbbf24; margin-bottom: 6px;" data-i18n="sheets_lock_title">Protected Configuration Area</div>
                    <p style="font-size: 11px; color: rgba(255,255,255,0.7); margin: 0 0 14px 0; line-height: 1.5;" data-i18n="sheets_lock_desc">
                        Parallel Google Sheets database settings are protected. Enter password to access:
                    </p>
                    <div style="display:flex; gap:8px; max-width: 320px; margin: 0 auto;">
                        <input type="password" id="input-sheets-pin" class="pwd-input" placeholder="Enter password..." data-i18n-ph="sheets_lock_ph" style="text-align:center;" onkeydown="if(event.key==='Enter')verifySheetsPin()">
                        <button type="button" id="btn-verify-sheets-pin" class="pwd-btn-save" onclick="verifySheetsPin()" style="white-space:nowrap;" data-i18n="sheets_unlock_btn">🔓 Unlock</button>
                    </div>
                    <div id="sheets-pin-error" style="color: #f87171; font-size: 11px; margin-top: 8px; display: none;"></div>
                </div>

                <!-- Unlocked Configuration Form -->
                <div id="sheets-unlocked-view" style="display: none;">
                    <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; font-size: 11px; display:flex; justify-content:space-between; align-items:center;">
                        <div>
                            <span style="color: #34d399; font-weight: 700;" data-i18n="sheets_unlocked_badge">🔓 Unlocked</span>
                            <span id="sheets-live-status" style="margin-left: 8px; color: rgba(255,255,255,0.7);">Checking status...</span>
                        </div>
                        <button type="button" class="pwd-btn-secondary" style="padding: 2px 8px; font-size: 9.5px;" onclick="lockSheetsView()" data-i18n="sheets_lock_btn">🔒 Lock</button>
                    </div>

                    <div class="pwd-group">
                        <label class="pwd-label" style="color:#34d399;" data-i18n="sheets_url_label">🌐 Google Apps Script Web App URL</label>
                        <input type="text" id="sheets-input-url" class="pwd-input" placeholder="https://script.google.com/macros/s/.../exec" style="font-size:11px; font-family:monospace;">
                        <p class="pwd-subhint" data-i18n="sheets_url_hint">Web app URL from Google Sheets Deployment (must end with /exec)</p>
                    </div>

                    <div class="pwd-group">
                        <label class="pwd-label" style="color:#fbbf24;" data-i18n="sheets_token_label">🔑 Secret Token</label>
                        <div style="display:flex; gap:6px; align-items:center;">
                            <input type="text" id="sheets-input-token" class="pwd-input" placeholder="Leave blank to keep the saved token" autocomplete="off" spellcheck="false" style="font-size:12px; flex:1; min-width:0;">
                            <button type="button" id="btn-generate-sheets-token" class="pwd-btn-secondary" style="padding: 4px 8px; font-size: 10.5px; white-space:nowrap;" onclick="generateSheetsToken()">🎲 New</button>
                        </div>
                        <p class="pwd-subhint" data-i18n="sheets_token_hint">Must match SHEETS_SECRET_TOKEN in Apps Script → Project Settings → Script Properties. Blank = keep the saved token.</p>
                    </div>

                    <div style="background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px; padding: 10px 12px; margin-bottom: 14px;">
                        <label style="display:flex; align-items:center; gap:8px; font-size:11.5px; cursor:pointer; margin-bottom:6px;">
                            <input type="checkbox" id="sheets-toggle-enabled" checked style="accent-color:#f59e0b; width:15px; height:15px;">
                            <span><b data-i18n="sheets_mirror_label">Enable Parallel Mirror</b></span>
                        </label>
                        <p class="pwd-subhint" style="margin-left:23px;" data-i18n="sheets_mirror_hint">Sync bosses and events to Google Sheets in background on every update</p>

                        <label style="display:flex; align-items:center; gap:8px; font-size:11.5px; cursor:pointer; margin-top:10px; margin-bottom:6px;">
                            <input type="checkbox" id="sheets-toggle-failover" style="accent-color:#10b981; width:15px; height:15px;">
                            <span><b data-i18n="sheets_failover_label">Enable Auto Failover</b></span>
                        </label>
                        <p class="pwd-subhint" style="margin-left:23px;" data-i18n="sheets_failover_hint">Serve data from Google Sheets if Firebase is offline or quota exceeded</p>
                    </div>

                    <div style="display:flex; flex-wrap:wrap; gap:8px; margin-top: 14px; justify-content:flex-end;">
                        <button type="button" class="pwd-btn-secondary" onclick="testSheetsConnection()" id="btn-test-sheets" data-i18n="sheets_test_btn">⚡ Test Connection</button>
                        <button type="button" class="pwd-btn-secondary" onclick="syncSheetsNow()" id="btn-sync-sheets" data-i18n="sheets_sync_btn">🔄 Sync All Now</button>
                        <button type="button" class="pwd-btn-save" onclick="saveSheetsConfig()" id="btn-save-sheets" data-i18n="sheets_save_btn">💾 Save Settings</button>
                    </div>

                    <div style="margin-top: 14px; padding: 10px; background: rgba(0,0,0,0.3); border-radius: 6px; font-size: 10.5px; color: #a1a1aa; line-height: 1.5;" data-i18n="sheets_script_guide">
                        📖 <b>Script file:</b> located at <code>google_apps_script/Code.gs</code> with guide in <code>google_apps_script/README.md</code>
                    </div>
                </div>
            </div>

    </div>

    <script>
        let currentSheetsPin = '';
        let isSheetsUnlocked = false;
        let activeCustomTab = null;
        let persistentPanel = null;
        let persistentSubbar = null;
        let panelTemplateHtml = '';

        function ensurePersistentPanel() {
            if (!persistentPanel) {
                persistentPanel = document.getElementById('admin-settings-embedded-panel');
                if (persistentPanel && !panelTemplateHtml) {
                    panelTemplateHtml = persistentPanel.outerHTML;
                }
            }
            if (!persistentPanel && panelTemplateHtml) {
                const holder = document.createElement('div');
                holder.innerHTML = panelTemplateHtml;
                persistentPanel = holder.firstElementChild;
                document.body.appendChild(persistentPanel);
            }
            return persistentPanel;
        }

        function ensurePersistentSubbar() {
            if (!persistentSubbar) {
                persistentSubbar = document.getElementById('custom-admin-tabs-subbar');
            }
            if (!persistentSubbar) {
                const subbar = document.createElement('div');
                subbar.id = 'custom-admin-tabs-subbar';
                const isTh = (window.getLanguage && window.getLanguage()) === 'th' || localStorage.getItem('tracker_lang') === 'th';
                subbar.innerHTML = '<span class="text-[10px] font-bold text-amber-400/90 tracking-wider flex items-center gap-1 shrink-0 select-none mr-1">' +
                        '<span>⚙️</span><span data-i18n="system_label">' + (isTh ? 'ระบบ:' : 'System:') + '</span>' +
                    '</span>' +
                    '<button type="button" class="custom-admin-tab-btn" data-tab-id="passwords" data-i18n-title="tab_passwords" data-unified-tooltip="' + (isTh ? 'รหัสผ่านระบบ' : 'System Passwords') + '">' +
                        '<span>🔑</span><span data-i18n="tab_passwords">' + (isTh ? 'รหัสผ่านระบบ' : 'System Passwords') + '</span>' +
                    '</button>' +
                    '<button type="button" class="custom-admin-tab-btn" data-tab-id="guest" data-i18n-title="tab_guest" data-unified-tooltip="' + (isTh ? 'ไอดีชั่วคราว (Guest)' : 'Guest Access') + '">' +
                        '<span>🎟️</span><span data-i18n="tab_guest">' + (isTh ? 'ไอดีชั่วคราว (Guest)' : 'Guest Access') + '</span>' +
                    '</button>' +
                    '<button type="button" class="custom-admin-tab-btn" data-tab-id="sheets" data-i18n-title="tab_sheets" data-unified-tooltip="Google Sheets">' +
                        '<span>☁️</span><span data-i18n="tab_sheets">Google Sheets</span>' +
                    '</button>';

                subbar.querySelectorAll('.custom-admin-tab-btn').forEach(btn => {
                    btn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        activateCustomTab(btn.dataset.tabId);
                    });
                });
                persistentSubbar = subbar;
            }
            return persistentSubbar;
        }

        function attachAdminSettingsToReactDialog() {
            const dialog = document.querySelector('[role="dialog"]');
            if (!dialog) return;

            const tabBar = dialog.querySelector('.flex.gap-1.overflow-x-auto') || dialog.querySelector('.overflow-x-auto');
            if (!tabBar) return;

            const panel = ensurePersistentPanel();
            const subbar = ensurePersistentSubbar();
            if (!tabBar || !panel || !subbar) return;

            // Always keep subbar mounted right after tabBar
            if (tabBar.nextElementSibling !== subbar) {
                tabBar.insertAdjacentElement('afterend', subbar);
            }
            subbar.style.display = 'flex';

            // Ensure embedded panel is directly after subbar inside dialog
            if (subbar.nextElementSibling !== panel) {
                subbar.insertAdjacentElement('afterend', panel);
            }

            // Sync visibility based on activeCustomTab
            const contentArea = dialog.querySelector('.settings-scroll');
            if (activeCustomTab) {
                if (contentArea) contentArea.style.display = 'none';
                panel.style.display = 'block';
            } else {
                if (contentArea) contentArea.style.display = '';
                panel.style.display = 'none';
            }

            // Listen for native React tab clicks to revert to standard settings
            if (!tabBar.dataset.customListenerAttached) {
                tabBar.dataset.customListenerAttached = 'true';
                tabBar.addEventListener('click', (e) => {
                    if (e.target.closest('.custom-admin-tab-btn')) return;
                    deactivateCustomTabs();
                });
            }

            if (window.translateVisibleUi) {
                window.translateVisibleUi();
            }
        }

        function activateCustomTab(tabId) {
            const dialog = document.querySelector('[role="dialog"]');
            if (!dialog) return;

            const contentArea = dialog.querySelector('.settings-scroll');
            const panel = document.getElementById('admin-settings-embedded-panel');
            if (!panel) return;

            activeCustomTab = tabId;

            if (contentArea) contentArea.style.display = 'none';
            panel.style.display = 'block';

            // Reset native React tab highlights
            const nativeBtns = dialog.querySelectorAll('.flex.gap-1.overflow-x-auto > button');
            nativeBtns.forEach(b => {
                b.classList.remove('bg-background', 'text-foreground', 'shadow-sm');
                b.classList.add('text-muted-foreground');
            });

            // Update subbar tab button highlights
            const customBtns = dialog.querySelectorAll('.custom-admin-tab-btn');
            customBtns.forEach(b => {
                if (b.dataset.tabId === tabId) {
                    b.classList.add('active');
                } else {
                    b.classList.remove('active');
                }
            });

            // Switch visible pane
            document.querySelectorAll('.settings-tab-pane').forEach(p => {
                p.classList.remove('active');
                p.style.display = 'none';
            });
            const targetPane = document.getElementById('tab-pane-' + tabId);
            if (targetPane) {
                targetPane.classList.add('active');
                targetPane.style.display = 'block';
            }

            const alertBox = document.getElementById('pwd-alert-box');
            if (alertBox) { alertBox.className = 'pwd-alert'; alertBox.textContent = ''; }

            if (tabId === 'passwords') {
                fetchPasswords();
            } else if (tabId === 'guest') {
                fetchGuestPasswords();
            } else if (tabId === 'sheets' && isSheetsUnlocked) {
                fetchSheetsConfig();
            }
        }

        function deactivateCustomTabs() {
            activeCustomTab = null;
            const dialog = document.querySelector('[role="dialog"]');
            const panel = document.getElementById('admin-settings-embedded-panel');
            if (panel) panel.style.display = 'none';
            if (dialog) {
                const contentArea = dialog.querySelector('.settings-scroll');
                if (contentArea) contentArea.style.display = '';

                const customBtns = dialog.querySelectorAll('.custom-admin-tab-btn');
                customBtns.forEach(b => {
                    b.classList.remove('active');
                });
            }
        }

        function detachAdminSettings() {
            activeCustomTab = null;
            if (persistentPanel && persistentPanel.parentElement !== document.body) {
                persistentPanel.style.display = 'none';
                document.body.appendChild(persistentPanel);
            }
            if (persistentSubbar && persistentSubbar.parentElement !== document.body) {
                persistentSubbar.style.display = 'none';
                document.body.appendChild(persistentSubbar);
            }
        }

        function switchSettingTab(tabName) {
            activateCustomTab(tabName);
        }

        function openAdminPwdModal(initialTab = 'passwords') {
            const dialog = document.querySelector('[role="dialog"]');
            if (dialog) {
                attachAdminSettingsToReactDialog();
                activateCustomTab(initialTab);
            } else {
                const gearBtn = document.querySelector('button:has(svg.lucide-settings), button[title*="Settings"], button[aria-label*="Settings"]');
                if (gearBtn) {
                    gearBtn.click();
                    setTimeout(() => {
                        attachAdminSettingsToReactDialog();
                        activateCustomTab(initialTab);
                    }, 80);
                }
            }
        }

        function closeAdminPwdModal() {
            const dialog = document.querySelector('[role="dialog"]');
            if (dialog) {
                const closeBtn = dialog.querySelector('button:has(svg.lucide-x), button[aria-label*="Close"], button[title*="Close"]');
                if (closeBtn) closeBtn.click();
                else deactivateCustomTabs();
            }
        }

        function togglePwdVisibility(inputId, btn) {
            const el = document.getElementById(inputId);
            if (!el) return;
            if (el.type === 'password') {
                el.type = 'text';
                btn.textContent = '🔒';
            } else {
                el.type = 'password';
                btn.textContent = '👁️';
            }
        }

        function fetchPasswords() {
            fetch('/api/settings/passwords')
                .then(r => r.json())
                .then(data => {
                    if (data.success) {
                        const adminInput = document.getElementById('modal-input-admin-pwd');
                        const memberInput = document.getElementById('modal-input-member-pwd');
                        if (adminInput && data.adminPassword) adminInput.value = data.adminPassword;
                        if (memberInput && data.memberPassword) memberInput.value = data.memberPassword;
                        const verifySec = document.getElementById('pwd-verify-admin-section');
                        if (verifySec) verifySec.style.display = 'none';
                        document.querySelectorAll('.settings-tab-pane').forEach(p => {
                            if (p.id === 'tab-pane-passwords' && p.classList.contains('active')) p.style.display = 'block';
                        });
                    }
                })
                .catch(e => console.log('Fetch passwords error:', e));
        }

        function isTh() {
            return (window.getLanguage ? window.getLanguage() === 'th' : localStorage.getItem('tracker_lang') === 'th');
        }

        function verifyAdminAndUnlock() {
            const input = document.getElementById('modal-input-verify-admin');
            const err = document.getElementById('pwd-verify-error');
            const val = input ? input.value.trim() : '';
            if (!val) {
                if (err) { err.textContent = isTh() ? '❌ กรุณากรอกรหัสผ่าน Admin' : '❌ Please enter Admin password'; err.style.display = 'block'; }
                return;
            }

            fetch('/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify({ name: 'admin', password: val })
            })
            .then(r => {
                if (r.ok || r.redirected || r.status === 200 || r.status === 302) {
                    if (err) err.style.display = 'none';
                    document.getElementById('pwd-verify-admin-section').style.display = 'none';
                    fetchPasswords();
                    setTimeout(() => { window.location.reload(); }, 1200);
                } else {
                    if (err) { err.textContent = isTh() ? '❌ รหัสผ่าน Admin ไม่ถูกต้อง' : '❌ Incorrect Admin password'; err.style.display = 'block'; }
                }
            })
            .catch(e => {
                if (err) { err.textContent = isTh() ? '❌ รหัสผ่าน Admin ไม่ถูกต้อง' : '❌ Incorrect Admin password'; err.style.display = 'block'; }
            });
        }

        // Each password has its own Save button (owner 2026-12-15: "แยกปุ่มบันทึกไห้ชัด"):
        // saving one never sends, changes or logs out the other.
        function submitAdminPasswords(kind) {
            kind = kind === 'admin' ? 'admin' : 'member';
            const input = document.getElementById(kind === 'admin' ? 'modal-input-admin-pwd' : 'modal-input-member-pwd');
            const value = input.value.trim();
            const alertBox = document.getElementById('pwd-alert-box');
            const saveBtn = document.getElementById(kind === 'admin' ? 'btn-save-admin-pwd' : 'btn-save-member-pwd');
            const saveLabel = kind === 'admin'
                ? (isTh() ? '💾 บันทึกรหัส Admin' : '💾 Save Admin password')
                : (isTh() ? '💾 บันทึกรหัส Member' : '💾 Save Member password');

            if (value.length < 8) {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = isTh() ? '❌ รหัสผ่านต้องมีความยาวอย่างน้อย 8 ตัวอักษร' : '❌ Password must be at least 8 characters long';
                return;
            }
            const passwordBody = kind === 'admin' ? { adminPassword: value } : { memberPassword: value };

            saveBtn.disabled = true;
            saveBtn.innerHTML = '<span>⏳ ' + (isTh() ? 'กำลังบันทึก...' : 'Saving...') + '</span>';

            fetch('/api/settings/passwords', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(passwordBody)
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    alertBox.className = 'pwd-alert success';
                    alertBox.textContent = '✅ ' + (kind === 'admin'
                        ? (isTh() ? 'บันทึกรหัส Admin ใหม่แล้ว' : 'New Admin password saved')
                        : (isTh() ? 'บันทึกรหัส Member ใหม่แล้ว' : 'New Member password saved'));
                    input.value = '';
                    setTimeout(() => { closeAdminPwdModal(); }, 1200);
                } else {
                    alertBox.className = 'pwd-alert error';
                    alertBox.textContent = '❌ ' + (isTh() ? (data.message || 'เกิดข้อผิดพลาดในการบันทึก') : (data.message || 'Error saving passwords'));
                }
            })
            .catch(err => {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = '❌ ' + (isTh() ? 'การเชื่อมต่อล้มเหลว: ' : 'Connection failed: ') + err.message;
            })
            .finally(() => {
                saveBtn.disabled = false;
                saveBtn.innerHTML = '<span>' + saveLabel + '</span>';
            });
        }

        /* --- GUEST ACCESS FUNCTIONS --- */
        function generateRandomGuestPassword() {
            const chars = '23456789abcdefghjkmnpqrstuvwxyz';
            let pwd = 'g-';
            for (let i = 0; i < 6; i++) {
                pwd += chars.charAt(Math.floor(Math.random() * chars.length));
            }
            const inp = document.getElementById('guest-input-pwd');
            if (inp) inp.value = pwd;
        }

        // Text that Admin typed, inside HTML.
        function escapeText(value) {
            return String(value).replace(/[&<>"']/g, (char) => '&#' + char.charCodeAt(0) + ';');
        }

        function fetchGuestPasswords() {
            const tbody = document.getElementById('guest-table-body');
            if (!tbody) return;
            fetch('/api/settings/guest-passwords')
                .then(r => r.json())
                .then(data => {
                    if (!data.success || !data.passwords || data.passwords.length === 0) {
                        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:16px; color:#71717a;">' + (isTh() ? 'ยังไม่มีรหัสผ่านชั่วคราว กดสร้างด้านบนได้เลย' : 'No temporary passwords yet. Create one above.') + '</td></tr>';
                        return;
                    }
                    tbody.innerHTML = data.passwords.map(p => {
                        const isExp = p.isExpired;
                        const expDate = new Date(p.expiresAt);
                        const expStr = expDate.toLocaleDateString(isTh() ? 'th-TH' : 'en-US') + ' ' + expDate.toLocaleTimeString(isTh() ? 'th-TH' : 'en-US', { hour: '2-digit', minute: '2-digit' });
                        const badge = isExp
                            ? '<span class="guest-status-badge expired">🔴 ' + (isTh() ? 'หมดอายุ' : 'Expired') + '</span>'
                            : '<span class="guest-status-badge active">🟢 ' + (isTh() ? 'ใช้ได้ (' : 'Active (') + (p.remainingMinutes > 60 ? Math.floor(p.remainingMinutes/60) + (isTh() ? ' ชม.' : 'h') : p.remainingMinutes + (isTh() ? ' นาที' : 'm')) + ')</span>';
                        return '<tr>' +
                            '<td><b>' + escapeText(p.label || 'Guest') + '</b><br><span style="font-size:9.5px; color:#71717a;">' + (isTh() ? 'ใช้แล้ว ' + (p.usedCount || 0) + ' ครั้ง' : 'Used ' + (p.usedCount || 0) + ' times') + '</span></td>' +
                            '<td><code style="background:rgba(255,255,255,0.1); padding:2px 6px; border-radius:4px; color:#fbbf24;">' + escapeText(p.password) + '</code> ' +
                            '<button type="button" class="pwd-btn-secondary" style="padding:2px 5px; font-size:9px;" data-password="' + escapeText(p.password) + '" onclick="copyGuestPassword(this.dataset.password, this)">📋</button></td>' +
                            '<td style="font-size:10px;">' + expStr + '</td>' +
                            '<td>' + badge + '</td>' +
                            '<td style="text-align:right;"><button type="button" class="pwd-btn-secondary" style="padding:2px 6px; color:#f87171; border-color:rgba(239,68,68,0.4);" onclick="deleteGuestPassword(\\'' + p.id + '\\')">🗑️</button></td>' +
                            '</tr>';
                    }).join('');
                })
                .catch(err => {
                    tbody.innerHTML = '<tr><td colspan="5" style="color:#f87171; text-align:center;">' + (isTh() ? 'โหลดข้อมูลไม่สำเร็จ: ' : 'Failed to load: ') + err.message + '</td></tr>';
                });
        }

        function createGuestPassword() {
            const label = document.getElementById('guest-input-label').value.trim();
            const password = document.getElementById('guest-input-pwd').value.trim();
            const duration = document.getElementById('guest-input-duration').value;
            const alertBox = document.getElementById('pwd-alert-box');

            fetch('/api/settings/guest-passwords', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ label, password, durationHours: Number(duration) })
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    alertBox.className = 'pwd-alert success';
                    alertBox.textContent = '✅ ' + (isTh() ? 'สร้างรหัสผ่านชั่วคราวสำเร็จ: ' : 'Temporary password created: ') + data.password.password;
                    document.getElementById('guest-input-label').value = '';
                    document.getElementById('guest-input-pwd').value = '';
                    fetchGuestPasswords();
                } else {
                    alertBox.className = 'pwd-alert error';
                    alertBox.textContent = '❌ ' + (isTh() ? (data.message || 'สร้างรหัสไม่สำเร็จ') : (data.message || 'Failed to create password'));
                }
            })
            .catch(err => {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = '❌ ' + (isTh() ? 'การเชื่อมต่อล้มเหลว: ' : 'Connection failed: ') + err.message;
            });
        }

        function deleteGuestPassword(id) {
            if (!confirm(isTh() ? 'ต้องการลบรหัสผ่านชั่วคราวนี้หรือไม่? สมาชิกที่ใช้รหัสนี้อยู่จะไม่สามารถเข้าใช้งานต่อได้' : 'Delete this temporary password? Members using this password will lose access.')) return;
            fetch('/api/settings/guest-passwords/' + encodeURIComponent(id), { method: 'DELETE' })
                .then(r => r.json())
                .then(data => {
                    if (data.success) {
                        fetchGuestPasswords();
                    } else {
                        alert(isTh() ? (data.message || 'ลบไม่สำเร็จ') : (data.message || 'Failed to delete'));
                    }
                });
        }

        function copyGuestPassword(text, btn) {
            navigator.clipboard.writeText(text).then(() => {
                const orig = btn.textContent;
                btn.textContent = '✅';
                setTimeout(() => { btn.textContent = orig; }, 1200);
            });
        }

        /* --- GOOGLE SHEETS FUNCTIONS (PROTECTED) --- */
        function verifySheetsPin() {
            const input = document.getElementById('input-sheets-pin');
            const err = document.getElementById('sheets-pin-error');
            const btn = document.getElementById('btn-verify-sheets-pin');
            const val = input ? input.value.trim() : '';

            if (!val) {
                if (err) { err.textContent = isTh() ? '❌ กรุณากรอกรหัสผ่าน' : '❌ Please enter password'; err.style.display = 'block'; }
                return;
            }

            if (btn) { btn.disabled = true; btn.textContent = isTh() ? '⏳ กำลังตรวจ...' : '⏳ Verifying...'; }

            fetch('/api/settings/google-sheets/verify-pin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin: val })
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    if (err) err.style.display = 'none';
                    currentSheetsPin = val;
                    isSheetsUnlocked = true;
                    document.getElementById('sheets-locked-view').style.display = 'none';
                    document.getElementById('sheets-unlocked-view').style.display = 'block';
                    fetchSheetsConfig();
                } else {
                    if (err) { err.textContent = '❌ ' + (isTh() ? (data.message || 'รหัสผ่านไม่ถูกต้อง') : 'Incorrect password'); err.style.display = 'block'; }
                }
            })
            .catch(e => {
                if (err) { err.textContent = isTh() ? '❌ รหัสผ่านไม่ถูกต้อง กรุณาลองใหม่อีกครั้ง' : '❌ Incorrect password, please try again'; err.style.display = 'block'; }
            })
            .finally(() => {
                if (btn) { btn.disabled = false; btn.textContent = isTh() ? '🔓 ปลดล็อก' : '🔓 Unlock'; }
            });
        }

        function lockSheetsView() {
            isSheetsUnlocked = false;
            currentSheetsPin = '';
            document.getElementById('sheets-locked-view').style.display = 'block';
            document.getElementById('sheets-unlocked-view').style.display = 'none';
            const input = document.getElementById('input-sheets-pin');
            if (input) input.value = '';
        }

        function fetchSheetsConfig() {
            fetch('/api/settings/google-sheets')
                .then(r => r.json())
                .then(data => {
                    if (data.success) {
                        const urlInp = document.getElementById('sheets-input-url');
                        const tokenInp = document.getElementById('sheets-input-token');
                        const enToggle = document.getElementById('sheets-toggle-enabled');
                        const foToggle = document.getElementById('sheets-toggle-failover');
                        const statusLabel = document.getElementById('sheets-live-status');

                        if (urlInp && data.fullUrl) urlInp.value = data.fullUrl;
                        if (enToggle) enToggle.checked = Boolean(data.enabled);
                        if (foToggle) foToggle.checked = Boolean(data.autoFailover);

                        const lastSyncStr = data.lastSyncAt ? new Date(data.lastSyncAt).toLocaleTimeString(isTh() ? 'th-TH' : 'en-US') : (isTh() ? 'ยังไม่เคยซิงค์' : 'Never synced');
                        if (statusLabel) {
                            if (isTh()) {
                                statusLabel.textContent = 'สถานะ: ' + (data.state === 'synced' ? '🟢 เชื่อมต่อแล้ว (ซิงค์: ' + lastSyncStr + ')' : data.state === 'error' ? '🔴 ผิดพลาด' : '⚪ รอซิงค์');
                            } else {
                                statusLabel.textContent = 'Status: ' + (data.state === 'synced' ? '🟢 Connected (Synced: ' + lastSyncStr + ')' : data.state === 'error' ? '🔴 Error' : '⚪ Pending Sync');
                            }
                        }
                    }
                })
                .catch(e => console.log('Fetch sheets config error:', e));
        }

        function saveSheetsConfig() {
            const webAppUrl = document.getElementById('sheets-input-url').value.trim();
            const secretToken = document.getElementById('sheets-input-token').value.trim();
            const enabled = document.getElementById('sheets-toggle-enabled').checked;
            const autoFailover = document.getElementById('sheets-toggle-failover').checked;
            const alertBox = document.getElementById('pwd-alert-box');
            const saveBtn = document.getElementById('btn-save-sheets');

            saveBtn.disabled = true;
            saveBtn.textContent = isTh() ? '⏳ กำลังบันทึก...' : '⏳ Saving...';

            // A blank token field keeps the saved token (it is never shown again).
            const body = { pin: currentSheetsPin, webAppUrl, enabled, autoFailover };
            if (secretToken) body.secretToken = secretToken;
            fetch('/api/settings/google-sheets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    alertBox.className = 'pwd-alert success';
                    alertBox.textContent = '✅ ' + (isTh() ? data.message : 'Settings saved successfully');
                    fetchSheetsConfig();
                } else {
                    alertBox.className = 'pwd-alert error';
                    alertBox.textContent = '❌ ' + (isTh() ? (data.message || 'บันทึกไม่สำเร็จ') : (data.message || 'Failed to save settings'));
                }
            })
            .catch(e => {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = '❌ ' + (isTh() ? 'ข้อผิดพลาด: ' : 'Error: ') + e.message;
            })
            .finally(() => {
                saveBtn.disabled = false;
                saveBtn.textContent = isTh() ? '💾 บันทึกการตั้งค่า' : '💾 Save Settings';
            });
        }

        // New random token, made in this browser. Copy it into Apps Script → Project Settings →
        // Script Properties as SHEETS_SECRET_TOKEN, then press Save here.
        function generateSheetsToken() {
            const bytes = new Uint8Array(24);
            crypto.getRandomValues(bytes);
            const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            const input = document.getElementById('sheets-input-token');
            input.value = token;
            input.focus();
            input.select();
            const alertBox = document.getElementById('pwd-alert-box');
            alertBox.className = 'pwd-alert success';
            alertBox.textContent = isTh()
                ? '🎲 สร้างรหัสใหม่แล้ว: คัดลอกไปใส่ SHEETS_SECRET_TOKEN ใน Apps Script แล้วกดบันทึกที่นี่'
                : '🎲 New token created: copy it to SHEETS_SECRET_TOKEN in Apps Script, then press Save here';
        }

        function testSheetsConnection() {
            const webAppUrl = document.getElementById('sheets-input-url').value.trim();
            const secretToken = document.getElementById('sheets-input-token').value.trim();
            const alertBox = document.getElementById('pwd-alert-box');
            const btn = document.getElementById('btn-test-sheets');

            btn.disabled = true;
            btn.textContent = isTh() ? '⏳ กำลังทดสอบ...' : '⏳ Testing...';

            fetch('/api/settings/google-sheets/test', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin: currentSheetsPin, webAppUrl, secretToken })
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    alertBox.className = 'pwd-alert success';
                    alertBox.textContent = '✅ ' + (isTh() ? data.message : 'Connection successful!');
                } else {
                    alertBox.className = 'pwd-alert error';
                    alertBox.textContent = '❌ ' + (isTh() ? (data.message || 'ทดสอบล้มเหลว') : (data.message || 'Test failed'));
                }
            })
            .catch(e => {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = '❌ ' + (isTh() ? 'เกิดข้อผิดพลาด: ' : 'Error: ') + e.message;
            })
            .finally(() => {
                btn.disabled = false;
                btn.textContent = isTh() ? '⚡ ทดสอบการเชื่อมต่อ' : '⚡ Test Connection';
            });
        }

        function syncSheetsNow() {
            const alertBox = document.getElementById('pwd-alert-box');
            const btn = document.getElementById('btn-sync-sheets');

            btn.disabled = true;
            btn.textContent = isTh() ? '⏳ กำลังซิงค์...' : '⏳ Syncing...';

            fetch('/api/settings/google-sheets/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin: currentSheetsPin })
            })
            .then(r => r.json())
            .then(data => {
                if (data.success) {
                    alertBox.className = 'pwd-alert success';
                    alertBox.textContent = '✅ ' + (isTh() ? data.message : 'Sync completed successfully!');
                    fetchSheetsConfig();
                } else {
                    alertBox.className = 'pwd-alert error';
                    alertBox.textContent = '❌ ' + (isTh() ? (data.message || 'ซิงค์ไม่สำเร็จ') : (data.message || 'Sync failed'));
                }
            })
            .catch(e => {
                alertBox.className = 'pwd-alert error';
                alertBox.textContent = '❌ ' + (isTh() ? 'เกิดข้อผิดพลาด: ' : 'Error: ') + e.message;
            })
            .finally(() => {
                btn.disabled = false;
                btn.textContent = isTh() ? '🔄 ซิงค์ข้อมูลทั้งหมดเดี๋ยวนี้' : '🔄 Sync All Now';
            });
        }

        // Global functions on window
        window.openAdminPwdModal = openAdminPwdModal;
        window.closeAdminPwdModal = closeAdminPwdModal;
        window.switchSettingTab = switchSettingTab;
        window.attachAdminSettingsToReactDialog = attachAdminSettingsToReactDialog;
        window.activateCustomTab = activateCustomTab;
        window.deactivateCustomTabs = deactivateCustomTabs;
        window.detachAdminSettings = detachAdminSettings;
        window.togglePwdVisibility = togglePwdVisibility;
        window.verifyAdminAndUnlock = verifyAdminAndUnlock;
        window.submitAdminPasswords = submitAdminPasswords;
        window.generateRandomGuestPassword = generateRandomGuestPassword;
        window.createGuestPassword = createGuestPassword;
        window.deleteGuestPassword = deleteGuestPassword;
        window.copyGuestPassword = copyGuestPassword;
        window.verifySheetsPin = verifySheetsPin;
        window.lockSheetsView = lockSheetsView;
        window.saveSheetsConfig = saveSheetsConfig;
        window.testSheetsConnection = testSheetsConnection;
        window.syncSheetsNow = syncSheetsNow;

        // Observer to detect when the React Settings Dialog mounts or unmounts
        const dialogObserver = new MutationObserver((mutations) => {
            const dialog = document.querySelector('[role="dialog"]');
            if (dialog) {
                attachAdminSettingsToReactDialog();
            } else {
                for (const m of mutations) {
                    for (const node of m.removedNodes) {
                        if (node && node.nodeType === 1) {
                            const foundPanel = node.querySelector?.('#admin-settings-embedded-panel') || (node.id === 'admin-settings-embedded-panel' ? node : null);
                            const foundSubbar = node.querySelector?.('#custom-admin-tabs-subbar') || (node.id === 'custom-admin-tabs-subbar' ? node : null);
                            if (foundPanel && foundPanel.parentElement !== document.body) {
                                foundPanel.style.display = 'none';
                                document.body.appendChild(foundPanel);
                                persistentPanel = foundPanel;
                            }
                            if (foundSubbar && foundSubbar.parentElement !== document.body) {
                                foundSubbar.style.display = 'none';
                                document.body.appendChild(foundSubbar);
                                persistentSubbar = foundSubbar;
                            }
                        }
                    }
                }
                detachAdminSettings();
            }
        });
        dialogObserver.observe(document.body, { childList: true, subtree: true });

        // Cache template and elements on load
        ensurePersistentPanel();
        ensurePersistentSubbar();

        // Auto-open if query param or path present
        function checkAutoOpen() {
            if (window.location.search.includes('pwd=') || window.location.search.includes('openPwdModal=1') || window.location.hash.includes('pwd') || window.location.pathname === '/admin') {
                setTimeout(openAdminPwdModal, 350);
            }
        }
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', checkAutoOpen);
        } else {
            checkAutoOpen();
        }
    </script>
    ` : '';
    return `<!DOCTYPE html>
<html lang="en" class="">
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <!-- First script: it scopes requests and per-server device settings before anything reads them. -->
        <script src="/js/server-switcher.js?v=${APP_VERSION}"></script>
        <script>
            // Blank-dashboard guard: if React has not rendered into #app after 8 seconds
            // (script error or a chunk that failed to load), show the captured errors and a
            // reload button instead of a black screen. Local only; no network traffic.
            (function() {
                var errors = [];
                function note(text) {
                    text = String(text || '').slice(0, 300);
                    if (text && errors.indexOf(text) < 0 && errors.length < 6) errors.push(text);
                }
                window.addEventListener('error', function(e) {
                    var t = e && e.target;
                    if (t && t !== window && (t.src || t.href)) note('Failed to load ' + String(t.src || t.href).split('?')[0].split('/').pop());
                    else note(e && (e.message || (e.error && e.error.message)));
                }, true);
                window.addEventListener('unhandledrejection', function(e) {
                    var r = e && e.reason;
                    note(r && (r.message || r));
                });
                setTimeout(function check() {
                    var app = document.getElementById('app');
                    if (!app || app.children.length > 0 || document.getElementById('blank-dashboard-guard')) return;
                    var th = false;
                    try { th = localStorage.getItem('tracker_lang') === 'th'; } catch (_) {}
                    var box = document.createElement('div');
                    box.id = 'blank-dashboard-guard';
                    box.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#070708;color:#e4e4e7;font:14px/1.5 system-ui,-apple-system,sans-serif;text-align:center';
                    var inner = document.createElement('div');
                    inner.style.cssText = 'max-width:420px;width:100%';
                    var title = document.createElement('p');
                    title.style.cssText = 'margin:0 0 8px;font-weight:700;font-size:16px';
                    title.textContent = th ? 'แดชบอร์ดโหลดไม่สำเร็จ' : 'The dashboard did not load';
                    var detail = document.createElement('pre');
                    detail.style.cssText = 'margin:8px 0 14px;padding:10px;max-height:40vh;overflow:auto;white-space:pre-wrap;word-break:break-word;text-align:left;font:12px/1.4 ui-monospace,Menlo,monospace;color:#fca5a5;background:#18181b;border:1px solid #3f3f46;border-radius:10px';
                    detail.textContent = (errors.length ? errors.join('\\n') : (th ? 'ไม่พบข้อความ error' : 'No error message captured')) + '\\n' + navigator.userAgent;
                    var btn = document.createElement('button');
                    btn.type = 'button';
                    btn.textContent = th ? 'โหลดใหม่' : 'Reload';
                    btn.style.cssText = 'padding:11px 22px;border-radius:10px;border:1px solid #d97706;background:#d97706;color:#fff;font:600 15px system-ui,-apple-system,sans-serif';
                    btn.onclick = function() { location.reload(); };
                    inner.appendChild(title);
                    inner.appendChild(detail);
                    inner.appendChild(btn);
                    box.appendChild(inner);
                    document.body.appendChild(box);
                    // Remove the notice if the dashboard renders after all.
                    var timer = setInterval(function() {
                        if (app.children.length > 0) { box.remove(); clearInterval(timer); }
                    }, 1000);
                }, 8000);
            })();
        </script>
        <script>
            (function() {
                const appearance = 'system';
                if (appearance === 'system') {
                    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
                    if (prefersDark) {
                        document.documentElement.classList.add('dark');
                    }
                }
                // Immediate restoration of user-configured Panel width (webMaxWidthRem)
                let lastAppliedWidth = null;
                function applyPanelWidth(val) {
                    let num = 36;
                    if (val !== null && val !== undefined && val !== '') {
                        const parsed = Number(val);
                        if (Number.isFinite(parsed)) num = parsed;
                    }
                    document.documentElement.style.setProperty('--dashboard-web-max-width', num === 0 ? '100%' : num + 'rem');
                    if (lastAppliedWidth !== num) {
                        lastAppliedWidth = num;
                        if (window.electronAPI && typeof window.electronAPI.setPanelWidth === 'function') {
                            window.electronAPI.setPanelWidth(num);
                        }
                    }
                }
                try {
                    applyPanelWidth(localStorage.getItem('dashboard.webMaxWidthRem'));
                } catch (e) {}

                // Intercept localStorage.setItem to immediately update layout width in real-time
                try {
                    const origSetItem = localStorage.setItem.bind(localStorage);
                    localStorage.setItem = function(key, value) {
                        origSetItem(key, value);
                        if (key === 'dashboard.webMaxWidthRem') {
                            applyPanelWidth(value);
                        }
                    };
                    window.addEventListener('storage', function(e) {
                        if (e.key === 'dashboard.webMaxWidthRem') {
                            applyPanelWidth(e.newValue);
                        }
                    });
                    if (window.electronAPI && typeof window.electronAPI.onPanelWidthChanged === 'function') {
                        window.electronAPI.onPanelWidthChanged(function(rem) {
                            try {
                                origSetItem('dashboard.webMaxWidthRem', String(rem));
                            } catch (_) {}
                            applyPanelWidth(rem);
                        });
                    }
                } catch (e) {}
            })();
        </script>
        <style>
            :root {
                --dashboard-web-max-width: 36rem;
            }
            html, body, #app {
                margin: 0;
                padding: 0;
                height: 100%;
                overflow: hidden;
            }
            /* Ensure web dashboard centers and dynamically respects user-configured Panel width */
            html:not(.page-analytics):not(.page-login):not(.page-download) .browser-shell {
                display: flex !important;
                justify-content: center !important;
                width: 100% !important;
                height: 100% !important;
            }
            html:not(.page-analytics):not(.page-login):not(.page-download) .browser-shell > * {
                max-width: var(--dashboard-web-max-width, 36rem) !important;
                width: 100% !important;
                height: 100% !important;
                margin-left: auto !important;
                margin-right: auto !important;
                border-inline-style: var(--tw-border-style, solid) !important;
                border-inline-width: 1px !important;
            }
        </style>
        <title inertia>${title} (${APP_VERSION})</title>
        <meta name="theme-color" content="#000000">
        <meta name="mobile-web-app-capable" content="yes">
        <meta name="apple-mobile-web-app-capable" content="yes">
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
        <meta name="apple-mobile-web-app-title" content="BossTracker">
        <link rel="apple-touch-icon" href="/favicon.png">
        <link rel="manifest" href="/manifest.webmanifest">
        <link rel="icon" href="/favicon.png" sizes="any" type="image/png">
        <link rel="preconnect" href="https://fonts.bunny.net">
        <link href="https://fonts.bunny.net/css?family=instrument-sans:400,500,600" rel="stylesheet" />
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
        <link href="https://fonts.googleapis.com/css2?family=Arbutus&family=Google+Sans+Code:wght@400;700&family=Google+Sans+Flex:opsz,wght@6..120,400..700&family=New+Rocker&family=Open+Sans:ital,wght@0,400..700;1,400..700&family=PT+Serif:ital,wght@0,400;0,700;1,400&family=Sancreek&display=swap" rel="stylesheet">
        <link rel="preload" as="style" href="/build/assets/app-DIKwFrKw.css?v=${APP_VERSION}" />
        <link rel="modulepreload" as="script" href="/build/assets/app-CTdHufbH.js" />
        <link rel="stylesheet" href="/build/assets/app-DIKwFrKw.css?v=${APP_VERSION}" />
        <script src="/js/alert-audio-queue.js?v=${APP_VERSION}"></script>
        <script src="/js/poll-saver.js?v=${APP_VERSION}"></script>
        <script src="/js/rift-schedule.js?v=${APP_VERSION}"></script>
        <script src="/js/boss-names.js?v=${APP_VERSION}"></script>
        <script src="/js/realtime-alerts.js?v=${APP_VERSION}" data-role="${userRole === 'admin' ? 'admin' : userRole === 'member' ? 'member' : 'guest'}"></script>
        <script src="/js/push-notifications.js?v=${APP_VERSION}" defer></script>
        <script src="/js/boss-report.js?v=${APP_VERSION}" defer></script>
        <script src="/js/rift-panel.js?v=${APP_VERSION}" defer></script>
        <script type="module" src="/build/assets/app-CTdHufbH.js"></script>
    </head>
    <body class="font-sans antialiased">
        <div class="browser-shell">
            <div id="app" data-page="${jsonStr}"></div>
        </div>
        ${adminPasswordSnippet}
        <!-- App Top Status Bar: Firebase & Version -->
        <style>
            div[role="dialog"] {
                max-width: 520px !important;
                width: min(520px, calc(100vw - 24px)) !important;
            }
            #top-floating-status-bar {
                position: fixed;
                top: -9999px;
                left: -9999px;
                z-index: 999999;
                display: flex;
                align-items: center;
                gap: 6px;
                pointer-events: auto;
                backdrop-filter: blur(8px);
                -webkit-backdrop-filter: blur(8px);
                transition: transform 0.2s ease;
            }
            .app-version-badge {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 2.5px 8px;
                background: rgba(0, 0, 0, 0.65);
                border: 1px solid rgba(255, 255, 255, 0.18);
                border-radius: 6px;
                font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
                font-size: 10px;
                font-weight: 600;
                color: rgba(255, 255, 255, 0.75);
                letter-spacing: 0.04em;
                user-select: none;
                backdrop-filter: blur(6px);
                -webkit-backdrop-filter: blur(6px);
                box-shadow: 0 2px 8px rgba(0,0,0,0.5);
                transition: all 0.2s ease;
            }
            .app-version-badge:hover {
                color: #38bdf8;
                border-color: rgba(56, 189, 248, 0.5);
                background: rgba(56, 189, 248, 0.15);
            }
            .firebase-mini-badge {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                padding: 2.5px 9px;
                background: rgba(0, 0, 0, 0.65);
                border: 1px solid rgba(255, 255, 255, 0.18);
                border-radius: 9999px;
                font-family: inherit;
                font-size: 10px;
                font-weight: 600;
                color: rgba(255, 255, 255, 0.85);
                cursor: pointer;
                user-select: none;
                backdrop-filter: blur(6px);
                -webkit-backdrop-filter: blur(6px);
                box-shadow: 0 2px 8px rgba(0,0,0,0.5);
                transition: all 0.2s ease;
            }
            .firebase-mini-badge:hover {
                color: #fff;
                border-color: rgba(16, 185, 129, 0.6);
                background: rgba(16, 185, 129, 0.2);
            }
            .firebase-mini-badge[data-status="google_sheets"] {
                color: #34d399 !important;
                border-color: rgba(52, 211, 153, 0.45) !important;
            }
            .firebase-mini-badge[data-status="local"] {
                color: #fbbf24 !important;
                border-color: rgba(251, 191, 36, 0.45) !important;
            }
        </style>
        <div id="top-floating-status-bar">
            <span id="header-firebase-status-badge" class="firebase-mini-badge" title="Connecting…" aria-label="Connecting…">
                <span aria-hidden="true">☁️</span><span class="system-badge-label">Connecting…</span>
            </span>
            <span id="header-version-control" class="app-version-badge" title="Version ${APP_VERSION}" aria-label="Version ${APP_VERSION}">
                <span aria-hidden="true">ⓥ</span><span class="system-badge-label">${APP_VERSION}</span>
            </span>
        </div>
        <script>
            (function setupFirebaseBadge() {
                let consecutiveFailures = 0;
                let lastKnownStatus = null;
                function isLangTh() {
                    return (window.getLanguage ? window.getLanguage() === 'th' : localStorage.getItem('tracker_lang') === 'th');
                }
                function getStatusCopy(st) {
                    const isTh = isLangTh();
                    const active = st?.activeSource || (st?.connected ? 'firebase' : 'local');

                    if (active === 'google-sheets') {
                        return {
                            label: 'Google Sheets',
                            tooltip: isTh ? 'ดึงข้อมูลจาก Google Sheets (สายสำรองทำงาน)' : 'Data Source: Google Sheets (Failover Active)',
                            icon: '📊',
                            statusKey: 'google_sheets'
                        };
                    }

                    if (active === 'local') {
                        return {
                            label: 'Local Mode',
                            tooltip: isTh ? 'ทำงานแบบออฟไลน์ (Local Fallback)' : 'Local Mode (Offline Fallback)',
                            icon: '💾',
                            statusKey: 'local'
                        };
                    }

                    const reported = st?.status || (st?.connected ? 'connected' : 'offline');
                    let displaySt = reported;
                    if (reported === 'connected') {
                        consecutiveFailures = 0;
                        displaySt = 'connected';
                    } else if (['connecting', 'stale', 'quota_exceeded', 'configuration_error'].includes(reported)) {
                        if (reported !== 'stale') consecutiveFailures = 0;
                        displaySt = reported;
                    } else {
                        consecutiveFailures += 1;
                        displaySt = consecutiveFailures >= 3 ? 'offline' : 'connecting';
                    }

                    const statusCopy = {
                        connected: ['Firebase Live', isTh ? 'เชื่อมต่อ Firebase แล้ว (Cloud หลัก)' : 'Firebase Connected (Primary Cloud)', '☁️'],
                        connecting: ['Firebase Connecting', isTh ? 'กำลังเชื่อมต่อ Firebase…' : 'Firebase Connecting…', '☁️'],
                        stale: ['Firebase Stale', isTh ? 'ใช้ข้อมูลล่าสุดที่ซิงค์ไว้' : 'Firebase Stale — Using cached data', '☁️'],
                        quota_exceeded: ['Firebase Limit', isTh ? 'Firebase เกินโควตา' : 'Firebase Quota Exceeded', '⚠️'],
                        configuration_error: ['Firebase Config', isTh ? 'การตั้งค่า Firebase ผิดพลาด' : 'Firebase Configuration Error', '⚠️'],
                        offline: ['Firebase Offline', isTh ? 'Firebase ออฟไลน์' : 'Firebase Offline', '☁️']
                    };
                    const entry = statusCopy[displaySt] || statusCopy.connecting;
                    return {
                        label: entry[0],
                        tooltip: entry[1],
                        icon: entry[2],
                        statusKey: displaySt
                    };
                }
                function renderFbBadge(fbBadge, st) {
                    const copy = getStatusCopy(st);
                    fbBadge.innerHTML = '<span aria-hidden="true">' + copy.icon + '</span><span class="system-badge-label">' + copy.label + '</span>';
                    fbBadge.setAttribute('data-unified-tooltip', copy.tooltip);
                    fbBadge.setAttribute('aria-label', copy.tooltip);
                    fbBadge.title = copy.tooltip;
                    fbBadge.dataset.status = copy.statusKey;
                }
                function updateFbBadge() {
                    const fbBadge = document.getElementById('header-firebase-status-badge');
                    if (!fbBadge) return;
                    if (lastKnownStatus) renderFbBadge(fbBadge, lastKnownStatus);
                    fetch('/api/firebase-status')
                        .then(r => r.ok ? r.json() : Promise.reject(new Error('Status request failed')))
                        .then(st => {
                            lastKnownStatus = st;
                            renderFbBadge(fbBadge, st);
                        })
                        .catch(() => renderFbBadge(fbBadge, { status: 'offline', activeSource: 'local' }));
                }
                window.updateFbBadge = updateFbBadge;
                const fbBadge = document.getElementById('header-firebase-status-badge');
                if (fbBadge) {
                    fbBadge.onclick = function() {
                        const isTh = isLangTh();
                        fetch('/api/firebase-status')
                            .then(r => r.json())
                            .then(st => {
                                lastKnownStatus = st;
                                renderFbBadge(fbBadge, st);
                                const active = st.activeSource || (st.connected ? 'firebase' : 'local');
                                const fbLastSync = st.lastCloudSyncAt ? new Date(st.lastCloudSyncAt).toLocaleString(isTh ? 'th-TH' : 'en-US') : (isTh ? 'ยังไม่มีข้อมูล' : 'None');
                                const gs = st.googleSheets || {};
                                const gsLastSync = gs.lastSyncAt ? new Date(gs.lastSyncAt).toLocaleString(isTh ? 'th-TH' : 'en-US') : (isTh ? 'ยังไม่มีข้อมูล' : 'None');

                                let lines = [];
                                if (isTh) {
                                    lines.push('📡 แหล่งข้อมูลปัจจุบัน (Active Data Source):');
                                    if (active === 'google-sheets') {
                                        lines.push('  ▶ 📊 Google Sheets (สายสำรองทำงาน - Failover Active)');
                                        lines.push('  (ตรวจพบปัญหาที่ Firebase จึงสลับมารับข้อมูลจาก Google Sheets อัตโนมัติ)');
                                    } else if (active === 'firebase') {
                                        lines.push('  ▶ ☁️ Firebase Realtime Database (Cloud หลัก)');
                                    } else {
                                        lines.push('  ▶ 💾 Local Mode (โหมดออฟไลน์)');
                                    }
                                    lines.push('');
                                    lines.push('☁️ สถานะ Firebase:');
                                    lines.push('  • การเชื่อมต่อ: ' + (st.connected ? 'เชื่อมต่อแล้ว (Connected)' : st.status === 'quota_exceeded' ? 'เกินโควตา (Quota Exceeded)' : 'ออฟไลน์ / ไม่ได้เชื่อมต่อ'));
                                    lines.push('  • Project ID: ' + (st.projectId || '-'));
                                    lines.push('  • ข้อมูล Cloud พร้อม: ' + (st.cloudDataReady ? 'ใช่' : 'ไม่ใช่'));
                                    lines.push('  • ซิงค์ล่าสุด: ' + fbLastSync);
                                    lines.push('  • จำนวนบอสใน Cloud: ' + (st.totalBosses || 0));
                                    lines.push('');
                                    lines.push('📊 สถานะ Google Sheets (สายสำรองคู่ขนาน):');
                                    lines.push('  • การตั้งค่า: ' + (gs.configured ? 'กำหนดค่าแล้ว' : 'ยังไม่ได้ตั้งค่า'));
                                    lines.push('  • การทำงานคู่ขนาน: ' + (gs.enabled ? 'เปิดใช้งาน (Mirror Active)' : 'ปิด'));
                                    lines.push('  • สลับอัตโนมัติ (Auto-Failover): ' + (gs.autoFailover ? 'เปิด (สลับทันทีเมื่อ Firebase ล่ม)' : 'ปิด'));
                                    lines.push('  • สถานะล่าสุด: ' + (gs.state === 'synced' ? 'ซิงค์สำเร็จ' : gs.state === 'error' ? 'พบข้อผิดพลาด' : (gs.state || '-')));
                                    lines.push('  • ซิงค์ล่าสุด: ' + gsLastSync);
                                    lines.push('  • บันทึกสะสม: ' + (gs.totalMutationsMirrored || 0) + ' ครั้ง');
                                } else {
                                    lines.push('📡 Active Data Source:');
                                    if (active === 'google-sheets') {
                                        lines.push('  ▶ 📊 Google Sheets (Failover Active)');
                                        lines.push('  (Firebase is unavailable; automatically switched to Google Sheets backup)');
                                    } else if (active === 'firebase') {
                                        lines.push('  ▶ ☁️ Firebase Realtime Database (Primary Cloud)');
                                    } else {
                                        lines.push('  ▶ 💾 Local Mode (Offline Fallback)');
                                    }
                                    lines.push('');
                                    lines.push('☁️ Firebase Status:');
                                    lines.push('  • Connection: ' + (st.connected ? 'Connected' : st.status === 'quota_exceeded' ? 'Quota Exceeded' : 'Offline / Disconnected'));
                                    lines.push('  • Project ID: ' + (st.projectId || '-'));
                                    lines.push('  • Cloud Data Ready: ' + (st.cloudDataReady ? 'Yes' : 'No'));
                                    lines.push('  • Last Cloud Sync: ' + fbLastSync);
                                    lines.push('  • Total Bosses in Cloud: ' + (st.totalBosses || 0));
                                    lines.push('');
                                    lines.push('📊 Google Sheets Status (Parallel Backup):');
                                    lines.push('  • Configured: ' + (gs.configured ? 'Configured' : 'Not configured'));
                                    lines.push('  • Parallel Mirror: ' + (gs.enabled ? 'Active' : 'Disabled'));
                                    lines.push('  • Auto-Failover: ' + (gs.autoFailover ? 'Enabled (Auto-fallback on Firebase failure)' : 'Disabled'));
                                    lines.push('  • Last State: ' + (gs.state || '-'));
                                    lines.push('  • Last Sync: ' + gsLastSync);
                                    lines.push('  • Mirrored Mutations: ' + (gs.totalMutationsMirrored || 0));
                                }
                                alert(lines.join('\\n'));
                            }).catch(err => alert(isTh ? ('เกิดข้อผิดพลาดในการตรวจสอบสถานะ Firebase\\n' + err.message) : ('Firebase Status Error\\n' + err.message)));
                    };
                }
                updateFbBadge();
                setInterval(function() { if (document.visibilityState === 'visible') updateFbBadge(); }, 60000);
            })();
        </script>
    </body>
</html>`;
}

// Helper: Response dispatcher (Inertia JSON vs Full HTML)
function sendInertia(req, res, component, props, url) {
    const targetUrl = url || req.originalUrl || req.url;
    const pageData = {
        component,
        props,
        url: targetUrl,
        version: INERTIA_VERSION,
        clearHistory: false,
        encryptHistory: false
    };

    const isInertia = Boolean(
        req.headers['x-inertia'] ||
        req.headers['x-requested-with'] === 'XMLHttpRequest' ||
        (req.headers.accept && req.headers.accept.includes('application/json'))
    );

    if (isInertia) {
        res.setHeader('X-Inertia', 'true');
        res.setHeader('Vary', 'Accept-Encoding, X-Inertia');
        return res.json(pageData);
    }

    const html = renderHtml(pageData, props.name || '#Kain7');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
}

// Helper: For non-GET mutations, return updated Inertia JSON directly to update client state immediately
function respondInertiaOrRedirect(req, res, targetUrl = '/') {
    const isInertia = Boolean(
        req.headers['x-inertia'] ||
        req.headers['x-requested-with'] === 'XMLHttpRequest' ||
        (req.headers.accept && req.headers.accept.includes('application/json'))
    );

    if (isInertia) {
        return sendInertia(req, res, 'dashboard', getDashboardProps(req), targetUrl === '/' ? dashboardUrl(req) : targetUrl);
    }
    res.setHeader('X-Inertia', 'true');
    res.redirect(303, targetUrl === '/' ? dashboardUrl(req) : targetUrl);
}

// ---------- Game servers (server/servers.js) ----------
function currentServer(req) {
    const settings = db.getSettings();
    const locked = sessionServer(req);
    if (locked) return Servers.get(settings, locked) || Servers.get(settings, 'main');
    return Servers.resolve(req, settings);
}

// The dashboard URL keeps the server, so a reload or a shared link opens the same server.
function dashboardUrl(req) {
    const server = currentServer(req);
    return server.main ? '/' : `/?server=${encodeURIComponent(server.id)}`;
}

function serverBosses(server) {
    return db.getBosses().filter(boss => Servers.inServer(boss, server.id));
}

function serverEvents(server) {
    return db.getEvents().filter(event => Servers.inServer(event, server.id));
}

function serverAllEvents(server) {
    return db.getAllEvents().filter(event => Servers.inServer(event, server.id));
}

// What every screen needs about the servers: the list for the switcher and the one shown.
function serverListForClient(settings, req) {
    const locked = req ? sessionServer(req) : null;
    const manager = req ? isMainAdmin(req) : false;
    const raw = Servers.rawServers(settings);
    return Servers.list(settings).filter(s => !locked || s.id === locked).map(s => ({
        ...(manager && !s.main ? { hasMemberPassword: Boolean(raw[s.id]?.memberPasswordHash) } : {}),
        id: s.id, name: s.name, color: s.color, main: s.main,
        invasionLabel: s.invasionLabel, invasionColor: s.invasionColor, hideInvasionBosses: s.hideInvasionBosses
    }));
}

// Scoped dashboard data shared by the page props and /poll.
function serverScopedData(req) {
    const settings = db.getSettings();
    const server = currentServer(req);
    return {
        server,
        name: server.name,
        bosses: serverBosses(server),
        events: serverEvents(server),
        allEvents: serverAllEvents(server),
        hideInvasionBosses: server.hideInvasionBosses,
        invasionLabel: server.invasionLabel,
        invasionColor: server.invasionColor,
        servers: serverListForClient(settings, req),
        currentServer: server.id,
        canManageServers: isMainAdmin(req)
    };
}

// Per-server copies of the shared settings (announcement, Admin sounds, maintenance end time).
// Each server keeps its own copy (main: where it always was).
function serverSettingOf(server, key) {
    if (server.main && key === 'savedMaintenanceEndTime') return db.getSavedMaintenanceEndTime() || null;
    return Servers.serverSetting(db.getSettings(), server.id, key) || null;
}

// Live event without a text or a name: background tabs of that server (or of every server) read
// /poll once. Open tabs poll anyway.
function dataChanged(server) {
    return { type: 'data_changed', ...(server ? { server_id: server.id } : {}) };
}

async function setServerSetting(server, key, value, options) {
    if (server.main && key === 'savedMaintenanceEndTime') return db.setSavedMaintenanceEndTime(value);
    const update = Servers.serverSettingsUpdate(db.getSettings(), server.id, { [key]: value });
    if (update) await db.updateSettings(update, options);
}

// Announcements go out with a live event in the same write, so a tab in the background hears them
// too. The event never carries the text: tracker/liveEvent is publicly readable.
function saveAnnouncement(server, announcement) {
    return setServerSetting(server, 'announcement', announcement, {
        liveEvent: { type: 'announcement', server_id: server.id, urgent: Boolean(announcement.urgent), resent_at: announcement.resent_at }
    });
}

// Live events of another server's bosses or events are not sent to this page.
function liveEventFor(event, server) {
    if (!event) return null;
    const item = event.boss || event.event;
    if (item && !Servers.inServer(item, server.id)) return null;
    if (!item && event.bossId) {
        const boss = db.getBoss(event.bossId);
        if (boss && !Servers.inServer(boss, server.id)) return null;
    }
    if (!item && event.server_id && event.server_id !== server.id) return null;
    return event;
}

// A password-locked session (game servers) may change only its own server's bosses and events.
function guardServerItems(req, res, next) {
    const locked = sessionServer(req);
    if (!locked || ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const match = /^\/(bosses|events)\/(\d+)(\/|$)/.exec(req.path);
    if (!match) return next();
    const item = match[1] === 'bosses' ? db.getBoss(Number(match[2])) : (db.getAllEvents() || []).find(e => e.id === Number(match[2]));
    if (item && !Servers.inServer(item, locked)) return res.status(403).json({ success: false, message: 'Not on your server' });
    return next();
}

function isAuthenticated(req) {
    return Boolean(getSessionRole(req));
}

function getSessionData(req) {
    const sess = req.cookies['boss_session'] || req.cookies['remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d'] || '';
    const data = readSession(sess);
    return data ? { role: data.role, guestId: data.guestId || null, pfp: data.pfp || '', server: data.server || null } : null;
}

// The server a session is locked to (owner 2026-12-15: "แอทมินจะต้องมีแถบเซิฟไห้เลือก แต่เมมเบอร์
// จะเห็นแค่บอสตัวเอง"). Admin: null, may switch servers. Member and guest: the server of the
// password they used; the old Member password and main guest passes mean the main server.
function sessionServer(req) {
    const session = getSessionData(req);
    if (!session) return null;
    return session.server || (session.role === 'admin' ? null : 'main');
}

function getSessionRole(req) {
    return getSessionData(req)?.role || null;
}

function requireSession(req, res, next) {
    const session = getSessionData(req);
    const role = session?.role || null;
    if (role) {
        req.user = { role, server: session.server || null };
        return next();
    }
    const requestPath = req.originalUrl || req.url || req.path || '';
    const json = requestPath.startsWith('/api/') || ['/poll', '/live-event'].includes(req.path) ||
        req.headers['x-requested-with'] === 'XMLHttpRequest' || String(req.headers.accept || '').includes('application/json');
    if (json) return res.status(401).json({ success: false, message: 'Authentication required', loginUrl: '/login' });
    return res.redirect(303, '/login');
}

function requireAdmin(req, res, next) {
    if (getSessionRole(req) === 'admin') return next();
    return res.status(403).json({ success: false, message: 'Admin access required' });
}

// Admin work that is not tied to one server (servers and their passwords, Sheets, backups,
// force reload, the midnight log). Every Admin session is a main-server login today; the check
// stays so a server-locked session can never reach these routes.
function isMainAdmin(req) {
    const session = getSessionData(req);
    return Boolean(session && session.role === 'admin' && !session.server);
}

function requireMainAdmin(req, res, next) {
    if (isMainAdmin(req)) return next();
    return res.status(403).json({ success: false, message: 'Main Admin access required' });
}

function requireSameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    try {
        if (new URL(origin).host === req.headers.host) return next();
    } catch (_) {}
    return res.status(403).json({ success: false, message: 'Invalid request origin' });
}

// Helper: Build Dashboard Props
function getDashboardProps(req) {
    const settings = db.getSettings();
    const role = getSessionRole(req);
    const isAdmin = role === 'admin';
    const isGuest = role === 'guest';
    const scoped = serverScopedData(req);

    return {
        errors: {},
        name: scoped.name,
        auth: {
            user: {
                id: isAdmin ? 1 : isGuest ? 3 : 2,
                name: isAdmin ? 'admin' : isGuest ? 'guest' : 'kain7',
                email: isAdmin ? 'admin@boss.local' : isGuest ? 'guest@boss.local' : 'member@boss.local',
                email_verified_at: '2026-03-11T22:46:43.000000Z',
                role: role,
                two_factor_secret: null,
                two_factor_recovery_codes: null,
                two_factor_confirmed_at: null,
                created_at: '2026-03-11T22:46:43.000000Z',
                updated_at: '2026-03-11T22:46:43.000000Z'
            }
        },
        sidebarOpen: true,
        bosses: scoped.bosses,
        events: scoped.events,
        allEvents: scoped.allEvents,
        hideInvasionBosses: scoped.hideInvasionBosses,
        invasionLabel: scoped.invasionLabel,
        invasionColor: scoped.invasionColor,
        servers: scoped.servers,
        currentServer: scoped.currentServer, canManageServers: scoped.canManageServers,
        announcement: serverSettingOf(scoped.server, 'announcement'),
        sharedSounds: serverSettingOf(scoped.server, 'sharedSounds'),
        riftHookEnabled: settings.riftHookEnabled === true,
        ...(scoped.canManageServers ? { riftHookServer: riftHookServerId(settings) } : {}),
        appDownloadUrl: settings.appDownloadUrl || null,
        resetTimeConfigs: db.getResetConfigs(),
        savedMaintenanceEndTime: serverSettingOf(scoped.server, 'savedMaintenanceEndTime'),
        serverTime: Date.now(),
        dataRevision: db.getDataRevision()
    };
}

// ==========================================================
// INERTIA PAGE ROUTES
// ==========================================================

// GET / or /dashboard -> Dashboard (login required)
app.all(['/', '/dashboard'], async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return res.status(405).end();
    }
    if (!isAuthenticated(req)) {
        return res.redirect(303, '/login');
    }
    const cloudReady = !process.env.VERCEL || await db.ensureCloudDataReady();
    if (!cloudReady) {
        res.set('Retry-After', '2');
        res.set('Content-Type', 'text/html; charset=utf-8');
        return res.status(503).send(`<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="2"><title>Loading Boss Tracker</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#fff;font-family:system-ui}.box{text-align:center}.spin{margin:0 auto 16px;width:32px;height:32px;border:3px solid #3f3f46;border-top-color:#f59e0b;border-radius:50%;animation:s 1s linear infinite}@keyframes s{to{transform:rotate(360deg)}}p{color:#a1a1aa}</style></head><body><main class="box"><div class="spin"></div><strong>Loading latest boss data</strong><p>กำลังโหลดข้อมูลบอสล่าสุด ระบบจะลองใหม่อัตโนมัติ</p></main></body></html>`);
    }
    await db.autoAdvanceOverdueBosses();
    sendInertia(req, res, 'dashboard', getDashboardProps(req), dashboardUrl(req));
});

// Direct URL shortcuts to password management
app.all(['/admin', '/passwords', '/password'], (req, res) => {
    if (!isAuthenticated(req)) {
        return res.redirect('/login?pwd=1');
    }
    return res.redirect('/?pwd=1');
});

// GET /login -> Login Form (Redirects to dashboard if already authenticated)
app.get('/login', (req, res) => {
    if (isAuthenticated(req)) {
        return res.redirect('/');
    }
    const settings = db.getSettings();
    sendInertia(req, res, 'auth/login', {
        errors: {},
        name: settings.serverName || '#Kain7',
        auth: { user: null },
        sidebarOpen: true,
        status: null
    }, '/login');
});

// Everything the typed password opens, from this instance's settings.
function matchPassword(pass, settings) {
    const admin = verifyPassword(pass, settings.adminPassword, settings.adminPasswordHash);
    const member = verifyPassword(pass, settings.memberPassword, settings.memberPasswordHash);
    // A server's own Member password (game servers): the session is locked to that server.
    const server = !admin && !member && Object.entries(Servers.rawServers(settings))
        .find(([, entry]) => entry.memberPasswordHash && verifyPassword(pass, null, entry.memberPasswordHash));
    const guest = (settings.temporaryPasswords || []).find(t => verifyPassword(pass, t.password, t.passwordHash));
    return { admin, member, server: server ? { role: 'member', server: server[0] } : null, guest: guest || null };
}

// POST /login -> Authenticate
app.post('/login', limitLogin, async (req, res) => {
    if (process.env.VERCEL || !db.isCloudDataReady()) {
        try {
            await db.ensureCloudDataReady();
        } catch (_) {}
    }
    const { name, username, password } = req.body || {};
    const text = value => (typeof value === 'string' ? value.trim() : '');
    const user = (text(name) || text(username)).toLowerCase();
    const pass = text(password);
    // Without the cloud snapshot, settings are the bundled store.json: checking passwords
    // against them would accept old passwords and reject the current ones.
    const cloudNotReady = Boolean(process.env.VERCEL) && !db.isCloudDataReady();
    let match = cloudNotReady ? {} : matchPassword(pass, db.getSettings());
    // An idle instance may not know a password made a moment ago: ask Firebase once before saying no.
    if (!cloudNotReady && !Object.values(match).some(Boolean)) {
        const known = db.getDataRevision();
        await db.catchUp();
        if (db.getDataRevision() !== known) match = matchPassword(pass, db.getSettings());
    }
    const settings = db.getSettings();
    const { admin: isAdminPass, member: isMemberPass, server: serverLogin, guest: guestEntry } = match;

    let sessionRole = null;
    let errorMessage = null;

    // Smart role resolution: verify password and grant matching role
    if (user === 'admin' && isAdminPass) {
        sessionRole = 'admin';
    } else if (user === 'kain7' && isMemberPass) {
        sessionRole = 'member';
    } else if (user === 'guest' && guestEntry) {
        if (new Date(guestEntry.expiresAt).getTime() <= Date.now()) {
            errorMessage = 'รหัสผ่านชั่วคราวหมดอายุแล้ว (Guest Access Expired)';
        } else {
            sessionRole = 'guest';
        }
    } else if (isAdminPass) {
        // Admin password always grants Admin access regardless of active tab
        sessionRole = 'admin';
    } else if (isMemberPass) {
        // Member password always grants Member access even if Admin or Guest tab was accidentally tapped
        sessionRole = 'member';
    } else if (serverLogin) {
        sessionRole = serverLogin.role;
    } else if (guestEntry) {
        if (new Date(guestEntry.expiresAt).getTime() <= Date.now()) {
            errorMessage = 'รหัสผ่านชั่วคราวหมดอายุแล้ว (Guest Access Expired)';
        } else {
            sessionRole = 'guest';
        }
    } else if (cloudNotReady) {
        errorMessage = 'ระบบกำลังเริ่มต้น กรุณาลองใหม่ในไม่กี่วินาที (Server is starting, try again)';
    } else if (db.isBackupSnapshot()) {
        errorMessage = 'ฐานข้อมูลหลักขัดข้องชั่วคราว ตอนนี้ดูได้เฉพาะเครื่องที่ล็อกอินไว้แล้ว (Database is down: only devices already logged in can view)';
    } else {
        errorMessage = 'รหัสผ่านไม่ถูกต้อง';
    }

    if (sessionRole === 'guest' && guestEntry) {
        db.countGuestLogin(guestEntry.id).catch(e => console.error('Guest stats update error:', e.code || e.message));
    }

    if (!sessionRole) {
        if (req.headers['x-inertia']) {
            res.setHeader('X-Inertia', 'true');
            return res.status(422).json({
                component: 'auth/login',
                props: {
                    errors: { password: errorMessage },
                    name: settings.serverName || '#Kain7',
                    auth: { user: null },
                    sidebarOpen: true,
                    status: null
                },
                url: '/login',
                version: INERTIA_VERSION
            });
        }
        return res.status(401).send(renderLoginHtml({
            component: 'auth/login',
            props: { errors: { password: errorMessage } }
        }, settings.serverName || '#Kain7'));
    }

    const maxAgeSeconds = (sessionRole === 'guest' && guestEntry?.expiresAt)
        ? Math.max(60, Math.floor((new Date(guestEntry.expiresAt).getTime() - Date.now()) / 1000))
        : SESSION_MAX_AGE_SECONDS;

    const sessionServerId = sessionRole === 'guest' ? (guestEntry?.server_id || null) : (serverLogin && sessionRole === serverLogin.role ? serverLogin.server : null);
    const sessionVal = createSession(sessionRole, maxAgeSeconds, { guestId: sessionRole === 'guest' ? guestEntry?.id : undefined, server: sessionServerId });
    const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', [
        `boss_session=${sessionVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`,
        `remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d=${sessionVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
    ]);
    return res.redirect(303, '/');
});

// GET & POST /logout -> Clear cookies and redirect to /login
app.all('/logout', (req, res) => {
    const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', [
        `boss_session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax${secure}`,
        `remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
    ]);
    if (req.headers['x-inertia']) {
        res.setHeader('X-Inertia-Location', '/login');
        return res.status(409).send('');
    }
    res.redirect(303, '/login');
});

// One-minute trigger for phone alerts (Google Apps Script). Authenticated by a shared
// secret instead of a session; it reads only the in-memory cache and never writes Firebase
// on a timer.
function hasValidPushTickSecret(req) {
    const expected = String(process.env.PUSH_TICK_SECRET || '');
    const provided = String(req.headers['x-push-tick-secret'] || '');
    if (!expected || !provided) return false;
    const a = crypto.createHash('sha256').update(expected).digest();
    const b = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(a, b);
}

app.post('/api/push/tick', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.PUSH_TICK_SECRET) return res.status(503).json({ success: false, message: 'Push trigger is not configured' });
    if (!hasValidPushTickSecret(req)) return res.status(401).json({ success: false, message: 'Invalid trigger secret' });
    // Never alert from the bundled fallback data, nor from times an instance slept through: the
    // trigger covers the same minutes again next time.
    if ((process.env.VERCEL && !db.isCloudDataReady()) || !(await db.catchUpAfterSleep())) return res.status(503).json({ success: false, message: 'Data not ready' });
    try {
        const result = await push.tick({
            bosses: db.getBosses(),
            events: db.getEvents(),
            hideInvasion: Boolean(db.getSettings()?.hideInvasionBosses),
            invasionLabel: db.getSettings()?.invasionLabel || 'L3',
            servers: Servers.list(db.getSettings()),
            calculateBossAutoAdvance: db.calculateBossAutoAdvance,
            since: req.body?.since
        });
        return res.json({ success: true, ...result });
    } catch (e) {
        console.error('[Push] tick failed:', e?.message || e);
        return res.status(500).json({ success: false, message: 'Tick failed' });
    }
});

// Midnight log rows for every game server. The main server keeps its old names ("Main" and the
// invasion label); another server is saved under its name, and its invasion bosses under
// "<name> <label>", so each server's nights stay apart in the log.
function snapshotAllServers(settings, now) {
    const all = db.getBosses();
    const rows = [];
    for (const server of Servers.list(settings)) {
        const bosses = all.filter(boss => Servers.inServer(boss, server.id));
        const part = bossReport.snapshotRows({ bosses, invasionLabel: server.main ? server.invasionLabel : `${server.name} ${server.invasionLabel}` }, now, 7);
        for (const row of part) {
            if (!server.main && row.server === bossReport.MAIN_SERVER) row.server = server.name;
            rows.push(row);
        }
    }
    return rows;
}

// GET /api/report/snapshot -> midnight log snapshot for the Apps Script trigger
// (invasionLogTick, Mon/Wed/Fri). Same secret as the push tick. Built from the in-memory
// cache: no Firebase read on an instance that stayed awake, and no write at all.
app.get('/api/report/snapshot', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.PUSH_TICK_SECRET) return res.status(503).json({ success: false, message: 'Trigger is not configured' });
    if (!hasValidPushTickSecret(req)) return res.status(401).json({ success: false, message: 'Invalid trigger secret' });
    if ((process.env.VERCEL && !db.isCloudDataReady()) || !(await db.catchUpAfterSleep())) return res.status(503).json({ success: false, message: 'Data not ready' });
    const settings = db.getSettings();
    const now = Date.now();
    res.json({
        success: true,
        takenAt: now,
        rows: snapshotAllServers(settings, now)
    });
});

// POST /api/report/after-log -> owner's rule: once the midnight log is saved (Apps Script
// calls this only after writing it), hide invasion bosses on the dashboard and clear their
// times until Admin shows them again. Normal bosses are never touched. Same trigger secret
// as the push tick, and accepted only in the first two hours after the midnight that ends a
// Monday, Wednesday or Friday (Thailand time), so a stray call cannot wipe times by day.
const INVASION_RESET_FIELDS = {
    last_kill_time: null,
    next_spawn: null,
    pinned_alive: false,
    auto_advanced: false,
    post_maintenance: false,
    pre_spawned: false,
    pre_spawn_expires_at: null,
    alerted_by: null
};

function isAfterLogWindow(nowMs = Date.now()) {
    const thai = new Date(nowMs + 7 * 60 * 60 * 1000);
    return [2, 4, 6].includes(thai.getUTCDay()) && thai.getUTCHours() < 2; // Tue/Thu/Sat 00:00–01:59
}

app.post('/api/report/after-log', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.PUSH_TICK_SECRET) return res.status(503).json({ success: false, message: 'Trigger is not configured' });
    if (!hasValidPushTickSecret(req)) return res.status(401).json({ success: false, message: 'Invalid trigger secret' });
    if (process.env.VERCEL && !db.isCloudDataReady()) return res.status(503).json({ success: false, message: 'Data not ready' });
    if (!isAfterLogWindow()) return res.status(409).json({ success: false, message: 'Outside the after-log window' });
    try {
        // Every server's invasion is hidden (per-key settings write: the main key, plus the
        // servers entry only when another server exists).
        const settingsNow = db.getSettings();
        const hideAll = { hideInvasionBosses: true };
        const others = Servers.rawServers(settingsNow);
        if (Object.keys(others).length) {
            hideAll.servers = Object.fromEntries(Object.entries(others).map(([id, v]) => [id, { ...v, hideInvasionBosses: true }]));
        }
        await db.updateSettings(hideAll);
        let cleared = 0;
        await db.batchUpdateBosses(boss => {
            if (!boss.is_invasion) return null; // never touch normal bosses
            cleared++;
            return { ...INVASION_RESET_FIELDS };
        }, { liveEvent: dataChanged() });
        return res.json({ success: true, hidden: true, cleared });
    } catch (e) {
        console.error('[Report] after-log reset failed:', e?.message || e);
        return res.status(500).json({ success: false, message: 'Reset failed' });
    }
});

// POST /api/rift/opened -> a phone or emulator that sees the game's "rift has appeared"
// notification (PURPLE app, forwarded by MacroDroid) marks the rift as opened, the same as
// Admin pressing ✅ with the lobby time. Authenticated by RIFT_HOOK_SECRET (header
// x-rift-hook-secret), not a session. The notification comes when the lobby opens (owner,
// 2026-12-07), so the lobby is the request time to the second; an optional delay_min moves it
// back. A repeat within 20 minutes of the last accepted call, or for a run already marked
// opened within 20 minutes, writes nothing.
function hasValidRiftHookSecret(req) {
    const expected = String(process.env.RIFT_HOOK_SECRET || '');
    const provided = String(req.headers['x-rift-hook-secret'] || '');
    if (!expected || !provided) return false;
    const a = crypto.createHash('sha256').update(expected).digest();
    const b = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(a, b);
}

const RIFT_HOOK_DUPLICATE_MS = 20 * 60 * 1000;

// The one server the PURPLE account plays on (owner 2026-12-15: one account, one server).
// null = the chosen server no longer exists.
function riftHookServerId(settings) {
    const server = Servers.get(settings, (settings && settings.riftHookServer) || 'main');
    return server ? server.id : null;
}

// The phone keeps sending the same boss_id whichever server Admin picked, so the ID is mapped to
// the same rift on that server: itself, its copy (copied_from), or the one rift with its name.
function riftHookTarget(body, serverId) {
    // Stored (not projected) rift bosses; the projection is only for display.
    const all = db.getBosses().filter(RiftSchedule.isRift).map(b => db.getBoss(b.id)).filter(Boolean);
    const rifts = all.filter(b => Servers.inServer(b, serverId));
    const id = body && body.boss_id !== undefined ? Number(body.boss_id) : null;
    if (id === null) return rifts.length === 1 ? rifts[0] : null;
    const sent = all.find(b => Number(b.id) === id);
    const direct = rifts.find(b => Number(b.id) === id);
    if (direct) return direct;
    const origin = Number((sent && sent.copied_from) || id);
    const linked = rifts.filter(b => Number(b.id) === origin || Number(b.copied_from) === origin);
    if (linked.length === 1) return linked[0];
    const named = sent ? rifts.filter(b => String(b.name || '').trim().toLowerCase() === String(sent.name || '').trim().toLowerCase()) : [];
    return named.length === 1 ? named[0] : null;
}

app.post('/api/rift/opened', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!process.env.RIFT_HOOK_SECRET) return res.status(503).json({ success: false, message: 'Rift hook is not configured' });
    if (!hasValidRiftHookSecret(req)) return res.status(401).json({ success: false, message: 'Invalid hook secret' });
    if (process.env.VERCEL && !db.isCloudDataReady()) return res.status(503).json({ success: false, message: 'Data not ready' });
    // Optional helper: Admin switches it on in Settings → Rift. Off = accepted but ignored, no write.
    if (db.getSettings().riftHookEnabled !== true) return res.json({ success: true, ignored: true, reason: 'disabled' });
    const hookServer = riftHookServerId(db.getSettings());
    if (!hookServer) return res.json({ success: true, ignored: true, reason: 'server_missing' });
    const boss = riftHookTarget(req.body || {}, hookServer);
    if (!boss) return res.status(404).json({ success: false, message: 'Rift boss not found: send boss_id' });
    // How late PURPLE is: Admin's "PURPLE late by (sec)" on the rift (default 0), so tuning it needs
    // no code change or deploy (owner 2026-12-07). A delay_min sent by the device overrides it.
    const delay = Number(req.body && req.body.delay_min);
    const savedSec = Number(boss.rift && boss.rift.hook_delay_sec);
    const delaySec = Number.isFinite(delay) ? Math.max(0, Math.min(10, delay)) * 60
        : Number.isFinite(savedSec) ? Math.max(0, Math.min(600, savedSec)) : 0;
    const now = Date.now();
    const lobbyMs = Math.floor((now - delaySec * 1000) / 1000) * 1000; // exact to the second
    // The Maluk notification stays in the phone's list, and MacroDroid fires again whenever PURPLE
    // posts or updates any other notification (13:36, 14:03, 14:41 on 2026-12-07). A real next run
    // is never sooner than one lobby-to-lobby gap (about 6 h), so for half that gap after the last
    // accepted call, or after the opened run Admin set, every call is a repeat: no write, and it
    // never overwrites Admin's fix (owner 2026-12-07).
    const quietMs = Math.max(RIFT_HOOK_DUPLICATE_MS,
        Math.min(RiftSchedule.cycleMinutes(boss.rift || {}), RiftSchedule.skipMinutes(boss.rift || {})) * 60 * 1000 / 2);
    const lastHookMs = Date.parse(boss.rift_hook_at || '');
    if (Number.isFinite(lastHookMs) && Math.abs(now - lastHookMs) < quietMs) {
        return res.json({ success: true, unchanged: true, reason: 'repeat', hook_at: new Date(lastHookMs).toISOString() });
    }
    const openedAt = boss.rift && boss.rift.confirmed === true ? Date.parse(boss.rift.open_at || '') : NaN;
    if (Number.isFinite(openedAt) && Math.abs(now - openedAt) < quietMs) {
        return res.json({ success: true, unchanged: true, reason: 'run_already_opened', open_at: new Date(openedAt).toISOString() });
    }
    const current = RiftSchedule.riftState(boss.rift || {}, now);
    if (current && boss.rift && boss.rift.confirmed === true && current.k === 0 && Math.abs(current.lobbyAt - lobbyMs) <= RIFT_HOOK_DUPLICATE_MS) {
        return res.json({ success: true, unchanged: true, lobby_at: new Date(current.lobbyAt).toISOString() });
    }
    try {
        const openAt = RiftSchedule.openAtFromLobby(new Date(lobbyMs).toISOString(), boss.rift || {});
        const rift = { ...RiftSchedule.normalizeRift({ open_at: openAt }, boss.rift || {}), confirmed: true };
        const updates = {
            rift, kind: 'rift', is_invasion: false, pinned_alive: false,
            // Kept on the boss (not in rift) so Admin sees PURPLE's time in Edit / 🕒 and can reuse it.
            rift_hook_at: new Date(now).toISOString(),
            rift_hook_lobby_at: new Date(lobbyMs).toISOString()
        };
        clearPreSpawnAlert(updates);
        // Same single write; the live event type lets every screen play the rift sound and flash the row.
        await db.updateBoss(boss.id, updates, { eventType: 'rift_opened' });
        return res.json({ success: true, boss_id: boss.id, lobby_at: new Date(lobbyMs).toISOString() });
    } catch (e) {
        console.error('[Rift hook] failed:', e?.message || e);
        return res.status(500).json({ success: false, message: 'Rift hook failed' });
    }
});

app.use(requireSession);
app.use(requireSameOrigin);
app.use(guardServerItems);

// GET /api/report/log (Admin only) -> the last 30 days of midnight snapshots, read from
// the "Invasion Log" tab through Apps Script. One request per click.
app.get('/api/report/log', requireMainAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const result = await require('./google-sheets').readLog(db.getSettings());
    res.status(result.success ? 200 : 502).json(result);
});

// POST /api/report/log/import (Admin only) -> put one logged night's invasion-server times
// back on the invasion bosses. The server re-reads that night from the log (the browser
// only names it), matches bosses by ID, and writes once through batchUpdateBosses (atomic,
// revision bump, Sheets mirror). Bosses whose spawn has passed are caught up to their next
// cycle in the same write, and the pre-spawn alert fields are cleared.
app.post('/api/report/log/import', requireMainAdmin, async (req, res) => {
    if (process.env.VERCEL && !db.isCloudDataReady()) return res.status(503).json({ success: false, reason: 'not_ready' });
    const { date, loggedAt, server } = req.body || {};
    if (!date || !loggedAt || !server || server === bossReport.MAIN_SERVER) {
        return res.status(400).json({ success: false, reason: 'bad_request' });
    }
    const log = await require('./google-sheets').readLog(db.getSettings());
    if (!log.success) return res.status(502).json(log);
    const night = (log.days || []).find(day => day.date === date && day.loggedAt === loggedAt);
    const rows = night ? (night.rows || []).filter(row => row.server === server && row.kind === 'invasion') : [];
    if (!rows.length) return res.status(404).json({ success: false, reason: 'not_found' });

    const invasionBosses = db.getBosses().filter(boss => boss.is_invasion);
    const plan = new Map();
    const skipped = [];
    for (const row of rows) {
        const byId = invasionBosses.find(boss => String(boss.id) === String(row.id));
        const byName = invasionBosses.filter(boss => boss.name === row.name);
        const boss = byId || (byName.length === 1 ? byName[0] : null);
        const kill = Date.parse(row.killIso);
        const spawn = Date.parse(row.spawnIso);
        if (!boss || !Number.isFinite(spawn)) { skipped.push(row.name); continue; }
        plan.set(boss.id, {
            last_kill_time: Number.isFinite(kill) ? new Date(kill).toISOString() : null,
            next_spawn: new Date(spawn).toISOString(),
            pinned_alive: row.status === 'alive',
            auto_advanced: false,
            post_maintenance: false,
            pre_spawned: false,
            pre_spawn_expires_at: null,
            alerted_by: null
        });
    }
    if (!plan.size) return res.status(404).json({ success: false, reason: 'no_match', skipped });
    const now = Date.now();
    await db.batchUpdateBosses(boss => {
        const updates = plan.get(boss.id);
        if (!updates) return null;
        const caughtUp = db.calculateBossAutoAdvance({ ...boss, ...updates }, now);
        return caughtUp ? { ...updates, ...caughtUp, auto_advanced: true } : updates;
    }, { liveEvent: dataChanged() });
    res.json({ success: true, imported: plan.size, skipped });
});

app.use('/api/v1/push', require('./routes/push')(getSessionData));

// POST /api/report/sheets (Admin only) -> Apps Script writes the formatted "Boss Report"
// tab and returns its link. The report is built here from the server's own boss data;
// the browser only picks view, language, timezone and the two show switches. It reads
// the in-memory cache (no Firebase access) and writes nothing to the tracker data.
app.post('/api/report/sheets', requireAdmin, async (req, res) => {
    if (process.env.VERCEL && !db.isCloudDataReady()) return res.status(503).json({ success: false, reason: 'not_ready' });
    const body = req.body || {};
    const view = ['normal', 'invasion', 'all'].includes(body.view) ? body.view : 'all';
    const lang = body.lang === 'th' ? 'th' : 'en';
    const tz = Number(body.tz) === 8 ? 8 : 7;
    const settings = db.getSettings();
    const now = Date.now();
    const server = currentServer(req);
    const report = bossReport.buildReport({
        bosses: serverBosses(server),
        hideInvasionBosses: server.hideInvasionBosses,
        invasionLabel: server.invasionLabel
    }, now, { showUnset: body.showUnset === true, showLocation: body.showLocation === true, lang });
    const result = await require('./google-sheets').writeReport(bossReport.reportSheetData(report, view, now, tz, lang), settings);
    res.status(result.success ? 200 : 502).json(result);
});

// GET /poll -> Real-time polling
app.get('/poll', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (process.env.VERCEL && !db.isCloudDataReady()) {
        res.set('Retry-After', '2');
        return res.status(503).json({ notReady: true, stale: true, source: 'local-fallback', serverTime: Date.now() });
    }
    await db.autoAdvanceOverdueBosses();
    const settings = db.getSettings();
    const scoped = serverScopedData(req);
    const payload = {
        bosses: scoped.bosses,
        events: scoped.events,
        allEvents: scoped.allEvents,
        servers: scoped.servers,
        currentServer: scoped.currentServer, canManageServers: scoped.canManageServers,
        announcement: serverSettingOf(scoped.server, 'announcement'),
        sharedSounds: serverSettingOf(scoped.server, 'sharedSounds'),
        riftHookEnabled: settings.riftHookEnabled === true,
        ...(scoped.canManageServers ? { riftHookServer: riftHookServerId(settings) } : {}),
        appDownloadUrl: settings.appDownloadUrl || null,
        appVersion: APP_VERSION,
        hideInvasionBosses: scoped.hideInvasionBosses,
        invasionLabel: scoped.invasionLabel,
        invasionColor: scoped.invasionColor,
        resetTimeConfigs: db.getResetConfigs(),
        savedMaintenanceEndTime: serverSettingOf(scoped.server, 'savedMaintenanceEndTime'),
        forceReloadAt: settings.forceReloadAt || null,
        liveEvent: liveEventFor(db.getLiveEvent(), currentServer(req)),
        recentLiveEvents: (db.getRecentLiveEvents() || []).filter(ev => liveEventFor(ev, currentServer(req))),
        dataRevision: db.getDataRevision(),
        source: db.getActiveSource(),
        stale: false
    };
    // ?v= is the tag of the client's last payload; unchanged state gets a tiny reply (see poll-saver.js).
    res.json(pollReply(payload, req.query.v, Date.now()));
});

// GET /download/app -> Download Windows Desktop App installer
app.get(['/download/app', '/download/BossTracker.exe', '/download/BossTracker.zip'], (req, res) => {
    try {
        const settings = db.getSettings();
        if (settings && settings.appDownloadUrl) {
            return res.redirect(302, settings.appDownloadUrl);
        }
        return res.redirect(302, 'https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Setup.exe');
    } catch (_) {
        return res.redirect(302, 'https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Setup.exe');
    }
});

// PUT /settings/app-download-url (Admin only)
app.put('/settings/app-download-url', requireMainAdmin, async (req, res) => {
    const { url } = req.body;
    await db.updateSettings({ appDownloadUrl: (url || '').trim() || null });
    res.json({ success: true, appDownloadUrl: db.getSettings().appDownloadUrl || null });
});

// Tiny fallback for background tabs when Firebase rules disallow public streams.
app.get('/live-event', (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({
        liveEvent: liveEventFor(db.getLiveEvent(), currentServer(req)),
        recentLiveEvents: (db.getRecentLiveEvents() || []).filter(ev => liveEventFor(ev, currentServer(req))),
        serverTime: Date.now(),
        dataRevision: db.getDataRevision(),
        source: db.getActiveSource(),
        stale: !db.isCloudDataReady() && db.getActiveSource() === 'local'
    });
});

// ==========================================================
// BOSS ACTIONS
// ==========================================================

function getPreSpawnAlertUpdates(boss, role, now = Date.now()) {
    const expiry = new Date(boss.pre_spawn_expires_at || 0).getTime();
    const isActive = boss.pre_spawned && (!Number.isFinite(expiry) || expiry <= 0 || expiry > now);
    if (isActive) {
        return { pre_spawned: false, pre_spawn_expires_at: null, alerted_by: null };
    }
    return {
        pre_spawned: true,
        pre_spawn_expires_at: new Date(now + PRE_SPAWN_ALERT_WINDOW_MS).toISOString(),
        pinned_alive: false,
        alerted_by: role
    };
}

function clearPreSpawnAlert(updates) {
    updates.pre_spawned = false;
    updates.pre_spawn_expires_at = null;
    updates.alerted_by = null;
}

// Double-click alert: toggle on/off, with automatic expiry after five minutes.
app.post('/bosses/:id/notify', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const boss = db.getBoss(id);
    if (!boss) return res.status(404).json({ success: false, message: 'Boss not found' });
    const updated = await db.updateBoss(id, getPreSpawnAlertUpdates(boss, getSessionRole(req)));
    if (updated?.pre_spawned) {
        await push.sendAdminAlert(updated.kind === 'rift' ? RiftSchedule.projectRift(updated, Date.now()) : updated, { hideInvasion: Boolean(db.getSettings()?.hideInvasionBosses), invasionLabel: db.getSettings()?.invasionLabel || 'L3', servers: Servers.list(db.getSettings()) }).catch(() => {});
    }
    if (req.headers['x-inertia']) return respondInertiaOrRedirect(req, res, '/');
    return res.json({ success: true, active: updated.pre_spawned, boss: updated });
});

// ---------- Rift dungeon bosses (kind "rift", public/js/rift-schedule.js) ----------
// A rift has no kill time: the DB keeps next_spawn null and only rift {durations, open_at, close_at}.
// Outbound lists (db.getBosses) project the current/next run, so nothing is written on a timer.
function riftBody(input, previous) {
    try {
        return { rift: RiftSchedule.normalizeRift(input, previous) };
    } catch (e) {
        return { error: e.message };
    }
}

function riftReply(req, res, boss) {
    if (req.headers['x-inertia']) return respondInertiaOrRedirect(req, res, '/');
    return res.json({ success: true, boss: RiftSchedule.projectRift(boss, Date.now()) });
}

const chanceOf = (body) => (body.chance_of_appearing !== undefined ? body.chance_of_appearing : body.chanceOfAppearing);

// Thai boss names (owner 2026-12-24). boss.name stays the English name; name_th is only set when
// Admin types a Thai name, otherwise the built-in list is used. One edit covers every boss with
// the same name (other server, invasion copy) in one write; a server Admin reaches only its server.
const sameBossName = (a, b) => BossNames.key(a.name) === BossNames.key(b.name);
const mayShareName = (req, boss, other) => isMainAdmin(req) || String(boss.server_id || 'main') === String(other.server_id || 'main');

function thaiNameUpdate(body, boss) {
    if (body.name_th === undefined) return {};
    const name_th = BossNames.cleanThai(body.name_th);
    return name_th === (boss.name_th || null) ? {} : { name_th };
}

async function shareThaiName(req, boss) {
    const name_th = boss.name_th || null;
    const needs = other => other.id !== boss.id && sameBossName(other, boss) && (other.name_th || null) !== name_th && mayShareName(req, boss, other);
    if (!db.getBosses().some(needs)) return;
    await db.batchUpdateBosses(other => (needs(other) ? { name_th } : null));
}

// A new boss without its own Thai name takes the one Admin already gave to the same boss.
function newBossThaiName(req, body, name, serverId) {
    const twin = db.getBosses().find(b => b.name_th && sameBossName(b, { name }) && mayShareName(req, { server_id: serverId }, b));
    return BossNames.cleanThai(body.name_th) || (twin ? twin.name_th : null);
}

async function createRiftBoss(req, res) {
    const body = req.body || {};
    const parsed = riftBody(body.rift, null);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    const boss = await db.createBoss({
        name: body.name.trim(),
        location: typeof body.location === 'string' ? body.location.trim() : '',
        interval: 60,
        chance_of_appearing: String(chanceOf(body) !== undefined ? chanceOf(body) : '100'),
        color: body.color ? String(body.color).trim() : null,
        kind: 'rift',
        rift: parsed.rift,
        name_th: newBossThaiName(req, body, body.name, currentServer(req).id),
        server_id: currentServer(req).id
    });
    await shareThaiName(req, boss);
    return riftReply(req, res, boss);
}

function sameRift(a, b) {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const key of keys) {
        const x = a ? a[key] : undefined;
        const y = b ? b[key] : undefined;
        if ((x === undefined || x === null) && (y === undefined || y === null)) continue;
        if (x !== y) return false;
    }
    return true;
}

async function updateRiftBoss(req, res, boss, body) {
    // No kill, no "not spawned", no Still alive, no spawn adjust: Admin enters the open or close time.
    if ((body.last_kill_time !== undefined && body.last_kill_time) || body.still_alive || body.adjust_spawn_minutes !== undefined || body.toggle_maintenance) {
        return res.status(400).json({ success: false, message: 'A rift boss has no kill time: enter its open or close time instead' });
    }
    const updates = {};
    if (body.not_spawned || body.rift_spawned) {
        // Not spawned: the next lobby = this lobby + skip_min (Admin sets it in the Rift dialog).
        // Spawned: the normal timeline follows from that run's start.
        const next = body.not_spawned ? RiftSchedule.skipRun(boss.rift, Date.now()) : RiftSchedule.confirmRun(boss.rift, Date.now());
        if (!next) return res.status(409).json({ success: false, message: 'No rift run to mark right now' });
        // A repeated Spawned (another Admin, or a double press) changes nothing: skip the Firebase write.
        if (sameRift(next, boss.rift) && !boss.pre_spawned) return riftReply(req, res, boss);
        updates.rift = next;
        clearPreSpawnAlert(updates);
    } else if (body.toggle_pre_spawned) {
        Object.assign(updates, getPreSpawnAlertUpdates(boss, getSessionRole(req)));
        delete updates.pinned_alive;
    } else if (body.unset_kill_time || body.last_kill_time !== undefined) {
        updates.rift = { ...RiftSchedule.normalizeRift({}, boss.rift), open_at: null, close_at: null };
        updates.next_spawn = null;
        updates.last_kill_time = null; // marks the live event as boss_time_unset
        clearPreSpawnAlert(updates);
    } else {
        if (body.rift !== undefined) {
            const parsed = riftBody(body.rift, boss.rift);
            if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
            updates.rift = parsed.rift;
            clearPreSpawnAlert(updates);
        }
        if (body.name !== undefined) {
            if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) {
                return res.status(400).json({ success: false, message: BAD_NAME });
            }
            updates.name = body.name.trim();
        }
        Object.assign(updates, thaiNameUpdate(body, boss));
        if (body.location !== undefined) updates.location = String(body.location || '').trim();
        if (chanceOf(body) !== undefined) updates.chance_of_appearing = String(chanceOf(body));
        if (body.color !== undefined) updates.color = body.color ? String(body.color).trim() : null;
    }
    // Rifts never hold a stored spawn time (each stays on the server it was created on).
    Object.assign(updates, { kind: 'rift', is_invasion: false, pinned_alive: false });
    const updated = await db.updateBoss(boss.id, updates);
    if (updates.name_th !== undefined) await shareThaiName(req, updated);
    return riftReply(req, res, updated);
}

const BAD_NAME = 'ชื่อบอสต้องมี 1 ถึง 100 ตัวอักษร / Invalid boss name. Use 1 to 100 characters.';
const BAD_INTERVAL = 'รอบเกิดไม่ถูกต้อง ใส่เป็นชั่วโมง:นาที ตั้งแต่ 00:01 ถึง 168:00 เช่น 10:00 / Invalid boss interval. Enter hours:minutes from 00:01 to 168:00, for example 10:00.';
// "HH:MM" or minutes from a form -> minutes; null when it is not a usable spawn interval.
function intervalMinutesOf(value) {
    const time = /^(\d{1,3}):(\d{1,2})$/.exec(String(value).trim());
    const minutes = time ? Number(time[1]) * 60 + Number(time[2]) : Number(value);
    return minutes > 0 && minutes <= 10080 ? minutes : null;
}

// The first spawn after now, in whole cycles from the given time.
function nextCycle(fromMs, intervalMinutes, now = Date.now()) {
    const cycle = intervalMinutes * 60000;
    return new Date(fromMs > now ? fromMs : fromMs + (Math.floor((now - fromMs) / cycle) + 1) * cycle);
}

// POST /bosses -> Create boss
app.post('/bosses', requireAdmin, async (req, res) => {
    const { name, location, interval, chance_of_appearing, chanceOfAppearing, is_invasion, isInvasion, last_kill_time, color } = req.body;
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
        return res.status(400).json({ success: false, message: BAD_NAME });
    }
    if (req.body.kind === 'rift') return createRiftBoss(req, res);
    const intervalMinutes = interval === undefined ? 60 : intervalMinutesOf(interval);
    if (!intervalMinutes) return res.status(400).json({ success: false, message: BAD_INTERVAL });

    let spawnTime = null;
    let killTime = last_kill_time || null;
    if (killTime) {
        spawnTime = new Date(new Date(killTime).getTime() + intervalMinutes * 60000).toISOString();
    }

    const isInvasionVal = is_invasion !== undefined ? is_invasion : isInvasion;
    const chanceVal = chance_of_appearing !== undefined ? chance_of_appearing : (chanceOfAppearing || '100.00');

    const server = currentServer(req);
    const created = await db.createBoss({
        name,
        name_th: newBossThaiName(req, req.body, name, server.id),
        location: location || '',
        interval: intervalMinutes,
        chance_of_appearing: String(chanceVal),
        is_invasion: Boolean(isInvasionVal),
        color: color ? String(color).trim() : null,
        last_kill_time: killTime,
        next_spawn: spawnTime,
        server_id: server.id
    });
    await shareThaiName(req, created);

    return respondInertiaOrRedirect(req, res, '/');
});

// PUT /bosses/:id -> Update boss / kill / advance / pin / settings
app.put('/bosses/:id', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const boss = db.getBoss(id);
    if (!boss) return respondInertiaOrRedirect(req, res, '/');

    const body = req.body || {};
    if (RiftSchedule.isRift(boss)) return updateRiftBoss(req, res, boss, body);
        const updates = {};

    if (body.last_kill_time !== undefined) {
        if (!body.last_kill_time) {
            updates.last_kill_time = null;
            updates.next_spawn = null;
            updates.pinned_alive = false;
            updates.auto_advanced = false;
            updates.post_maintenance = false;
            clearPreSpawnAlert(updates);
        } else {
            const killDate = new Date(body.last_kill_time);
            if (!isNaN(killDate.getTime())) {
                const intervalMinutes = boss.interval > 0 ? boss.interval : 60;
                let spawnDate = new Date(killDate.getTime() + intervalMinutes * 60000);
                let autoAdvanced = false;

                // Auto-advance if spawn time has already passed!
                // If a player missed hunting rounds or inputs a past kill time (e.g. 04:59:00),
                // automatically calculate and roll forward by interval cycles to the next upcoming future spawn.
                const now = Date.now();
                if (spawnDate.getTime() < now) {
                    spawnDate = nextCycle(spawnDate.getTime(), intervalMinutes, now);
                    autoAdvanced = true;
                }

                updates.last_kill_time = killDate.toISOString();
                updates.next_spawn = spawnDate.toISOString();
                updates.pinned_alive = false;
                updates.auto_advanced = autoAdvanced;
                updates.post_maintenance = false;
                clearPreSpawnAlert(updates);
            }
        }
    } else if (body.not_spawned) {
        let currentNext = boss.next_spawn ? new Date(boss.next_spawn) : new Date();
        const intervalMinutes = boss.interval > 0 ? boss.interval : 60;
        const advanced = nextCycle(currentNext.getTime() + intervalMinutes * 60000, intervalMinutes);
        updates.next_spawn = advanced.toISOString();
        updates.last_kill_time = new Date(advanced.getTime() - intervalMinutes * 60000).toISOString();
        updates.auto_advanced = true;
        updates.pinned_alive = false;
        clearPreSpawnAlert(updates);
    } else if (body.still_alive) {
        updates.pinned_alive = !boss.pinned_alive;
        if (updates.pinned_alive) clearPreSpawnAlert(updates);
    } else if (body.toggle_pre_spawned) {
        Object.assign(updates, getPreSpawnAlertUpdates(boss, getSessionRole(req)));
    } else if (body.toggle_maintenance) {
        updates.post_maintenance = !boss.post_maintenance;
    } else if (body.adjust_spawn_minutes !== undefined) {
        const spawnMinutes = Number(body.adjust_spawn_minutes);
        const spawnDate = new Date(Date.now() + spawnMinutes * 60000);
        updates.next_spawn = spawnDate.toISOString();
        updates.last_kill_time = new Date(spawnDate.getTime() - (boss.interval || 60) * 60000).toISOString();
        updates.pinned_alive = false;
        updates.auto_advanced = false;
        clearPreSpawnAlert(updates);
    } else if (body.unset_kill_time) {
        updates.last_kill_time = null;
        updates.next_spawn = null;
        updates.pinned_alive = false;
        updates.auto_advanced = false;
        updates.post_maintenance = false;
        clearPreSpawnAlert(updates);
    } else if (body.name !== undefined) {
        updates.name = body.name;
        Object.assign(updates, thaiNameUpdate(body, boss));
        if (body.location !== undefined) updates.location = body.location;
        if (body.interval !== undefined) {
            updates.interval = intervalMinutesOf(body.interval);
            if (!updates.interval) return res.status(400).json({ success: false, message: BAD_INTERVAL });
            if (boss.last_kill_time) {
                const killDate = new Date(boss.last_kill_time);
                if (!isNaN(killDate.getTime())) {
                    updates.next_spawn = new Date(killDate.getTime() + updates.interval * 60000).toISOString();
                    clearPreSpawnAlert(updates);
                }
            }
        }
        const chanceVal = body.chance_of_appearing !== undefined ? body.chance_of_appearing : body.chanceOfAppearing;
        if (chanceVal !== undefined) updates.chance_of_appearing = String(chanceVal);
        const isInvVal = body.is_invasion !== undefined ? body.is_invasion : body.isInvasion;
        if (isInvVal !== undefined) updates.is_invasion = Boolean(isInvVal);
        if (body.color !== undefined) updates.color = body.color ? String(body.color).trim() : null;
    } else if (body.color !== undefined) {
        updates.color = body.color ? String(body.color).trim() : null;
    }

    const updated = await db.updateBoss(id, updates);
    if (updates.name_th !== undefined) await shareThaiName(req, updated);
    return respondInertiaOrRedirect(req, res, '/');
});

// PUT /bosses/:id/color -> Update boss font color specifically
app.put('/bosses/:id/color', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const boss = db.getBoss(id);
    if (!boss) return res.status(404).json({ success: false, message: 'Boss not found' });
    const color = req.body.color !== undefined ? (req.body.color ? String(req.body.color).trim() : null) : null;
    const updated = await db.updateBoss(id, { color });
    if (req.headers['x-inertia']) return respondInertiaOrRedirect(req, res, '/');
    return res.json({ success: true, boss: updated });
});

// Shared sounds (owner's rule 2026-11-30): Admin picks one sound that every screen plays for
// special (rift) bosses, announcements and the double-click alert. Normal and invasion bosses keep
// each device's own Audio settings. null = the usual sound / the device's choice. Volume and mute
// stay per device. Written only when Admin saves a different sound.
const BOSS_ALERT_SOUNDS = ['alert', 'bell', 'flute', 'warHorn', 'levelUp', 'ratedRSuperstar',
    'jokowi', 'virus', 'walls', 'shaq', 'hey', 'kaget', 'kontlo', 'kukuku', 'lawan', 'ultraman', 'kuntilanak'];
const SHARED_SOUNDS = [...BOSS_ALERT_SOUNDS, 'pop2', 'justSpawned', 'call', 'notification'];
const SHARED_SOUND_SLOTS = ['announcement', 'urgent', 'double_click'];

// PUT /settings/shared-sounds -> { announcement?, urgent?, double_click? } (key | null each)
app.put('/settings/shared-sounds', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    const current = serverSettingOf(server, 'sharedSounds') || {};
    const next = {};
    for (const slot of SHARED_SOUND_SLOTS) {
        const raw = req.body[slot] !== undefined ? req.body[slot] : current[slot];
        const sound = raw === null || raw === undefined || raw === '' ? null : String(raw);
        if (sound !== null && !SHARED_SOUNDS.includes(sound)) {
            return res.status(400).json({ success: false, message: `Unknown sound for ${slot}` });
        }
        next[slot] = sound;
    }
    const same = SHARED_SOUND_SLOTS.every(slot => (current[slot] || null) === next[slot]);
    if (!same) await setServerSetting(server, 'sharedSounds', next); // one settings key
    return res.json({ success: true, sharedSounds: next });
});

// PUT /settings/rift-hook -> { enabled?: boolean, server?: server id } (Admin). Turns the PURPLE
// notification hook (POST /api/rift/opened) on or off and picks the one server it marks (main by
// default). Off by default; an unchanged value writes nothing.
app.put('/settings/rift-hook', requireMainAdmin, async (req, res) => {
    const { enabled, server } = req.body || {};
    if (enabled === undefined && server === undefined) return res.status(400).json({ success: false, message: 'enabled or server is required' });
    if (enabled !== undefined && typeof enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be true or false' });
    const settings = db.getSettings();
    if (server !== undefined && (typeof server !== 'string' || !server || !Servers.get(settings, server))) return res.status(400).json({ success: false, message: 'Server not found' });
    const updates = {};
    if (enabled !== undefined && (settings.riftHookEnabled === true) !== enabled) updates.riftHookEnabled = enabled;
    if (server !== undefined && (settings.riftHookServer || 'main') !== server) updates.riftHookServer = server;
    if (Object.keys(updates).length) await db.updateSettings(updates); // only the changed keys
    const saved = db.getSettings();
    return res.json({ success: true, riftHookEnabled: saved.riftHookEnabled === true, riftHookServer: riftHookServerId(saved) });
});

// POST /settings/rift-hook/secret -> { secret } (main Admin). For setting up the Maluk Signal app on
// another device (owner 2026-12-15). POST, so the same-origin check applies and nothing prefetches
// it. Never put the secret in page props, /poll or a log.
app.post('/settings/rift-hook/secret', requireMainAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = String(process.env.RIFT_HOOK_SECRET || '');
    if (!secret) return res.status(503).json({ success: false, message: 'Rift hook is not configured' });
    return res.json({ success: true, secret });
});

// PUT /bosses/:id/sound -> { alert_sound: key | null }; special (rift) bosses only.
app.put('/bosses/:id/sound', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const boss = db.getBoss(id);
    if (!boss) return res.status(404).json({ success: false, message: 'Boss not found' });
    if (boss.kind !== 'rift') {
        return res.status(400).json({ success: false, message: 'Normal and invasion bosses use each device\'s own sound' });
    }
    const raw = req.body.alert_sound;
    const sound = raw === null || raw === undefined || raw === '' ? null : String(raw);
    if (sound !== null && !BOSS_ALERT_SOUNDS.includes(sound)) {
        return res.status(400).json({ success: false, message: 'Unknown alert sound' });
    }
    if ((boss.alert_sound || null) === sound) return res.json({ success: true, boss }); // nothing changed: no write
    const updated = await db.updateBoss(id, { alert_sound: sound });
    return res.json({ success: true, boss: updated });
});

// DELETE /bosses/:id -> Delete boss
app.delete('/bosses/:id', requireAdmin, async (req, res) => {
    await db.deleteBoss(Number(req.params.id));
    return respondInertiaOrRedirect(req, res, '/');
});

// Invasion label, colour and show/hide belong to the server being viewed (owner 2026-12-14):
// the main server keeps the top-level settings keys; another server writes only its own entry.
async function updateServerInvasion(req, fields) {
    const settings = db.getSettings();
    const update = Servers.invasionSettingsUpdate(settings, currentServer(req).id, fields);
    if (update) await db.updateSettings(update, { liveEvent: dataChanged(currentServer(req)) });
}

// ---------- Game servers: Admin adds, edits and deletes (owner 2026-12-14) ----------
// Stored in settings.servers (one settings key, written only when Admin saves). The main
// server's name is settings.serverName and its colour settings.mainServerColor.
function readServerFields(body, current) {
    const b = body || {};
    const out = {};
    if (b.name !== undefined) {
        const name = Servers.cleanName(b.name, '');
        if (!name) return { error: 'Enter a server name' };
        out.name = name;
    }
    if (b.color !== undefined) {
        if (!Servers.COLOR_RE.test(String(b.color || ''))) return { error: 'Pick a colour' };
        out.color = String(b.color).toLowerCase();
    }
    if (b.invasionLabel !== undefined) out.invasionLabel = Servers.cleanName(b.invasionLabel, (current && current.invasionLabel) || 'L3').slice(0, 12);
    if (b.invasionColor !== undefined) {
        if (!Servers.COLOR_RE.test(String(b.invasionColor || ''))) return { error: 'Pick an invasion colour' };
        out.invasionColor = String(b.invasionColor).toLowerCase();
    }
    return { fields: out };
}

function serversReply(req, res, extra = {}) {
    return res.json({ success: true, servers: serverListForClient(db.getSettings(), req), ...extra });
}

// Is this password already someone's login? Every login password must be different, because
// the login page finds the role and the server from the password alone.
// `except` lists the logins being replaced by this same request: [{ server, role }].
function passwordInUse(pass, settings, except = []) {
    const replaced = (server, role) => [].concat(except).some(e => e.server === server && e.role === role);
    if (!replaced('main', 'admin') && verifyPassword(pass, settings.adminPassword, settings.adminPasswordHash)) return true;
    if (!replaced('main', 'member') && verifyPassword(pass, settings.memberPassword, settings.memberPasswordHash)) return true;
    for (const [id, entry] of Object.entries(Servers.rawServers(settings))) {
        for (const role of ['admin', 'member']) {
            if (replaced(id, role)) continue;
            const hash = entry[`${role}PasswordHash`];
            if (hash && verifyPassword(pass, null, hash)) return true;
        }
    }
    for (const t of settings.temporaryPasswords || []) {
        if (verifyPassword(pass, t.password, t.passwordHash)) return true;
    }
    return false;
}

// A server's own Member password (Admin only). Blank keeps the current one.
function readServerPasswords(body, settings, serverId) {
    const out = {};
    for (const role of ['member']) {
        const raw = body && body[`${role}Password`];
        if (raw === undefined || raw === null || String(raw).trim() === '') continue;
        const pass = String(raw).trim();
        if (pass.length < 8) return { error: 'Passwords need at least 8 characters' };
        if (passwordInUse(pass, settings, { server: serverId, role })) return { error: 'That password is already used for another login' };
        out[`${role}PasswordHash`] = hashPassword(pass);
    }
    return { fields: out };
}

app.post('/servers', requireMainAdmin, async (req, res) => {
    const settings = db.getSettings();
    const all = Servers.rawServers(settings);
    if (Object.keys(all).length >= Servers.MAX_SERVERS) return res.status(400).json({ success: false, message: 'Too many servers' });
    const parsed = readServerFields({ invasionLabel: 'L3', color: '#38bdf8', invasionColor: '#facc15', ...req.body });
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    if (!parsed.fields.name) return res.status(400).json({ success: false, message: 'Enter a server name' });
    const id = Servers.nextId(settings);
    const passwords = readServerPasswords(req.body, settings, id);
    if (passwords.error) return res.status(400).json({ success: false, message: passwords.error });
    const order = Object.keys(all).length + 1;
    // Starts as a copy of the main server: its Admin sounds too (owner: "กอปมาทั้งหมด").
    const copiedSettings = settings.sharedSounds ? { sharedSounds: settings.sharedSounds } : {};
    try {
        await db.updateSettings({ servers: { ...all, [id]: { ...parsed.fields, ...passwords.fields, ...copiedSettings, hideInvasionBosses: false, order, created_at: new Date().toISOString() } } });
    } catch (e) {
        return res.status(503).json({ success: false, message: 'Server is starting, try again' });
    }
    // The new server starts as a copy of everything on the main server, all Unset; after that
    // it is separate (owner 2026-12-14).
    const copied = await db.copyRosterToServer(id);
    return serversReply(req, res, { id, copied });
});

app.put('/servers/:id', requireMainAdmin, async (req, res) => {
    const settings = db.getSettings();
    const server = Servers.get(settings, req.params.id);
    if (!server) return res.status(404).json({ success: false, message: 'Server not found' });
    const parsed = readServerFields(req.body, server);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    const passwords = server.main ? { fields: {} } : readServerPasswords(req.body, settings, server.id);
    if (passwords.error) return res.status(400).json({ success: false, message: passwords.error });
    const f = { ...parsed.fields, ...passwords.fields };
    let update;
    if (server.main) {
        update = {};
        if (f.name !== undefined) update.serverName = f.name;
        if (f.color !== undefined) update.mainServerColor = f.color;
        if (f.invasionLabel !== undefined) update.invasionLabel = f.invasionLabel;
        if (f.invasionColor !== undefined) update.invasionColor = f.invasionColor;
    } else {
        const all = Servers.rawServers(settings);
        update = { servers: { ...all, [server.id]: { ...all[server.id], ...f } } };
    }
    if (Object.keys(update).length) {
        try { await db.updateSettings(update); } catch (e) {
            return res.status(503).json({ success: false, message: 'Server is starting, try again' });
        }
    }
    return serversReply(req, res, { id: server.id });
});

// POST /servers/:id/copy-events -> { added }: the main server's events this server does not have.
app.post('/servers/:id/copy-events', requireMainAdmin, async (req, res) => {
    const server = Servers.get(db.getSettings(), req.params.id);
    if (!server) return res.status(404).json({ success: false, message: 'Server not found' });
    if (server.main) return res.status(400).json({ success: false, message: 'The main server is the source' });
    const added = await db.copyMissingEvents(server.id);
    return serversReply(req, res, { id: server.id, added });
});

// Deleting a server also deletes its bosses and events (the browser confirms first).
app.delete('/servers/:id', requireMainAdmin, async (req, res) => {
    const settings = db.getSettings();
    const server = Servers.get(settings, req.params.id);
    if (!server) return res.status(404).json({ success: false, message: 'Server not found' });
    if (server.main) return res.status(400).json({ success: false, message: 'The main server cannot be deleted' });
    const all = { ...Servers.rawServers(settings) };
    delete all[server.id];
    // Its guest passes go with it (its own passwords are in the deleted entry).
    const guests = (settings.temporaryPasswords || []).filter(t => t.server_id !== server.id);
    const update = { servers: all };
    // PURPLE detection on a deleted server stops; it never moves to another server by itself.
    if (settings.riftHookServer === server.id) Object.assign(update, { riftHookEnabled: false, riftHookServer: 'main' });
    if (guests.length !== (settings.temporaryPasswords || []).length) update.temporaryPasswords = guests;
    try {
        await db.updateSettings(update);
    } catch (e) {
        return res.status(503).json({ success: false, message: 'Server is starting, try again' });
    }
    const removed = await db.deleteServerData(server.id);
    return serversReply(req, res, { removed });
});

// PUT /settings/invasion-visibility
app.put('/settings/invasion-visibility', requireAdmin, async (req, res) => {
    const hide = req.body.hide_invasion_bosses !== undefined
        ? req.body.hide_invasion_bosses
        : req.body.hideInvasionBosses;
    await updateServerInvasion(req, { hideInvasionBosses: Boolean(hide) });
    return respondInertiaOrRedirect(req, res, '/');
});

// PUT /settings/invasion-label
app.put('/settings/invasion-label', requireAdmin, async (req, res) => {
    const label = req.body.invasion_label !== undefined ? req.body.invasion_label : req.body.invasionLabel;
    await updateServerInvasion(req, { invasionLabel: String(label || 'L3').trim().slice(0, 12) || 'L3' });
    return respondInertiaOrRedirect(req, res, '/');
});

// PUT /settings/invasion-color
app.put('/settings/invasion-color', requireAdmin, async (req, res) => {
    const color = req.body.invasion_color !== undefined ? req.body.invasion_color : req.body.invasionColor;
    const finalColor = color ? String(color).trim() : '#facc15';
    await updateServerInvasion(req, { invasionColor: finalColor });
    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ success: true, invasionColor: finalColor });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /bosses/reset-invasion-kill-times
app.post('/bosses/reset-invasion-kill-times', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    await db.batchUpdateBosses(b => {
        if (b.is_invasion && Servers.inServer(b, server.id)) {
            return {
                last_kill_time: null,
                next_spawn: null,
                pinned_alive: false,
                auto_advanced: false,
                post_maintenance: false,
                pre_spawned: false,
                pre_spawn_expires_at: null,
                alerted_by: null
            };
        }
        return null;
    }, { liveEvent: dataChanged(server) });
    return respondInertiaOrRedirect(req, res, '/');
});

const { normalizeResetConfigs, getResetConfig } = require('./reset-time-configs');
const { parseMaintenanceEndTime } = require('./maintenance-time');

// POST /bosses/apply-reset-boss-time
app.post('/bosses/apply-reset-boss-time', requireAdmin, async (req, res) => {
    const { maintenance_end_time, configs } = req.body;
    if (maintenance_end_time) {
        const parsedTime = parseMaintenanceEndTime(maintenance_end_time);
        if (!parsedTime) return res.status(400).json({ error: 'Invalid maintenance end time' });
        const { date: baseDate, timeLabel: savedTimeStr } = parsedTime;

        // Every server is separate (owner 2026-12-14, "แยกทั้งหมดตามพาส"): only this server's bosses.
        const savedConfigs = db.getResetConfigs();
        const configsMap = configs == null ? savedConfigs : normalizeResetConfigs(configs);
        const server = currentServer(req);

        await db.batchUpdateBosses(boss => {
            if (RiftSchedule.isRift(boss)) return null; // rifts keep their own schedule
            if (!Servers.inServer(boss, server.id)) return null;
            const conf = getResetConfig(configsMap, boss) || getResetConfig(savedConfigs, boss);
            if (conf) {
                const offsetMinutes = (Number(conf.hours) || 0) * 60 + (Number(conf.minutes) || 0);
                const nextSpawn = new Date(baseDate.getTime() + offsetMinutes * 60000);
                const lastKill = new Date(nextSpawn.getTime() - (boss.interval || 60) * 60000);

                return {
                    next_spawn: nextSpawn.toISOString(),
                    last_kill_time: lastKill.toISOString(),
                    post_maintenance: true,
                    pinned_alive: false,
                    auto_advanced: false,
                    pre_spawned: false,
                    pre_spawn_expires_at: null,
                    alerted_by: null
                };
            }
            return null;
        }, { liveEvent: dataChanged(server) });
        await setServerSetting(currentServer(req), 'savedMaintenanceEndTime', savedTimeStr);
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /bosses/save-reset-boss-config
app.post('/bosses/save-reset-boss-config', requireAdmin, async (req, res) => {
    const { configs, resetTimeConfigs, maintenance_end_time } = req.body;
    const configsMap = normalizeResetConfigs(configs != null ? configs : resetTimeConfigs);

    if (Object.keys(configsMap).length > 0) {
        await db.saveResetConfigs(configsMap);
    }
    if (maintenance_end_time) {
        let savedTime = maintenance_end_time;
        if (typeof savedTime === 'string' && savedTime.includes('T')) {
            savedTime = savedTime.split('T')[1].substring(0, 5);
        }
        await setServerSetting(currentServer(req), 'savedMaintenanceEndTime', savedTime);
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /bosses/post-maintenance-mode
app.post('/bosses/post-maintenance-mode', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    await db.batchUpdateBosses(b => {
        if (b.next_spawn && !RiftSchedule.isRift(b) && Servers.inServer(b, server.id)) {
            return { post_maintenance: true };
        }
        return null;
    }, { liveEvent: dataChanged(server) });
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /bosses/cancel-maintenance-mode
app.post('/bosses/cancel-maintenance-mode', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    await db.batchUpdateBosses(b => {
        if (b.post_maintenance && Servers.inServer(b, server.id)) {
            return { post_maintenance: false };
        }
        return null;
    }, { liveEvent: dataChanged(server) });
    await setServerSetting(currentServer(req), 'savedMaintenanceEndTime', null);
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /bosses/reset-maintenance-kill-times
app.post('/bosses/reset-maintenance-kill-times', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    await db.batchUpdateBosses(b => {
        if (b.post_maintenance && Servers.inServer(b, server.id)) {
            return {
                last_kill_time: null,
                next_spawn: null,
                post_maintenance: false,
                pinned_alive: false,
                auto_advanced: false,
                pre_spawned: false,
                pre_spawn_expires_at: null,
                alerted_by: null
            };
        }
        return null;
    }, { liveEvent: dataChanged(server) });
    await setServerSetting(currentServer(req), 'savedMaintenanceEndTime', null);
    return respondInertiaOrRedirect(req, res, '/');
});

// ==========================================================
// EVENT ACTIONS
// ==========================================================

// PUT /events/:id/color
app.put('/events/:id/color', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const event = db.getEvent(id);
    if (!event) return respondInertiaOrRedirect(req, res, '/');

    const color = req.body.color ? String(req.body.color).trim() : null;
    await db.updateEvent(id, { color });

    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ success: true, color });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// PUT /events/:id
app.put('/events/:id', requireAdmin, async (req, res) => {
    const id = Number(req.params.id);
    const body = req.body || {};
    const event = db.getEvent(id);
    if (event) {
        if (body.mark_done || body.mark_skipped) {
            await db.updateEvent(id, { done_on: db.eventDate(event), pinned_alive: false });
        } else if (body.pin_alive) {
            await db.updateEvent(id, { pinned_alive: !event.pinned_alive });
        } else if (body.undo_exception) {
            await db.updateEvent(id, { done_on: null, pinned_alive: false });
        } else if (body.edit_occurrence) {
            const updates = {
                event_time: body.occurrence_time || event.event_time,
                name: body.occurrence_name || event.name
            };
            if (body.color !== undefined) updates.color = body.color ? String(body.color).trim() : null;
            await db.updateEvent(id, updates);
        } else if (body.name) {
            const updates = {
                name: body.name,
                location: body.location || '',
                event_time: body.event_time,
                occurs_on: body.occurs_on,
                auto_done_minutes: body.auto_done_minutes === undefined ? undefined : Number(body.auto_done_minutes)
            };
            if (body.color !== undefined) updates.color = body.color ? String(body.color).trim() : null;
            await db.updateEvent(id, updates);
        } else if (body.color !== undefined) {
            await db.updateEvent(id, { color: body.color ? String(body.color).trim() : null });
        }
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// POST /events
app.post('/events', requireAdmin, async (req, res) => {
    await db.createEvent({
        name: req.body.name,
        location: req.body.location || '',
        color: req.body.color ? String(req.body.color).trim() : null,
        event_time: req.body.event_time || '21:00',
        occurs_on: req.body.occurs_on || ['saturday', 'sunday'],
        auto_done_minutes: req.body.auto_done_minutes,
        server_id: currentServer(req).id
    });
    return respondInertiaOrRedirect(req, res, '/');
});

// DELETE /events/:id
app.delete('/events/:id', requireAdmin, async (req, res) => {
    await db.deleteEvent(Number(req.params.id));
    return respondInertiaOrRedirect(req, res, '/');
});

// ==========================================================
// ANNOUNCEMENTS
// ==========================================================
app.post('/announcement', requireAdmin, async (req, res) => {
    const { message, urgent, announcement } = req.body;
    const role = getSessionRole(req);
    const sent_by = role === 'admin' ? 'admin' : 'kain7';
    let announcementObj = null;
    if (message !== undefined) {
        const cleanMsg = (typeof message === 'object' && message !== null ? (message.message || '') : String(message || '')).trim();
        if (cleanMsg && cleanMsg !== '[object Object]') {
            announcementObj = {
                message: cleanMsg,
                sent_by,
                urgent: Boolean(urgent),
                resent_at: new Date().toISOString()
            };
        }
    } else if (announcement) {
        const cleanMsg = (typeof announcement === 'object' && announcement !== null ? (announcement.message || '') : String(announcement || '')).trim();
        if (cleanMsg && cleanMsg !== '[object Object]') {
            announcementObj = {
                message: cleanMsg,
                sent_by: (typeof announcement === 'object' && announcement?.sent_by) || sent_by,
                urgent: Boolean(typeof announcement === 'object' ? announcement?.urgent : false),
                resent_at: (typeof announcement === 'object' && announcement?.resent_at) || new Date().toISOString()
            };
        }
    }
    const server = currentServer(req);
    if (announcementObj) await saveAnnouncement(server, announcementObj);
    else await setServerSetting(server, 'announcement', null);
    if (announcementObj) await push.sendAnnouncement(announcementObj, { server }).catch(() => {});
    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ ok: true, announcement: announcementObj });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

app.post('/announcement/clear', requireAdmin, async (req, res) => {
    await setServerSetting(currentServer(req), 'announcement', null);
    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ ok: true });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

app.post('/announcement/resend', requireAdmin, async (req, res) => {
    const server = currentServer(req);
    const current = serverSettingOf(server, 'announcement');
    if (current) {
        const resent = { ...current, resent_at: new Date().toISOString() };
        await saveAnnouncement(server, resent);
        await push.sendAnnouncement(resent, { server }).catch(() => {});
    }
    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ ok: true });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// The order is kept in the cloud: every instance must answer /poll with the same one. A screen
// reloads once, when the order is newer than its page (public/js/realtime-alerts.js).
app.post('/force-reload', requireMainAdmin, async (req, res) => {
    const forceReloadAt = new Date().toISOString();
    await db.updateSettings({ forceReloadAt }, { liveEvent: dataChanged() });
    if (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers['x-inertia']) {
        return res.json({ ok: true, forceReloadAt });
    }
    return respondInertiaOrRedirect(req, res, '/');
});

// Client heartbeat analytics
app.post('/analytics/heartbeat', (req, res) => {
    res.json({ status: 'ok' });
});

// Public API
app.get('/api/v1/time-bosses', (req, res) => {
    const bosses = db.getBosses();
    const now = Date.now();
    const formatted = bosses.map(b => {
        let remainingSeconds = null;
        let isAlive = b.pinned_alive;
        if (b.next_spawn) {
            const spawnMs = new Date(b.next_spawn).getTime();
            remainingSeconds = Math.round((spawnMs - now) / 1000);
            if (remainingSeconds <= 0 && remainingSeconds > -300) {
                isAlive = true;
            }
        }
        return {
            id: b.id,
            name: b.name,
            location: b.location,
            interval_minutes: b.interval,
            chance_of_appearing: b.chance_of_appearing,
            is_invasion: b.is_invasion,
            last_kill_time: b.last_kill_time,
            next_spawn: b.next_spawn,
            remaining_seconds: remainingSeconds,
            is_alive: isAlive,
            pinned_alive: b.pinned_alive,
            pre_spawned: b.pre_spawned,
            auto_advanced: b.auto_advanced,
            post_maintenance: b.post_maintenance
        };
    });
    res.json({
        server_name: db.getSettings().serverName || '#Kain7',
        timestamp: new Date().toISOString(),
        total_bosses: formatted.length,
        bosses: formatted
    });
});

// Gemini Status health check
app.get('/api/gemini-status', (req, res) => {
    res.json({ ok: true, status: 'online', version: APP_VERSION, time: new Date().toISOString() });
});

// Firebase Status health check
app.get('/api/firebase-status', (req, res) => {
    res.json({ ...db.getFirebaseStatus(), version: APP_VERSION });
});

// Backup Download Endpoint (JSON file download)
app.get('/api/v1/backup', requireMainAdmin, (req, res) => {
    const store = db.getStore();
    const dateStr = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Disposition', `attachment; filename="boss-tracker-backup-${APP_VERSION}-${dateStr}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(store, null, 2));
});

// Settings page redirects (for standard Inertia links)
app.get(['/admin', '/admin/passwords', '/admin/password', '/passwords'], (req, res) => {
    if (getSessionRole(req) !== 'admin') {
        return res.redirect('/');
    }
    return res.redirect('/?openPwdModal=1');
});
app.all(['/settings/appearance', '/settings/password', '/settings/profile'], (req, res) => {
    return respondInertiaOrRedirect(req, res, '/');
});

// Every failed request ends here, so it always gets an answer.
const SAVE_ERRORS = {
    CLOUD_WRITE_UNKNOWN: 'ฐานข้อมูลตอบช้า ยังไม่รู้ว่าบันทึกแล้วหรือยัง ดูค่าบนหน้าจอก่อนกดซ้ำ / The database is slow: this may or may not be saved. Check the screen before you try again.',
    CLOUD_WRITE_FAILED: 'ยังไม่ได้บันทึก: ติดต่อฐานข้อมูลไม่ได้ กรุณาลองใหม่อีกครั้ง / Not saved: the database did not answer. Try again.',
    BACKUP_READ_ONLY: 'ยังไม่ได้บันทึก: ฐานข้อมูลหลักขัดข้อง ตอนนี้ดูได้อย่างเดียว / Not saved: the database is down, view only for now.',
    CLOUD_NOT_READY: 'ยังไม่ได้บันทึก: ระบบกำลังเริ่มต้น กรุณาลองใหม่ในไม่กี่วินาที / Not saved: the server is starting. Try again in a few seconds.'
};
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const notSaved = SAVE_ERRORS[err.code];
    const status = notSaved ? 503 : (err.status >= 400 && err.status < 500 ? err.status : 500);
    if (status >= 500) console.error(`[Error] ${req.method} ${req.path}:`, err.code || err.message);
    const message = notSaved || (status < 500 ? 'คำขอไม่ถูกต้อง / Bad request' : 'ระบบขัดข้อง กรุณาลองใหม่ / Something went wrong. Try again.');
    res.status(status).set('Cache-Control', 'no-store');
    const wantsPage = req.headers['x-inertia'] || String(req.headers.accept || '').includes('text/html');
    if (!wantsPage) return res.json({ success: false, notSaved: Boolean(notSaved), message, error: message });
    sendMessagePage(res, message);
});

// Start Server with auto port retry
function startServer(port = 3000) {
    const srv = http.createServer(app);
    srv.listen(port, () => {
        console.log(`================================================`);
        console.log(`⚔️  Lineage 2 Exact Clone Server (${APP_VERSION}) running on port ${port}`);
        console.log(`🌐 Local URL: http://localhost:${port}`);
        console.log('🛡️  Admin and member login enabled');
        console.log(`☁️  Central DB:  Firebase Realtime Database (Single Source of Truth)`);
        console.log(`================================================`);
        
        // Initialize Firebase Realtime Database
        db.initFirebase();
    });

    srv.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.warn(`Port ${port} in use, trying port ${port + 1}...`);
            startServer(port + 1);
        } else {
            console.error('Server error:', err);
        }
    });
}

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

const targetPort = process.env.PORT ? Number(process.env.PORT) : 3000;
if (!process.env.VERCEL && require.main === module) {
    startServer(targetPort);
} else if (process.env.VERCEL) {
    // In Vercel serverless environment, initialize Firebase DB directly
    db.initFirebase();
}

module.exports = app;
module.exports.createSession = createSession;
module.exports.readSession = readSession;
module.exports.getPasswordFingerprint = getPasswordFingerprint;
