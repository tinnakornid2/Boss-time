require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const db = require('../server/db');
const app = require('../server/server');

// Owner's rule 2026-11-30: special (rift) bosses, announcements and the double-click alert use the
// sound Admin picks for everyone; normal and invasion bosses keep each device's own sound.

async function withServer(fn) {
    const server = app.listen(0);
    const { port } = server.address();
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}
const send = (base, method, url, role, body) => fetch(`${base}${url}`, {
    method,
    headers: { Cookie: `boss_session=${app.createSession(role)}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
});
const alertsSrc = () => fs.readFileSync(path.join(__dirname, '../public/js/realtime-alerts.js'), 'utf8').replace(/\r\n/g, '\n');

test('Admin sets a sound for a special (rift) boss only; Member cannot; a repeat does not write', async () => {
    const normal = await db.createBoss({ name: 'Sound Normal Boss', location: 'Test', interval: 60 });
    const rift = await db.createBoss({ name: 'Sound Rift Boss', location: 'Test', kind: 'rift', rift: { lobby_min: 5, run_min: 60, closing_min: 1, cooldown_min: 360 } });
    await withServer(async (base) => {
        assert.equal((await send(base, 'PUT', `/bosses/${normal.id}/sound`, 'admin', { alert_sound: 'warHorn' })).status, 400, 'normal bosses keep each device\'s sound');
        const url = `/bosses/${rift.id}/sound`;
        assert.equal((await send(base, 'PUT', url, 'member', { alert_sound: 'warHorn' })).status, 403);
        assert.equal((await send(base, 'PUT', url, 'admin', { alert_sound: 'not-a-sound' })).status, 400);
        assert.equal((await send(base, 'PUT', url, 'admin', { alert_sound: 'warHorn' })).status, 200);
        assert.equal(db.getBoss(rift.id).alert_sound, 'warHorn');
        const original = db.updateBoss;
        let writes = 0;
        db.updateBoss = (...args) => { writes++; return original.apply(db, args); };
        try {
            await send(base, 'PUT', url, 'admin', { alert_sound: 'warHorn' });
            assert.equal(writes, 0, 'same sound: nothing written (cost rule)');
        } finally {
            db.updateBoss = original;
        }
    });
    await db.deleteBoss(rift.id);
    await db.deleteBoss(normal.id);
});

test('Admin sets the shared announcement / urgent / double-click sounds; they reach /poll; a repeat does not write', async () => {
    await withServer(async (base) => {
        assert.equal((await send(base, 'PUT', '/settings/shared-sounds', 'member', { announcement: 'bell' })).status, 403);
        assert.equal((await send(base, 'PUT', '/settings/shared-sounds', 'admin', { urgent: 'nope' })).status, 400);
        const ok = await send(base, 'PUT', '/settings/shared-sounds', 'admin', { announcement: 'bell', urgent: 'warHorn', double_click: 'pop2' });
        assert.equal(ok.status, 200);
        assert.deepEqual(db.getSettings().sharedSounds, { announcement: 'bell', urgent: 'warHorn', double_click: 'pop2' });
        const original = db.updateSettings;
        let writes = 0;
        db.updateSettings = (...args) => { writes++; return original.apply(db, args); };
        try {
            await send(base, 'PUT', '/settings/shared-sounds', 'admin', { announcement: 'bell' });
            assert.equal(writes, 0, 'nothing changed: no write');
            await send(base, 'PUT', '/settings/shared-sounds', 'admin', { double_click: null });
            assert.equal(writes, 1, 'one settings write');
        } finally {
            db.updateSettings = original;
        }
        assert.deepEqual(db.getSettings().sharedSounds, { announcement: 'bell', urgent: 'warHorn', double_click: null }, 'slots left out keep their value');
        const poll = await (await send(base, 'GET', '/poll', 'member')).json();
        assert.deepEqual(poll.sharedSounds, { announcement: 'bell', urgent: 'warHorn', double_click: null });
        await send(base, 'PUT', '/settings/shared-sounds', 'admin', { announcement: null, urgent: null, double_click: null });
    });
});

test('the server sound lists match the browser lists', () => {
    const server = fs.readFileSync(path.join(__dirname, '../server/server.js'), 'utf8');
    const list = (src, name) => {
        const m = src.match(new RegExp(`const ${name} = \\[([^\\]]+)\\]`));
        assert.ok(m, `${name} not found`);
        return m[1].replace(/\s+/g, '');
    };
    assert.equal(list(server, 'BOSS_ALERT_SOUNDS'), list(alertsSrc(), 'ALERT_BEFORE_SOUNDS'));
    assert.match(server, /const SHARED_SOUNDS = \[\.\.\.BOSS_ALERT_SOUNDS, 'pop2', 'justSpawned', 'call', 'notification'\];/);
    assert.match(alertsSrc(), /const SHARED_SOUND_KEYS = \[\.\.\.ALERT_BEFORE_SOUNDS, 'pop2', 'justSpawned', 'call', 'notification'\];/);
});

test('alert before spawn: a rift uses its Admin sound; normal, invasion and event rows use the device choice', () => {
    const src = alertsSrc();
    const start = src.indexOf('function alertBeforeSoundKey(');
    const fn = src.slice(start, src.indexOf('\n    }\n', start) + 6);
    let stored = 'bell';
    const pick = vm.runInNewContext(`(()=>{const ALERT_BEFORE_SOUNDS=['alert','bell','warHorn'];${fn};return alertBeforeSoundKey})()`,
        { localStorage: { getItem: () => stored } });
    assert.equal(pick({ kind: 'rift', alert_sound: 'warHorn' }, 'boss'), 'warHorn');
    assert.equal(pick({ alert_sound: 'warHorn' }, 'boss'), 'bell', 'normal boss: device choice');
    assert.equal(pick({ is_invasion: true, alert_sound: 'warHorn' }, 'boss'), 'bell', 'invasion boss: device choice');
    assert.equal(pick({ kind: 'rift', alert_sound: null }, 'boss'), 'bell');
    assert.equal(pick({ kind: 'rift', alert_sound: 'warHorn' }, 'event'), 'bell');
    stored = null;
    assert.equal(pick({}, 'boss'), 'alert');
    assert.match(src, /playSpawnSound\('soon', soundPath\(alertBeforeSoundKey\(item, kind\), '\/alert\.mp3'\), spawnAt\)/);
    assert.ok(!src.includes('attachBossSoundPickerToDialog'), 'no sound picker in the normal Edit Boss dialog');
});

test('double-click and announcements play the shared sound when Admin set one, else the usual sound', () => {
    const src = alertsSrc();
    assert.match(src, /playSound\(soundPath\(sharedSoundKey\('double_click'\) \|\| preSpawnSoundKey\(\), '\/ultraman\.mp3'\)\)/);
    assert.match(src, /if \(data\.sharedSounds !== undefined\) state\.sharedSounds = data\.sharedSounds;/);
    const dir = path.join(__dirname, '../public/build/assets');
    const bundle = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(n => /^dashboard-.*\.js$/.test(n))), 'utf8');
    const m = bundle.match(/const Hc=M\.useCallback\((\(P,at\)=>\{if\(window\.BossTrackerSharedSounds\?\.alreadyHeard\?\.\(at\)\)return;const sv=window\.BossTrackerSharedSounds\?\.announcement\?\.\(P\),X=sv\?new Audio\(sv\):P\?Bc\.current:Uc\.current;q\|\|!X\|\|\(X\.volume=te,X\.currentTime=0,X\.play\(\)\.catch\(\(\)=>\{\}\)\)\})/);
    assert.ok(m, 'announcement player patched once');
    const played = [];
    class FakeAudio { constructor(src) { this.src = src; } play() { played.push(this.src); return Promise.resolve(); } }
    const ctx = {
        Audio: FakeAudio, q: false, te: 0.5,
        Bc: { current: new FakeAudio('/call.mp3') }, Uc: { current: new FakeAudio('/notification.mp3') },
        window: { BossTrackerSharedSounds: { announcement: (urgent) => urgent ? '/warHorn.mp3' : null } }
    };
    const play = vm.runInNewContext(`(${m[1]})`, ctx);
    play(true); play(false);
    assert.deepEqual(played, ['/warHorn.mp3', '/notification.mp3']);
    ctx.q = true; // muted on this device
    vm.runInNewContext(`(${m[1]})`, ctx)(true);
    assert.equal(played.length, 2, 'device mute still wins');
});

test('Guitar was removed by the owner: not in any list, the Audio panel or the sound files', () => {
    const dir = path.join(__dirname, '../public/build/assets');
    const bundle = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(n => /^dashboard-.*\.js$/.test(n))), 'utf8');
    assert.ok(!bundle.includes('"/guitar.mp3"') && !bundle.includes('"flute","guitar"'));
    assert.ok(!/['"]guitar['"]/.test(alertsSrc()));
    assert.ok(!/'guitar'/.test(fs.readFileSync(path.join(__dirname, '../server/server.js'), 'utf8')));
    assert.ok(!fs.existsSync(path.join(__dirname, '../public/sounds/guitar.mp3')));
    assert.ok(!fs.existsSync(path.join(__dirname, '../public/guitar.mp3')));
});

test('the shared sounds live at the end of Settings → Audio, for Admin only, not in the Rift tab', () => {
    const dir = path.join(__dirname, '../public/build/assets');
    const bundle = fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(n => /^dashboard-.*\.js$/.test(n))), 'utf8');
    const audio = bundle.slice(bundle.indexOf('const $e=rt==="audio"&&'), bundle.indexOf(';let Ct;'));
    assert.ok(audio.endsWith(',T&&c.jsx("div",{id:"shared-sounds-mount",className:"shared-sounds-mount"})]})'), 'Admin-only mount at the end of the Audio tab');
    assert.equal(bundle.split('id:"shared-sounds-mount"').length - 1, 1, 'only one mount');
    const panel = fs.readFileSync(path.join(__dirname, '../public/js/rift-panel.js'), 'utf8').replace(/\r\n/g, '\n');
    const render = panel.slice(panel.indexOf('function render() {'), panel.indexOf('\n    }\n', panel.indexOf('function render() {')));
    assert.ok(!render.includes('sharedSoundsCard'), 'not in the Rift tab any more');
    assert.match(panel, /const sounds = document\.getElementById\('shared-sounds-mount'\);/);
    assert.match(panel, /if \(soundsMount && isAdminPage\(\)\) loadSharedSounds\(\);/);
    assert.match(panel, /if \(!isAdminPage\(\)\) return;\n        new MutationObserver\(checkMount\)/, 'the panel never starts for Member or Guest');
});
