'use strict';

// A rift row at NOW counts down like the game, one phase at a time (owner's rule):
//   lobby opens  -> "LOBBY · 04:59"    / "ล็อบบี้ 04:59"          until play starts (lobby_min)
//   play         -> "NOW · 00:59:59"   / "เวลาที่เหลือ 00:59:59"  until play ends   (run_min)
//   players out  -> "CLOSING · 00:56"  / "เวลารอสิ้นสุด 00:56"    until the close   (closing_min)
// The Thai labels are the game's own words (dashboard TH switch).
// Each phase counts its own time; they are not added together. Row renders pass riftTimes
// [start, end, close] (from rift_start_at / rift_end_at / rift_close_at, set by the server's
// projection); the shared one-second ticker (local only, no Firebase) picks the phase. The label
// is used only while the row is at NOW, so other rows are unchanged. Narrow, repeatable string
// patch of the checked-in bundle, applied after patch-dashboard-rift-close.js.
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('function ucRift(')) {
    console.log('Rift phase countdown patch already applied');
    process.exit(0);
}
if (!source.includes('riftCloseMs')) throw new Error('Run patch-dashboard-rift-close.js first');

function replaceOnce(from, to) {
    const count = source.split(from).length - 1;
    if (count !== 1) throw new Error(`Expected 1 match, found ${count}: ${from.slice(0, 80)}`);
    source = source.replace(from, to);
}
function replaceAll(pattern, to, expected) {
    let count = 0;
    source = source.replace(pattern, (...args) => { count++; return typeof to === 'function' ? to(...args) : to; });
    if (count !== expected) throw new Error(`Expected ${expected} matches, found ${count}: ${pattern}`);
}

// 1. The NOW label: an array [start, end, close] counts the current phase; `true` (old flag)
//    keeps counting to the target as before; nothing left -> plain NOW.
replaceOnce(
    'function uc(t,e,n,i,z){if(e){if(z&&t!==null&&t>i){const q=t-i,qh=Math.floor(q/36e5),qm=Math.floor(q%36e5/6e4),qs=Math.floor(q%6e4/1e3);return{label:`NOW · ${qh>0?qh+"h ":""}${String(qm).padStart(2,"0")}m ${String(qs).padStart(2,"0")}s`,overdue:!0,warning:!1}}return{label:"NOW",overdue:!0,warning:!1}}',
    // Game wording and digits: play "เวลาที่เหลือ 00:59:59", closing "เวลารอสิ้นสุด 00:56" (Thai);
    // English keeps NOW for play. A pinned rift without phase times (old flag) counts to its target.
    'function ucRift(z,t,i){if(!z)return null;const a=Array.isArray(z)?z:t!==null?[0,t,t]:null;if(!a)return null;let th=!1;try{th=localStorage.getItem("tracker_lang")==="th"}catch(x){}const p=n=>String(n).padStart(2,"0"),ms=q=>`${p(Math.floor(q/6e4))}:${p(Math.floor(q%6e4/1e3))}`,hms=q=>`${p(Math.floor(q/36e5))}:${p(Math.floor(q%36e5/6e4))}:${p(Math.floor(q%6e4/1e3))}`;if(a[0]>i)return th?`ล็อบบี้ ${ms(a[0]-i)}`:`LOBBY · ${ms(a[0]-i)}`;if(a[1]>i)return th?`เวลาที่เหลือ ${hms(a[1]-i)}`:`NOW · ${hms(a[1]-i)}`;if(a[2]>i)return th?`เวลารอสิ้นสุด ${ms(a[2]-i)}`:`CLOSING · ${ms(a[2]-i)}`;return null}' +
    'function uc(t,e,n,i,z){if(e){const rp=ucRift(z,t,i);return{label:rp||"NOW",overdue:!0,warning:!1}}'
);

// 2. The countdown takes the phase times when the row has them.
replaceAll(/untilClose:!!e\.riftCloseMs,/g, 'untilClose:e.riftTimes||!!e.riftCloseMs,', 4);

// 3. Every row render passes the run's phase times.
replaceAll(/riftCloseMs:(\w+)\.kind==="rift"&&\1\.pinned_alive&&\1\.rift_close_at\?Date\.parse\(\1\.rift_close_at\):0,/g,
    (m, item) => `${m}riftTimes:${item}.kind==="rift"&&${item}.rift_start_at&&${item}.rift_end_at&&${item}.rift_close_at?[Date.parse(${item}.rift_start_at),Date.parse(${item}.rift_end_at),Date.parse(${item}.rift_close_at)]:0,`, 5);

fs.writeFileSync(bundlePath, source);
console.log(`Rift phase countdown added to ${bundleName}`);
