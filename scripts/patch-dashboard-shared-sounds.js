'use strict';

// Announcements play the sound Admin picked for everyone (settings.sharedSounds, owner's rule
// 2026-11-30): window.BossTrackerSharedSounds.announcement(urgent) in public/js/realtime-alerts.js
// returns its path, or null for the usual clip (call.mp3 when urgent, notification.mp3 otherwise).
// Volume and mute stay per device: the dashboard's own mute flag and volume still apply. Narrow,
// repeatable string patch of the checked-in bundle (no React source in this repo).
const fs = require('node:fs');
const path = require('node:path');

const assetsDir = path.join(__dirname, '../public/build/assets');
const bundleName = fs.readdirSync(assetsDir).find(name => /^dashboard-.*\.js$/.test(name));
if (!bundleName) throw new Error('dashboard bundle not found');
const bundlePath = path.join(assetsDir, bundleName);
let source = fs.readFileSync(bundlePath, 'utf8');

if (source.includes('BossTrackerSharedSounds')) {
    console.log('Shared sounds patch already applied');
    process.exit(0);
}

const from = 'const Hc=M.useCallback(P=>{const X=P?Bc.current:Uc.current;q||!X||(X.volume=te,X.currentTime=0,X.play().catch(()=>{}))},[q,te])';
const to = 'const Hc=M.useCallback(P=>{const sv=window.BossTrackerSharedSounds?.announcement?.(P),X=sv?new Audio(sv):P?Bc.current:Uc.current;q||!X||(X.volume=te,X.currentTime=0,X.play().catch(()=>{}))},[q,te])';
const count = source.split(from).length - 1;
if (count !== 1) throw new Error(`Expected 1 announcement player, found ${count}`);
source = source.replace(from, to);

fs.writeFileSync(bundlePath, source);
console.log(`Shared sounds patch applied to ${bundleName}`);
