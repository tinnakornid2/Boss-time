const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 2026-12-19: Edit from Settings → Rift took no typing. The Settings window (Radix Dialog) sets
// pointer-events:none on <body>, pulls focus back inside itself and closes on a click outside; the
// rift dialog is appended to <body>, outside it. Checked in a real browser; this guards the fix.
const panel = fs.readFileSync(path.join(__dirname, '../public/js/rift-panel.js'), 'utf8').replace(/\r\n/g, '\n');
const dialog = panel.slice(panel.indexOf('    const SHIELDED'), panel.indexOf('    // The last PURPLE notification time'));

test('the rift dialog takes clicks and keeps focus while the Settings window is open', () => {
    assert.match(dialog, /pointer-events:auto/);
    for (const type of ['focusin', 'focusout', 'pointerdown', 'wheel', 'touchmove']) assert.ok(dialog.includes(`'${type}'`), type);
    assert.match(dialog, /window\.addEventListener\('focusout', keepFocus, true\)/);
    assert.match(dialog, /window\.removeEventListener\('focusout', keepFocus, true\)/);
});
