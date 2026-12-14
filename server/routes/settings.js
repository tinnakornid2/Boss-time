const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const db = require('../db');
const broadcaster = require('../broadcaster');

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const digest = crypto.scryptSync(password, salt, 64).toString('hex');
    return `scrypt$${salt}$${digest}`;
}
function verifyScrypt(password, stored) {
    const [kind, salt, hex] = String(stored || '').split('$');
    if (kind !== 'scrypt' || !salt || !hex) return false;
    const expected = Buffer.from(hex, 'hex');
    const actual = crypto.scryptSync(password, salt, expected.length);
    return expected.length > 0 && crypto.timingSafeEqual(expected, actual);
}
function requireAdmin(req, res, next) {
    if (req.user && req.user.role === 'admin') return next();
    return res.status(403).json({ success: false, message: 'Admin access required' });
}

// Guest passes belong to the server the Admin is viewing (game servers); main = no server_id.
function ownServer(req) {
    const fn = req.app?.get('currentServerId');
    const id = typeof fn === 'function' ? fn(req) : 'main';
    return id && id !== 'main' ? id : null;
}

// GET /api/settings/passwords (Admin only)
router.get('/passwords', requireAdmin, (req, res) => {
    res.json({
        success: true,
        adminPasswordConfigured: true,
        memberPasswordConfigured: true
    });
});

// POST /api/settings/passwords (Admin only)
router.post('/passwords', requireAdmin, async (req, res) => {
    const { adminPassword, memberPassword } = req.body;
    const updates = {};
    // Game servers (owner 2026-12-15): on another server's page the Member box is that server's
    // Member password. The Admin password is one for every server.
    const viewedServer = ownServer(req);
    if (viewedServer && typeof memberPassword === 'string' && memberPassword.trim()) {
        if (adminPassword) return res.status(400).json({ success: false, message: 'บันทึกรหัส Admin และรหัส Member ของเซิร์ฟทีละรหัส' });
        return saveServerMemberPassword(req, res, viewedServer, memberPassword.trim());
    }
    // A blank field keeps that password; a given one must be at least 8 characters.
    for (const pass of [adminPassword, memberPassword]) {
        if (typeof pass === 'string' && pass.trim() && pass.trim().length < 8) {
            return res.status(400).json({ success: false, message: 'รหัสผ่านต้องมีความยาวอย่างน้อย 8 ตัวอักษร' });
        }
    }

    if (adminPassword && typeof adminPassword === 'string' && adminPassword.trim().length >= 8) {
        const clean = adminPassword.trim();
        updates.adminPassword = null;
        updates.adminPasswordHash = hashPassword(clean);
    }

    if (memberPassword && typeof memberPassword === 'string' && memberPassword.trim().length >= 8) {
        const clean = memberPassword.trim();
        updates.memberPassword = null;
        updates.memberPasswordHash = hashPassword(clean);
    }

    if (Object.keys(updates).length === 0) {
        return res.status(400).json({ success: false, message: 'รหัสผ่านต้องมีความยาวอย่างน้อย 8 ตัวอักษร' });
    }

    // Game servers: the login finds the server from the password, so a main password must not
    // be the same as any server's Member password.
    const settingsNow = db.getSettings() || {};
    const serverEntries = Object.values(settingsNow.servers && typeof settingsNow.servers === 'object' ? settingsNow.servers : {});
    for (const pass of [adminPassword, memberPassword]) {
        if (typeof pass !== 'string' || pass.trim().length < 8) continue;
        if (serverEntries.some(entry => entry && entry.memberPasswordHash && verifyScrypt(pass.trim(), entry.memberPasswordHash))) {
            return res.status(400).json({ success: false, message: 'รหัสผ่านนี้ถูกใช้กับเซิร์ฟอื่นแล้ว' });
        }
    }

    await db.updateSettings(updates);

    const createSessionFn = req.app?.get('createSession');
    if (typeof createSessionFn === 'function') {
        const newAdminSession = createSessionFn('admin');
        const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
        res.setHeader('Set-Cookie', [
            `boss_session=${newAdminSession}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}${secure}`,
            `remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d=${newAdminSession}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}${secure}`
        ]);
    }

    res.json({
        success: true,
        message: 'บันทึกรหัสผ่านใหม่เรียบร้อยแล้ว'
    });
});

async function saveServerMemberPassword(req, res, serverId, pass) {
    if (pass.length < 8) return res.status(400).json({ success: false, message: 'รหัสผ่านต้องมีความยาวอย่างน้อย 8 ตัวอักษร' });
    const settings = db.getSettings() || {};
    const all = { ...(settings.servers && typeof settings.servers === 'object' ? settings.servers : {}) };
    if (!all[serverId]) return res.status(404).json({ success: false, message: 'Server not found' });
    const inUse = req.app?.get('passwordInUse');
    if (typeof inUse === 'function' && inUse(pass, settings, { server: serverId, role: 'member' })) {
        return res.status(400).json({ success: false, message: 'รหัสผ่านนี้ถูกใช้กับการเข้าสู่ระบบอื่นแล้ว' });
    }
    all[serverId] = { ...all[serverId], memberPasswordHash: hashPassword(pass) };
    await db.updateSettings({ servers: all });
    return res.json({ success: true, server: serverId, message: 'บันทึกรหัส Member ของเซิร์ฟนี้แล้ว' });
}

// GUEST PASSWORDS (Admin only): the list and new passes are for the server being viewed.
const guestsOf = (req) => db.getTemporaryPasswords().filter(t => (t.server_id || null) === ownServer(req));

router.get('/guest-passwords', requireAdmin, (req, res) => {
    res.json({
        success: true,
        passwords: guestsOf(req)
    });
});

router.post('/guest-passwords', requireAdmin, async (req, res) => {
    const { label, password, durationHours, expiresAt } = req.body;
    try {
        const created = await db.createTemporaryPassword({ label, password, durationHours, expiresAt, serverId: ownServer(req) });
        res.json({
            success: true,
            message: 'สร้างรหัสผ่านชั่วคราวเรียบร้อยแล้ว',
            password: created
        });
    } catch (err) {
        res.status(400).json({ success: false, message: err.message });
    }
});

router.delete('/guest-passwords/:id', requireAdmin, async (req, res) => {
    const own = guestsOf(req).some(t => t.id === req.params.id);
    const success = own && await db.deleteTemporaryPassword(req.params.id);
    if (!success) {
        return res.status(404).json({ success: false, message: 'ไม่พบรหัสผ่านที่ต้องการลบ' });
    }
    res.json({ success: true, message: 'ลบรหัสผ่านชั่วคราวเรียบร้อยแล้ว' });
});

// GOOGLE SHEETS PARALLEL DB (Admin + PIN required)
// The PIN is stored only as a scrypt hash. Set GOOGLE_SHEETS_PIN_HASH (format: scrypt$<salt>$<hex>)
// in the Vercel environment to rotate it; the legacy hash keeps the existing PIN working until then.
const LEGACY_GOOGLE_SHEETS_PIN_HASH = 'scrypt$56c5416a93b02f6601bcdea92bc9768e$73e1bee1592b61eb8d65d9477c296007a4d9b911fde577cca8dc9fe86539d6ea3db9a0b0745c1e4414c63454cf796a71f19ab689cda5ba416255573cad58e87d';
const GOOGLE_SHEETS_PIN_HASH = String(process.env.GOOGLE_SHEETS_PIN_HASH || '').trim() || LEGACY_GOOGLE_SHEETS_PIN_HASH;

function verifySheetsPin(pin) {
    if (pin === undefined || pin === null) return false;
    const parts = GOOGLE_SHEETS_PIN_HASH.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(String(pin).trim(), parts[1], expected.length);
    return expected.length > 0 && crypto.timingSafeEqual(expected, actual);
}

router.post('/google-sheets/verify-pin', requireAdmin, (req, res) => {
    const { pin } = req.body || {};
    if (verifySheetsPin(pin)) {
        return res.json({
            success: true,
            authorized: true,
            message: 'ยืนยันรหัสผ่านสำเร็จ'
        });
    }
    return res.status(401).json({
        success: false,
        authorized: false,
        message: 'รหัสผ่านไม่ถูกต้อง กรุณาลองใหม่อีกครั้ง'
    });
});

router.get('/google-sheets', requireAdmin, (req, res) => {
    const st = db.getGoogleSheetsStatus();
    res.json({
        success: true,
        ...st
    });
});

router.post('/google-sheets', requireAdmin, async (req, res) => {
    const { webAppUrl, secretToken, enabled, autoFailover, pin } = req.body || {};
    if (!verifySheetsPin(pin)) {
        return res.status(401).json({ success: false, message: 'รหัสผ่านไม่ถูกต้อง กรุณายืนยันรหัสผ่านเพื่อแก้ไขการตั้งค่า' });
    }

    // A blank token field keeps the saved token (the form never shows it). A new token must be
    // long enough to be a real secret; it has to match SHEETS_SECRET_TOKEN in Apps Script.
    const newToken = secretToken === undefined || secretToken === null ? '' : String(secretToken).trim();
    if (newToken && newToken.length < 16) {
        return res.status(400).json({ success: false, message: 'รหัสลับต้องยาวอย่างน้อย 16 ตัวอักษร (กด 🎲 สร้างรหัสใหม่ได้)' });
    }
    const current = db.getSettings().googleSheets || {};
    const updates = {
        webAppUrl: webAppUrl !== undefined ? String(webAppUrl).trim() : current.webAppUrl,
        secretToken: newToken || current.secretToken || '',
        enabled: enabled !== undefined ? Boolean(enabled) : current.enabled,
        autoFailover: autoFailover !== undefined ? Boolean(autoFailover) : current.autoFailover
    };

    await db.updateSettings({ googleSheets: updates });
    res.json({
        success: true,
        message: 'บันทึกการตั้งค่า Google Sheets เรียบร้อยแล้ว',
        status: db.getGoogleSheetsStatus()
    });
});

router.post('/google-sheets/test', requireAdmin, async (req, res) => {
    const { webAppUrl, secretToken, pin } = req.body || {};
    if (!verifySheetsPin(pin)) {
        return res.status(401).json({ success: false, message: 'รหัสผ่านไม่ถูกต้อง' });
    }

    const result = await db.testGoogleSheets(webAppUrl, secretToken);
    res.json(result);
});

router.post('/google-sheets/sync', requireAdmin, async (req, res) => {
    const { pin } = req.body || {};
    if (!verifySheetsPin(pin)) {
        return res.status(401).json({ success: false, message: 'รหัสผ่านไม่ถูกต้อง' });
    }

    const result = await db.syncGoogleSheetsFull();
    res.json(result);
});

router.get('/', (req, res) => {
    const s = db.getSettings();
    // Do not return password hash or sensitive config
    const {
        adminPasswordHash,
        memberPasswordHash,
        adminPassword,
        memberPassword,
        temporaryPasswords,
        googleSheets,
        discordWebhook,
        ...publicSettings
    } = s;
    res.json(publicSettings);
});

router.put('/', requireAdmin, async (req, res) => {
    const {
        serverName,
        invasionLabel,
        invasionEmoji,
        invasionColor,
        invasionPosition,
        hideInvasionBosses,
        alertBeforeMinutes,
        discordWebhook
    } = req.body;

    const updates = {};
    if (serverName !== undefined) updates.serverName = serverName;
    if (invasionLabel !== undefined) updates.invasionLabel = invasionLabel;
    if (invasionEmoji !== undefined) updates.invasionEmoji = invasionEmoji;
    if (invasionColor !== undefined) updates.invasionColor = invasionColor;
    if (invasionPosition !== undefined) updates.invasionPosition = invasionPosition;
    if (hideInvasionBosses !== undefined) updates.hideInvasionBosses = Boolean(hideInvasionBosses);
    if (alertBeforeMinutes !== undefined) updates.alertBeforeMinutes = Number(alertBeforeMinutes) || 5;
    if (discordWebhook !== undefined) updates.discordWebhook = discordWebhook;

    const updated = await db.updateSettings(updates);
    const {
        adminPasswordHash,
        memberPasswordHash,
        adminPassword: storedAdminPassword,
        memberPassword: storedMemberPassword,
        discordWebhook: storedDiscordWebhook,
        ...cleanSettings
    } = updated;
    broadcaster.broadcast('settings:updated', cleanSettings);
    res.json({ success: true, settings: cleanSettings });
});

router.post('/announcement', requireAdmin, async (req, res) => {
    const { announcement } = req.body;
    await db.updateSettings({ announcement: announcement || null });
    broadcaster.broadcast('announcement:updated', { announcement: announcement || null });
    res.json({ success: true, announcement });
});

router.post('/announcement/clear', requireAdmin, async (req, res) => {
    await db.updateSettings({ announcement: null });
    broadcaster.broadcast('announcement:updated', { announcement: null });
    res.json({ success: true });
});

router.get('/history', (req, res) => {
    res.json(db.getKillHistory(100));
});

module.exports = router;
