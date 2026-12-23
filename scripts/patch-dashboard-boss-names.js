'use strict';

// Boss names follow the EN/TH switch (public/js/boss-names.js). Narrow, repeatable string patch of
// the checked-in bundle (no React source in this repo): only the shown text changes. IDs, saved
// names, reset-delay keys and event names stay as they are.
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('function btShown(')) {
    console.log('Boss name language patch already applied');
    process.exit(0);
}

function replace(label, pattern, expected, replacement) {
    let count = 0;
    source = source.replace(pattern, (...args) => {
        count++;
        return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
    if (count !== expected) throw new Error(`${label}: expected ${expected}, found ${count}`);
}

replace('table rows', /name:(\w)\.name,location:\1\.location\?\?"",isInvasion:/g, 5, (_, b) => `name:btShown(${b}),location:${b}.location??"",isInvasion:`);
replace('mini list', /children:v\.name\}\),c\.jsx\(ms,/g, 1, () => 'children:btShown(v)}),c.jsx(ms,');
replace('update spawn title', /e\[16\]!==n\.name\|\|e\[17\]!==b\?\(E=c\.jsx\("span",\{className:b,children:n\.name\}\),e\[16\]=n\.name,/g, 1,
    () => 'e[16]!==btShown(n)||e[17]!==b?(E=c.jsx("span",{className:b,children:btShown(n)}),e[16]=btShown(n),');
replace('undo toasts', /\bgs\((X|Ee)\.name,/g, 3, (_, b) => `gs(btShown(${b}),`);
replace('native notice', /body:`\$\{u\.name\}\$\{u\.location\?/g, 1, () => 'body:`${btShown(u)}${u.location?');
replace('search', /return X\.name\.toLowerCase\(\)\.includes\(P\)\|\|/g, 1, () => 'return X.name.toLowerCase().includes(P)||btShown(X,"th").toLowerCase().includes(P)||');
replace('reset list', /children:\[resetBossByKey\[me\]\?\.name,/g, 1, () => 'children:[btShown(resetBossByKey[me]),');
replace('reset copy source', /sourceName:resetBossByKey\[me\]\?\.name\?\?""/g, 1, () => 'sourceName:btShown(resetBossByKey[me])??""');
replace('reset paste target', /→ \$\{resetBossByKey\[pasteTarget\]\?\.name\?\?""\}/g, 1, () => '→ ${btShown(resetBossByKey[pasteTarget])??""}');

// The Thai name field is added to both forms by realtime-alerts.js, like the colour picker.
const field = 'name_th:document.getElementById("custom-boss-thai-name")?.value,';
replace('edit form', /Je\.put\(xt\.url\(n\),\{name:d\.name,/g, 1, () => `Je.put(xt.url(n),{name:d.name,${field}`);
replace('add form', /Je\.post\(\$n\.url\(\),\{\.\.\.s\.data,/g, 1, () => `Je.post($n.url(),{...s.data,${field}`);

// A new list identity redraws every cached row in the other language, without a request.
replace('language change', /I=M\.useRef\(new Map\);M\.useEffect\(\(\)=>\{const P=\[\];for\(const Ee of w\)/g, 1,
    () => 'I=M.useRef(new Map);M.useEffect(()=>{const P=()=>{a([...w]);u([...b])};window.addEventListener("tracker:languagechange",P);return()=>window.removeEventListener("tracker:languagechange",P)},[w,b]),M.useEffect(()=>{const P=[];for(const Ee of w)');

source = `${source.replace(/\s+$/, '')}\nfunction btShown(b,l){const n=window.BossTrackerNames;return b&&n?l?n.display(b,l):n.shown(b):b?.name}\n`;
fs.writeFileSync(bundlePath, source);
console.log(`Boss names follow the language in ${bundleName}`);
