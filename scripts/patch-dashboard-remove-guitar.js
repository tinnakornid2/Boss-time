'use strict';

// Owner removed the Guitar alert sound (2026-11-30). Drops it from the dashboard Audio panel's
// list and its sound map. Devices that had Guitar fall back to Alert (realtime-alerts.js
// alertBeforeSoundKey only accepts listed sounds). Narrow, repeatable string patch of the
// checked-in bundle (no React source in this repo).
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (!source.includes('guitar:"/guitar.mp3"')) {
    console.log('Guitar already removed');
    process.exit(0);
}
function replaceOnce(from, to) {
    const count = source.split(from).length - 1;
    if (count !== 1) throw new Error(`Expected 1 match, found ${count}: ${from}`);
    source = source.replace(from, to);
}
replaceOnce('flute:"/flute.mp3",guitar:"/guitar.mp3",', 'flute:"/flute.mp3",');
replaceOnce('["alert","bell","flute","guitar","warHorn",', '["alert","bell","flute","warHorn",');

fs.writeFileSync(bundlePath, source);
console.log(`Guitar removed from ${bundleName}`);
