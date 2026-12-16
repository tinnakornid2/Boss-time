'use strict';

// Two announcement fixes in the checked-in bundle (no React source in this repo):
//  - the same text sent again as urgent (or back to normal) kept the old banner colour, because the
//    banner was only replaced when the text changed;
//  - an announcement already heard while the tab was in the background is not played again on return
//    (window.BossTrackerSharedSounds.alreadyHeard in public/js/realtime-alerts.js).
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

const patches = [
    ['banner', 'Ee!==X&&Et(A?{message:A.message', '(Ee!==X||(P?.urgent??!1)!==(A?.urgent??!1))&&Et(A?{message:A.message'],
    ['resent sound', 'pt&&pt!==Be&&Ee===X&&Hc(A?.urgent??!1)', 'pt&&pt!==Be&&Ee===X&&Hc(A?.urgent??!1,pt)'],
    ['new sound', 'Vc.current=X,X&&X!==P&&Hc(He?.urgent??!1)', 'Vc.current=X,X&&X!==P&&Hc(He?.urgent??!1,A?.message===X?A?.resent_at:null)'],
    ['player', 'const Hc=M.useCallback(P=>{const sv=', 'const Hc=M.useCallback((P,at)=>{if(window.BossTrackerSharedSounds?.alreadyHeard?.(at))return;const sv=']
];
const count = text => source.split(text).length - 1;
let changed = false;
for (const [name, from, to] of patches) {
    if (count(to) === 1) continue;
    if (count(from) !== 1) throw new Error(`Expected 1 announcement ${name}, found ${count(from)}`);
    source = source.replace(from, () => to);
    changed = true;
}
if (changed) fs.writeFileSync(bundlePath, source);
console.log(changed ? `Announcement patch applied to ${bundleName}` : 'Announcement patch already applied');
