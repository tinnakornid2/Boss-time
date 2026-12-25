'use strict';

// Narrow, repeatable string patch of the checked-in bundle (no React source in this repo):
//  - the event forms send the picked colour with the event, like the boss forms, and tell
//    realtime-alerts.js which event they edit (by ID, never by name);
//  - the unused /analytics/heartbeat request (every minute, even in hidden tabs) is gone;
//  - "force reload" is followed in one place only (processPollData in realtime-alerts.js);
//  - the text of an announcement is marked as typed, so the timezone display leaves its times alone.
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('function btEvent(')) {
    console.log('Colour and polling patch already applied');
    process.exit(0);
}

function replace(label, text, replacement) {
    const count = source.split(text).length - 1;
    if (count !== 1) throw new Error(`${label}: expected 1, found ${count}`);
    source = source.replace(text, () => replacement);
}

const picked = 'color:document.getElementById("custom-event-selected-color-val")?.value';
replace('edit event series', '{name:i,location:r,event_time:a,occurs_on:u}', `{name:i,location:r,event_time:a,occurs_on:u,${picked}}`);
replace('edit today only', '{edit_occurrence:!0,occurrence_time:h,occurrence_name:p}', `{edit_occurrence:!0,occurrence_time:h,occurrence_name:p,${picked}}`);
replace('edit event form', 'c.jsxs("form",{onSubmit:S,className:"flex flex-col gap-3",children:[e==="series"?', 'c.jsxs("form",{onSubmit:S,"data-event-id":t.id,className:"flex flex-col gap-3",children:[e==="series"?');
replace('settings edit', 'auto_done_minutes:L.auto_done_minutes??10})', 'auto_done_minutes:L.auto_done_minutes??10,color:L.color??""})');
replace('settings name field', 'c.jsx(Ut,{id:"event-name",value:s.name,', 'c.jsx(Ut,{id:"event-name","data-event-id":o??"","data-color":s.color??"",value:s.name,');
replace('settings save', 'Je.put(`/events/${o}`,s,L);return}Je.post("/events",s,L)', 'Je.put(`/events/${o}`,btEvent(s,o),L);return}Je.post("/events",btEvent(s,o),L)');
replace('force reload', 'Ja.current===null?Ja.current=X.forceReloadAt:X.forceReloadAt&&X.forceReloadAt!==Ja.current&&window.location.reload()', '');

replace('announcement text', 'c.jsx("p",{className:`min-w-0 flex-1 text-[11px] leading-tight font-semibold ${He.urgent?', 'c.jsx("p",{"data-typed":"",className:`min-w-0 flex-1 text-[11px] leading-tight font-semibold ${He.urgent?');
replace('private message text', 'c.jsxs("p",{className:"min-w-0 flex-1 text-[11px] leading-tight font-semibold text-violet-200",', 'c.jsxs("p",{"data-typed":"",className:"min-w-0 flex-1 text-[11px] leading-tight font-semibold text-violet-200",');

const start = source.indexOf('M.useEffect(()=>{const P=()=>{const Ee=(()=>{try{return localStorage.getItem("dashboard.nickname")');
const end = source.indexOf('[yt,te,bt,me,nt,q,Mt,le,ye,Xe,Wt,tt,_e,Ae,Ce,N,$,We,_t]),', start);
if (start < 0 || end < 0 || !source.slice(start, end).includes('"/analytics/heartbeat"') || end - start > 1200) throw new Error('heartbeat: not found');
source = source.slice(0, start) + source.slice(end + '[yt,te,bt,me,nt,q,Mt,le,ye,Xe,Wt,tt,_e,Ae,Ce,N,$,We,_t]),'.length);

source = `${source.replace(/\s+$/, '')}\nfunction btEvent(s,o){const v=document.getElementById("settings-event-color-val");return{...s,color:v&&v.dataset.for===String(o??"new")?v.value:s.color}}\n`;
fs.writeFileSync(bundlePath, source);
console.log(`Event colours, reload and heartbeat patched in ${bundleName}`);
