const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '..', 'desktop-app', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const source = main.match(/function downloadFileWithRedirects\([\s\S]*?\n\}\n/)[0];
const download = vm.runInNewContext(`const DOWNLOAD_STALL_MS = 300; ${source}; downloadFileWithRedirects`, { https: http, fs, URL, Promise, Error, parseInt, Math, String });

async function withDownload(handler, check) {
    const server = http.createServer(handler).listen(0);
    const file = path.join(os.tmpdir(), `bt-download-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const run = download(`http://127.0.0.1:${server.address().port}/start`, file);
    try { await check(run, file); } finally { server.closeAllConnections(); server.close(); fs.rmSync(file, { force: true }); }
}

test('the update downloads, following a relative redirect', () => withDownload((req, res) => {
    if (req.url === '/start') return res.writeHead(302, { Location: '/file' }).end();
    res.writeHead(200, { 'Content-Length': 5 }).end('hello');
}, async (run, file) => {
    await run;
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
}));

test('a lost or silent connection ends with an error and leaves no half file', async () => {
    const lost = (req, res) => { res.writeHead(200, { 'Content-Length': 1000 }); res.write('part'); setTimeout(() => res.destroy(), 50); };
    const silent = (req, res) => { res.writeHead(200, { 'Content-Length': 1000 }); res.write('part'); };
    const missing = (req, res) => res.writeHead(404).end();
    for (const [handler, message] of [[lost, /lost|aborted/i], [silent, /stopped answering|lost|aborted/i], [missing, /HTTP 404/]]) {
        await withDownload(handler, async (run, file) => {
            await assert.rejects(run, message);
            assert.equal(fs.existsSync(file), false);
        });
    }
});

test('F5 and Ctrl+R belong to the app\'s own windows, never to the whole computer', () => {
    assert.doesNotMatch(main, /globalShortcut\.register\('(F5|CommandOrControl\+R)'/);
    const handlerSource = main.match(/app\.on\('web-contents-created'[\s\S]*?\n\}\);\n/)[0];
    let onInput;
    let reloads = 0;
    vm.runInNewContext(handlerSource, {
        app: { on: (_, fn) => fn(null, { on: (_name, handler) => { onInput = handler; } }) },
        reloadAllWindows: () => { reloads++; }, String
    });
    const press = (input) => { let stopped = false; onInput({ preventDefault() { stopped = true; } }, { type: 'keyDown', ...input }); return stopped; };
    assert.equal(press({ key: 'F5', code: 'F5' }), true);
    assert.equal(press({ key: 'พ', code: 'KeyR', control: true }), true, 'works with the Thai keyboard');
    assert.equal(press({ key: 'r', code: 'KeyR' }), false, 'typing r is typing');
    assert.equal(reloads, 2);
});
