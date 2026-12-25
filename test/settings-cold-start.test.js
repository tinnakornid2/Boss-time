require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const firebase = require('../server/firebase');
const db = require('../server/db');

test('settings writes touch only the changed keys, never the whole settings object', () => {
    assert.deepEqual(firebase.settingsUpdatePayload({ announcement: null, hideInvasionBosses: true }), {
        'settings/announcement': null,
        'settings/hideInvasionBosses': true
    });
    assert.deepEqual(firebase.settingsUpdatePayload({ 'bad/key': 1, 'a.b': 2 }), {});
    const dbSource = fs.readFileSync(path.join(__dirname, '../server/db.js'), 'utf8');
    assert.match(dbSource, /await confirmSaved\(firebase\.syncSettingsUpdates\(updates, live\), undo\)/);
    assert.doesNotMatch(dbSource, /firebase\.syncSettings\(store\.settings\)/);
});

test('a cold instance without the cloud snapshot refuses to write settings (passwords stay untouched)', async () => {
    const original = {
        isReady: firebase.isReady,
        fetchOnce: firebase.fetchOnce,
        syncSettingsUpdates: firebase.syncSettingsUpdates
    };
    const writes = [];
    firebase.isReady = () => true;
    firebase.fetchOnce = async () => { throw new Error('network blip'); };
    firebase.syncSettingsUpdates = async (updates) => { writes.push(updates); return true; };
    const before = JSON.stringify(db.getSettings());
    try {
        await assert.rejects(db.updateSettings({ announcement: { text: 'hello' } }), (error) => error.code === 'CLOUD_NOT_READY');
        assert.equal(writes.length, 0, 'nothing reached Firebase');
        assert.equal(JSON.stringify(db.getSettings()), before, 'cached settings unchanged');
    } finally {
        Object.assign(firebase, original);
    }
});

test('local mode (no Firebase) still saves settings', async () => {
    assert.equal(firebase.isReady(), false);
    const settings = await db.updateSettings({ invasionLabel: 'L3-test' });
    assert.equal(settings.invasionLabel, 'L3-test');
});

test('Vercel cold start: writes are refused and login does not check bundled passwords', async () => {
    const app = require('../server/server');
    const saved = { ready: db.isCloudDataReady, ensure: db.ensureCloudDataReady, vercel: process.env.VERCEL, settings: { ...db.getSettings() } };
    const bundled = crypto.createHash('sha256').update('bundled-password').digest('hex');
    Object.assign(db.getSettings(), { adminPassword: null, adminPasswordHash: bundled, temporaryPasswords: [] });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const login = () => fetch(`${base}/login`, {
        method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'bundled-password' })
    });
    try {
        process.env.VERCEL = '1';
        db.isCloudDataReady = () => false;
        db.ensureCloudDataReady = async () => false;
        const refused = await login();
        assert.doesNotMatch(refused.headers.get('set-cookie') || '', /boss_session=/);
        assert.match(await refused.text(), /Server is starting/);
        const write = await fetch(`${base}/bosses/1`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"unset_kill_time":true}' });
        assert.equal(write.status, 503);
        db.isCloudDataReady = () => true;
        assert.match((await login()).headers.get('set-cookie') || '', /boss_session=/, 'the same password works once the snapshot is loaded');
    } finally {
        server.close();
        db.isCloudDataReady = saved.ready;
        db.ensureCloudDataReady = saved.ensure;
        if (saved.vercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = saved.vercel;
        Object.assign(db.getSettings(), saved.settings);
    }
});
