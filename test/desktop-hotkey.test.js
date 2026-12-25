const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '../desktop-app/main.js'), 'utf8').replace(/\r\n/g, '\n');
const between = (from, to) => main.slice(main.indexOf(from), main.indexOf(to));

test('a hotkey that Windows or Electron refuses leaves the old one working', () => {
    const keys = new Map();
    const pressed = [];
    let change;
    const ctx = {
        console: { warn() {} },
        ipcMain: { handle: (_, run) => { change = (type, hotkey) => run(null, { type, hotkey }); } },
        // Like Electron: false when another program has the key, an error for a key it cannot read.
        globalShortcut: {
            register(key, run) {
                if (key.includes('Dead')) throw new TypeError('conversion failure');
                if (key === 'Alt+Tab' || keys.has(key)) return false;
                return Boolean(keys.set(key, run));
            },
            unregister: (key) => keys.delete(key), unregisterAll: () => keys.clear()
        },
        loadSavedSettings: () => ({}), saveSettings() {}, updateTray() {}, hudWindow: null,
        toggleClickThrough: () => pressed.push('click'), toggleHudVisibility: () => pressed.push('hud')
    };
    vm.runInNewContext(between('let currentClickThroughHotkey', '// F5 and Ctrl+R') + between("ipcMain.handle('set-hud-hotkey'", "ipcMain.handle('save-hud-settings'") + '\nregisterHotkeys();', ctx);

    for (const refused of ['Alt+Tab', 'Alt+Dead', 'F9']) {
        assert.equal(change('clickThrough', refused).ok, false, refused);
        assert.deepEqual([...keys.keys()].sort(), ['Alt+F12', 'F9'], refused);
    }
    keys.get('Alt+F12')();
    keys.get('F9')();
    assert.deepEqual(pressed, ['click', 'hud']);
    assert.equal(change('clickThrough', 'Alt+F10').ok, true);
    assert.equal(change('clickThrough', 'Alt+F10').ok, true, 'the same key again');
    assert.deepEqual([...keys.keys()].sort(), ['Alt+F10', 'F9']);
});
