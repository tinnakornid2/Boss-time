const test = require('node:test');
const assert = require('node:assert/strict');
const { publishRelease } = require('../scripts/release-desktop-app');

function github(releases) {
    const steps = [];
    return {
        steps,
        api: async (method, path, body) => {
            steps.push(`${method} ${path}${body ? ` draft=${body.draft}` : ''}`);
            if (method === 'GET') return releases;
            return method === 'POST' ? { id: 7, assets: [] } : { html_url: 'page' };
        },
        upload: async (id, file) => { steps.push(`upload ${file.name} to ${id}`); }
    };
}
const release = { tagName: 'v9.9.9', commit: 'abc', body: 'notes', files: [{ name: 'Setup.exe' }, { name: 'Portable.zip' }] };

test('a new version is a draft until its files are up, so no app is offered one it cannot download', async () => {
    const g = github([{ id: 1, tag_name: 'v9.9.8' }]);
    await publishRelease(release, g);
    assert.deepEqual(g.steps, ['GET ?per_page=30', 'POST  draft=true', 'upload Setup.exe to 7', 'upload Portable.zip to 7', 'PATCH /7 draft=false']);
});

test('a release that stopped half way is continued, not made twice', async () => {
    const g = github([{ id: 5, tag_name: 'v9.9.9', draft: true, assets: [{ id: 50, name: 'Setup.exe' }] }]);
    await publishRelease(release, g);
    assert.deepEqual(g.steps, ['GET ?per_page=30', 'DELETE /assets/50', 'upload Setup.exe to 5', 'upload Portable.zip to 5', 'PATCH /5 draft=false']);
});
