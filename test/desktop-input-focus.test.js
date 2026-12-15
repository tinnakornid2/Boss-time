const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '../desktop-app', name), 'utf8');

function loadPreload(dialogs) {
    const sent = [];
    const page = { ...dialogs };
    page.window = page;
    vm.createContext(page);
    const electron = {
        contextBridge: { exposeInMainWorld: (name, api) => { page[name] = api; } },
        ipcRenderer: { send: channel => sent.push(channel), invoke: async () => {}, on: () => {} },
        webFrame: { executeJavaScript: async code => vm.runInContext(code, page) }
    };
    vm.runInNewContext(read('preload.js'), { require: () => electron, window: { addEventListener() {} }, document: {}, console });
    return { page, sent };
}

test('Desktop: typing focus is restored after confirm and alert, and the answer is kept', () => {
    const asked = [];
    const { page, sent } = loadPreload({ confirm: text => { asked.push(text); return text === 'yes?'; }, alert: () => {} });
    assert.equal(page.confirm('yes?'), true);
    assert.equal(page.confirm('no?'), false);
    page.alert('hi');
    assert.deepEqual(asked, ['yes?', 'no?']);
    assert.deepEqual(sent, ['restore-input-focus', 'restore-input-focus', 'restore-input-focus']);
});

test('Desktop: focus is restored only in a window that is already in front, never over the game', () => {
    const main = read('main.js').replace(/\r\n/g, '\n');
    const handler = main.match(/ipcMain\.on\('restore-input-focus', (\(event\) => \{[\s\S]*?\n\})\);/);
    assert.ok(handler);
    let focused = false, calls = 0;
    const win = { isDestroyed: () => false, isFocused: () => focused, focusOnWebView: () => { calls += 1; } };
    const run = vm.runInNewContext(`(${handler[1]})`, { BrowserWindow: { fromWebContents: () => win } });
    run({ sender: {} });
    assert.equal(calls, 0);
    focused = true;
    run({ sender: {} });
    assert.equal(calls, 1);
});
