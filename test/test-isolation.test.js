const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Test files run at the same time. One without its own copy of the data changes the data of
// another, and that other file then fails now and then although nothing is wrong.
test('every test file that loads the server works on its own copy of the data', () => {
    for (const name of fs.readdirSync(__dirname).filter(file => file.endsWith('.test.js'))) {
        const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
        const loads = source.search(/require\(['"]\.\.\/server\/(db|server|push|google-sheets|firebase)/);
        const own = source.search(/require\(['"]\.\/helpers\/(isolated-data|two-servers)['"]\)/);
        assert.ok(loads < 0 || (own >= 0 && own < loads), `${name} needs require('./helpers/isolated-data') first`);
    }
});
