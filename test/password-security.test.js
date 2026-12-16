require('./helpers/isolated-data');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const db = require('../server/db');
const app = require('../server/server');

const ADMIN = 'sec-admin-pass-1';
const MEMBER = 'sec-member-pass-1';
const SERVER_MEMBER = 'sec-server-pass-1';

const cookie = (role, extra) => `boss_session=${app.createSession(role, 86400, extra)}`;
const call = (base, method, url, session, body, headers = {}) => fetch(`${base}${url}`, {
    method,
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(session ? { Cookie: session } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
});
const loginRole = async (base, password) => {
    const res = await call(base, 'POST', '/login', null, { password });
    const found = (res.headers.get('set-cookie') || '').match(/boss_session=([^;]+)/);
    return found ? app.readSession(found[1]).role : null;
};

async function withSetup(fn) {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await db.updateSettings({ temporaryPasswords: [], servers: {} });
        const set = await call(base, 'POST', '/api/settings/passwords', cookie('admin'), { adminPassword: ADMIN, memberPassword: MEMBER });
        assert.equal(set.status, 200);
        const { id } = await (await call(base, 'POST', '/servers', cookie('admin'), { name: 'Sec', memberPassword: SERVER_MEMBER })).json();
        await fn(base, id);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

test('the old /api/auth routes are gone: a Member cannot change the Admin password', async () => {
    await withSetup(async (base) => {
        const before = db.getSettings().adminPasswordHash;
        for (const session of [null, cookie('member')]) {
            const login = await call(base, 'POST', '/api/auth/login', session, { password: MEMBER });
            assert.ok([401, 404].includes(login.status), `status ${login.status}`);
            const body = await login.json().catch(() => ({}));
            assert.equal(body.token, undefined);
            const change = await call(base, 'POST', '/api/auth/change-password', session, { newPassword: 'taken-over-1' }, { 'x-admin-token': 'x' });
            assert.ok([401, 404].includes(change.status));
        }
        assert.equal(db.getSettings().adminPasswordHash, before);
        assert.equal(await loginRole(base, ADMIN), 'admin');
    });
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'server', 'routes', 'auth.js')), false);
});

test('no settings reply carries a password hash, token or webhook, and only Admin can read it', async () => {
    await withSetup(async (base, id) => {
        await db.updateSettings({ discordWebhook: 'https://hook.invalid/x', googleSheets: { secretToken: 'sheet-token-value' } });
        for (const session of [cookie('member'), cookie('member', { server: id })]) {
            assert.equal((await call(base, 'GET', '/api/settings', session)).status, 403);
        }
        for (const res of [await call(base, 'GET', '/api/settings', cookie('admin')), await call(base, 'PUT', '/api/settings', cookie('admin'), {})]) {
            assert.equal(res.status, 200);
            const text = await res.text();
            assert.doesNotMatch(text, /scrypt\$|PasswordHash|temporaryPasswords|sheet-token-value|hook\.invalid/);
            assert.match(text, /"Sec"/, 'ordinary server settings are still there');
        }
        assert.ok(db.getSettings().servers[id].memberPasswordHash, 'the stored hash is untouched');
        for (const role of ['admin', 'member']) {
            assert.doesNotMatch(await (await call(base, 'GET', '/poll', cookie(role))).text(), /scrypt\$|PasswordHash/);
        }
    });
});

test('every login password is different, whichever form sets it', async () => {
    await withSetup(async (base, id) => {
        const admin = () => cookie('admin');
        const set = (body, headers) => call(base, 'POST', '/api/settings/passwords', admin(), body, headers);
        const guest = (password) => call(base, 'POST', '/api/settings/guest-passwords', admin(), { label: 'g', password, durationHours: 1 });
        const GUEST = 'sec-guest-pass-1';
        assert.equal((await guest(GUEST)).status, 200);

        assert.equal((await set({ memberPassword: ADMIN })).status, 400, 'Member = Admin');
        assert.equal((await set({ adminPassword: MEMBER })).status, 400, 'Admin = Member');
        assert.equal((await set({ adminPassword: 'both-same-pass-1', memberPassword: 'both-same-pass-1' })).status, 400, 'both the same');
        for (const taken of [GUEST, SERVER_MEMBER]) {
            assert.equal((await set({ memberPassword: taken })).status, 400);
            assert.equal((await set({ adminPassword: taken })).status, 400);
        }
        assert.equal((await set({ memberPassword: ADMIN }, { 'x-tracker-server': id })).status, 400, 'server Member = Admin');
        for (const taken of [ADMIN, MEMBER, SERVER_MEMBER, GUEST]) {
            assert.equal((await guest(taken)).status, 400, 'guest pass already used');
        }
        assert.equal(await loginRole(base, ADMIN), 'admin');
        assert.equal(await loginRole(base, MEMBER), 'member');
        assert.equal(await loginRole(base, GUEST), 'guest');

        // Saving the same password again, swapping the two, and an auto-made guest pass still work.
        assert.equal((await set({ memberPassword: MEMBER })).status, 200);
        assert.equal((await set({ adminPassword: MEMBER, memberPassword: ADMIN })).status, 200);
        assert.equal(await loginRole(base, MEMBER), 'admin');
        assert.equal(await loginRole(base, ADMIN), 'member');
        const auto = await (await guest('')).json();
        assert.equal(await loginRole(base, auto.password.password), 'guest');
    });
});
