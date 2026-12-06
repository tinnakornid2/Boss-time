// Require this before any ../server module. It points db.js and google-sheets.js
// at temporary copies so tests never rewrite server/data/store.json or the
// owner's local server/google-sheets-config.json.
// Every test process gets its OWN copy of the store: `node --test` runs test files in
// parallel, and a store shared through scripts/run-tests.js let one file's writes land in
// another file's data (the after-log test failed now and then because of it).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.BOSS_TRACKER_TEST_ISOLATED) {
    process.env.BOSS_TRACKER_TEST_ISOLATED = '1';
    const serverDir = path.join(__dirname, '..', '..', 'server');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-tracker-test-'));

    // Copy from the runner's temp store when there is one, otherwise from the bundled store.
    // The source is only read, never written.
    const source = process.env.BOSS_TRACKER_DATA_FILE || path.join(serverDir, 'data', 'store.json');
    const dataFile = path.join(tempDir, 'store.json');
    fs.copyFileSync(source, dataFile);
    process.env.BOSS_TRACKER_DATA_FILE = dataFile;
    process.env.BOSS_TRACKER_OFFLINE = '1';

    // Start without the owner's Sheets config so tests never reach the real Web App.
    if (!process.env.BOSS_TRACKER_SHEETS_CONFIG_FILE) {
        process.env.BOSS_TRACKER_SHEETS_CONFIG_FILE = path.join(tempDir, 'google-sheets-config.json');
    }

    process.on('exit', () => {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    });
}
