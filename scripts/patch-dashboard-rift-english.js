'use strict';

// Owner's rule (2026-12-06): rift boss rows count their phases in English only, whatever the
// dashboard language: "LOBBY · 04:59" / "NOW · 00:59:59" / "CLOSING · 00:56".
// Narrow, repeatable string patch of the checked-in bundle, applied after
// patch-dashboard-rift-phase.js (which added ucRift with a Thai/English switch).
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

const from = 'let th=!1;try{th=localStorage.getItem("tracker_lang")==="th"}catch(x){}';
const to = 'const th=!1;';
if (!source.includes('function ucRift(')) throw new Error('Run patch-dashboard-rift-phase.js first');
const count = source.split(from).length - 1;
if (count === 0 && source.includes('function ucRift(z,t,i){if(!z)return null;const a=Array.isArray(z)?z:t!==null?[0,t,t]:null;if(!a)return null;const th=!1;')) {
    console.log('Rift English-only patch already applied');
    process.exit(0);
}
if (count !== 1) throw new Error(`Expected 1 match, found ${count}`);
source = source.replace(from, to);
fs.writeFileSync(bundlePath, source);
console.log(`Rift phase labels set to English only in ${bundleName}`);
