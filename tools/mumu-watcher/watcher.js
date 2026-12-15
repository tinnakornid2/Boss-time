'use strict';
// Replaces MacroDroid (its free days expire). Reads PURPLE's notifications in MuMu Player through
// MuMu's own adb and tells the dashboard when Maluk's rift has appeared (POST /api/rift/opened).
// Reads only: it never taps, clears or changes anything inside MuMu. No Firebase and no calls to
// the site except one per real notification.
const { execFile } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const PACKAGE = 'com.ncsoft.community';
const POLL_MS = 5000;
const MAX_AGE_MS = 8 * 60 * 1000;        // the site accepts at most 10 minutes of delay
const BACKLOG_MS = 3 * 60 * 1000;        // after a start or a pause PURPLE delivers old notifications late
const PAUSE_MS = 60 * 1000;

// `dumpsys notification --noredact` -> the notifications on screen now.
function parseNotifications(dump) {
    const list = [];
    for (const block of String(dump || '').split(/^\s*NotificationRecord\(/m).slice(1)) {
        const pick = (re) => { const m = block.match(re); return m ? m[1] : ''; };
        const pkg = pick(/\bpkg=(\S+)/);
        const key = pick(/^\s*key=(.+?)\s*$/m);
        const created = Number(pick(/^\s*mCreationTimeMs=(\d+)/m));
        if (!pkg || !key || !created) continue;
        const text = (name) => pick(new RegExp(`^\\s*android\\.${name}=\\w+ \\(([\\s\\S]*?)\\)\\s*$`, 'm'));
        list.push({ pkg, key, created, title: text('title'), text: text('bigText') || text('text') });
    }
    return list;
}

function isMalukOpened(n, pkg = PACKAGE) {
    return n.pkg === pkg && (/มัลลุค/.test(n.text) && /ปรากฏ/.test(n.text) || /maluk/i.test(n.text));
}

// What to do with one Maluk notification: 'send', or why it must not be sent.
function decide(n, { now, bootAt, quietUntil }) {
    if (now - n.created > MAX_AGE_MS) return 'too_old';
    if (n.created - bootAt < BACKLOG_MS) return 'after_start';
    if (n.created < quietUntil) return 'after_pause';
    return 'send';
}

// A fresh notification sends only boss_id, so "PURPLE late by (sec)" on the site still applies.
// A late retry says how many minutes ago the notification came.
function requestBody(bossId, ageMs) {
    return ageMs <= PAUSE_MS ? { boss_id: bossId } : { boss_id: bossId, delay_min: Math.round(ageMs / 600) / 100 };
}

module.exports = { parseNotifications, isMalukOpened, decide, requestBody, BACKLOG_MS, MAX_AGE_MS };

if (require.main === module) main();

function main() {
    const dir = __dirname;
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const secret = process.env.RIFT_HOOK_SECRET || '';
    delete process.env.RIFT_HOOK_SECRET; // never handed to adb
    const pkg = config.package || PACKAGE;
    const logFile = path.join(dir, 'watcher.log');
    const statusFile = path.join(dir, 'status.json');
    const status = { startedAt: new Date().toISOString(), checkedAt: null, mumu: 'starting', lastMaluk: null, lastResult: null };
    const handled = new Set();
    let lastPoll = 0;
    let quietUntil = 0;

    const log = (line) => {
        try {
            if (fs.existsSync(logFile) && fs.statSync(logFile).size > 500000) fs.renameSync(logFile, logFile + '.old');
            fs.appendFileSync(logFile, `${new Date().toLocaleString('sv-SE')} ${line}\n`);
        } catch (_) {}
    };
    const saveStatus = () => { try { fs.writeFileSync(statusFile, JSON.stringify(status, null, 2)); } catch (_) {} };
    const setMumu = (value) => { if (status.mumu !== value) log(`MuMu: ${value}`); status.mumu = value; };

    const adb = (...args) => new Promise((resolve, reject) => {
        execFile(config.adb, args, { timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
            (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });

    async function send(n) {
        for (;;) {
            const age = Math.max(0, Date.now() - n.seenAt + n.ageWhenSeen);
            if (age > MAX_AGE_MS) return finish('failed: no answer from the site in time', true);
            try {
                const res = await fetch(config.url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'x-rift-hook-secret': secret },
                    body: JSON.stringify(requestBody(config.bossId, age)),
                    signal: AbortSignal.timeout(15000)
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok && data.ignored) return finish(`ignored by the site: ${data.reason}`, true);
                if (res.ok && data.unchanged) return finish(`already marked: ${data.reason || 'same run'}`);
                if (res.ok) return finish(`sent: boss ${data.boss_id}, lobby ${data.lobby_at}`);
                if (res.status < 500) return finish(`refused by the site (${res.status}): ${data.message || ''}`, true);
                log(`site answered ${res.status}, trying again`);
            } catch (error) {
                log(`send failed (${error.name}), trying again`);
            }
            await new Promise(r => setTimeout(r, 10000));
        }
    }

    function finish(text, problem = false) {
        status.lastResult = { at: new Date().toISOString(), text, problem };
        log(text);
        saveStatus();
    }

    async function poll() {
        const now = Date.now();
        if (lastPoll && now - lastPoll > PAUSE_MS && quietUntil !== Infinity) {
            quietUntil = Infinity; // set from Android's clock below
            log('paused (PC asleep or MuMu closed): old notifications are skipped for 3 minutes');
        }
        let out;
        try {
            out = await adb('-s', config.device, 'shell', 'echo "T:$(date +%s%3N) $(cat /proc/uptime)"; dumpsys notification --noredact');
        } catch (_) {
            setMumu('not reachable');
            await adb('connect', config.device).catch(() => {});
            return;
        }
        const head = out.match(/^T:(\d{13}) ([\d.]+)/);
        if (!head) return setMumu('not ready');
        lastPoll = Date.now();
        status.checkedAt = new Date().toISOString();
        const androidNow = Number(head[1]);
        const bootAt = androidNow - Number(head[2]) * 1000;
        if (quietUntil === Infinity) quietUntil = androidNow + BACKLOG_MS;
        setMumu('connected');
        for (const n of parseNotifications(out).filter(x => isMalukOpened(x, pkg))) {
            const id = `${n.key}@${n.created}`;
            if (handled.has(id)) continue;
            handled.add(id);
            const action = decide(n, { now: androidNow, bootAt, quietUntil });
            status.lastMaluk = { at: new Date(n.created).toISOString(), title: n.title, action };
            log(`Maluk notification ${new Date(n.created).toLocaleString('sv-SE')} "${n.title}": ${action}`);
            if (action === 'send') send({ seenAt: Date.now(), ageWhenSeen: Math.max(0, androidNow - n.created) });
        }
    }

    async function loop() {
        try { await poll(); } catch (error) { log(`error: ${error.message}`); }
        saveStatus();
        setTimeout(loop, status.mumu === 'connected' ? POLL_MS : 15000);
    }

    if (!secret) { log('no secret: run Install.cmd'); process.exit(2); }
    // One copy only.
    net.createServer().on('error', () => process.exit(3))
        .listen('\\\\.\\pipe\\boss-tracker-mumu-watcher' + (config.pipe || ''), () => { log('started'); loop(); });
}
