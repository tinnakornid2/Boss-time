'use strict';

// Settings → Audio gets an Admin-only empty <div id="shared-sounds-mount"> at the end of the tab
// (owner 2026-11-30: "sounds everyone hears" lives with the Audio settings, Admin only).
// public/js/rift-panel.js fills it; React renders no children there, so it never fights the DOM.
// Narrow, repeatable string patch of the checked-in bundle (no React source in this repo).
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('shared-sounds-mount')) {
    console.log('Shared sounds mount already in the Audio tab');
    process.exit(0);
}

// End of the Audio tab body (const $e=rt==="audio"&&c.jsxs(c.Fragment,{children:[ ... ]})): the
// double-click sound picker's closing brackets, then the next statement.
const from = 'children:Et},He)})})]})]})]});let Ct;';
const to = 'children:Et},He)})})]})]}),T&&c.jsx("div",{id:"shared-sounds-mount",className:"shared-sounds-mount"})]});let Ct;';
const count = source.split(from).length - 1;
if (count !== 1) throw new Error(`Expected 1 Audio tab end, found ${count}`);
if (!source.includes('const $e=rt==="audio"&&c.jsxs(c.Fragment,{children:[')) throw new Error('Audio tab body not found');
source = source.replace(from, to);

fs.writeFileSync(bundlePath, source);
console.log(`Admin shared sounds mount added to the Audio tab in ${bundleName}`);
