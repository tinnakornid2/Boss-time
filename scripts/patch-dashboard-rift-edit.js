'use strict';

// ⋮ → Edit on a rift row opens the rift edit dialog (public/js/rift-panel.js: lobby time, name,
// chance, lobby / play / closing / wait minutes, font color) instead of the generic Edit Boss
// dialog, which has kill-time fields a rift does not use. Narrow, repeatable string patch of the
// checked-in bundle (no React source in this repo). Other bosses keep the Edit Boss dialog.
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('BossTrackerRift?.edit')) {
    console.log('Rift edit patch already applied');
    process.exit(0);
}

// The dashboard's onEdit for the ⋮ menu: it stores the boss and opens the Edit Boss dialog.
const onEdit = /(\w+)=M\.useCallback\((\w)=>\{(\w+)\(\2\),(\w+)\(!0\)\},\[\]\)(,\w+=M\.useCallback\(\w=>\{\w+\(\w\),\w+\(!0\)\},\[\]\),\w+=M\.useCallback\(\(\)=>\{\w+&&\(Je\.delete)/g;
let count = 0;
source = source.replace(onEdit, (_, name, arg, setBoss, setOpen, rest) => {
    count++;
    return `${name}=M.useCallback(${arg}=>{if(${arg}&&${arg}.kind==="rift"&&window.BossTrackerRift?.edit){window.BossTrackerRift.edit(${arg});return}${setBoss}(${arg}),${setOpen}(!0)},[])${rest}`;
});
if (count !== 1) throw new Error(`Expected 1 boss onEdit handler, found ${count}`);

fs.writeFileSync(bundlePath, source);
console.log(`Rift edit patch applied to ${bundleName}`);
