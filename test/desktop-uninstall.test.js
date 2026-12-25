const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeInstalledFiles } = require('../scripts/installed-files');

test('the uninstaller removes the files it installed and nothing else', (t) => {
    const built = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-built-'));
    t.after(() => fs.rmSync(built, { recursive: true, force: true }));
    for (const file of ['BossTracker.exe', 'resources/app.asar', 'resources/app/a$b.js', 'locales/th.pak']) {
        fs.mkdirSync(path.dirname(path.join(built, file)), { recursive: true });
        fs.writeFileSync(path.join(built, file), '');
    }
    const lines = removeInstalledFiles(built).split('\n').map(line => line.trim());
    // NSIS writes "$" as "$$". A folder is removed without /r: only when nothing is left in it.
    assert.deepEqual([...lines].sort(), [
        'Delete "$INSTDIR\\BossTracker.exe"', 'Delete "$INSTDIR\\Uninstall.exe"', 'Delete "$INSTDIR\\locales\\th.pak"',
        'Delete "$INSTDIR\\resources\\app.asar"', 'Delete "$INSTDIR\\resources\\app\\a$$b.js"',
        'RMDir "$INSTDIR"', 'RMDir "$INSTDIR\\locales"', 'RMDir "$INSTDIR\\resources"', 'RMDir "$INSTDIR\\resources\\app"'
    ]);
    const at = (line) => lines.indexOf(line);
    assert.ok(at('Delete "$INSTDIR\\resources\\app\\a$$b.js"') < at('RMDir "$INSTDIR\\resources\\app"'));
    assert.ok(at('RMDir "$INSTDIR\\resources\\app"') < at('RMDir "$INSTDIR\\resources"'));
    assert.equal(at('RMDir "$INSTDIR"'), lines.length - 1);

    const script = fs.readFileSync(path.join(__dirname, '../scripts/build-installer.js'), 'utf8');
    assert.match(script, /\$\{removeInstalledFiles\(unpackedDir\)\}/);
    assert.doesNotMatch(script, /RMDir \/r "\$INSTDIR/);
});
