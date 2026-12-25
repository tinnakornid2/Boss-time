# Boss Tracker Maintenance Contract

Read this file completely before changing the project. This is a production boss timer used by multiple screens at the same time. A visually small change can corrupt timer state, duplicate Firebase usage, or desynchronize users.

## Stable recovery point

- Primary stable release: `stable-v1.3.50`
- Previous recovery releases: `stable-v1.3.49`, `stable-v1.3.48`, `stable-v1.3.47`, `stable-v1.3.46`, `stable-v1.3.45`, `stable-v1.3.44`, `stable-v1.3.43`, `stable-v1.3.34`, `stable-v1.3.30`, `stable-v1.3.29`, `stable-v1.3.28`, `stable-v1.3.27`, `stable-v1.3.26`, `stable-v1.3.25`, `stable-v1.3.24`, `stable-v1.3.23`, `stable-v1.3.22`, and `stable-v1.3.13` (keep unchanged for historical rollback)
- Stable commit is recorded by the annotated Git tag on GitHub.
- Production URL: `https://boss-time-eloni.vercel.app/`
- Firebase RTDB project: `boss-timel2m`
- If a later deployment breaks, restore or redeploy the stable tag. Never replace Firebase data with `server/data/store.json` while restoring code.

## Required boss-time behavior

1. A boss with no recorded kill/spawn time is `Unset` and does nothing.
2. Once a time is recorded, the timer continues until Admin uses Unset or a reset action.
3. At spawn time, the boss moves to the top and displays `NOW` for exactly five minutes.
4. If no new kill time is recorded during those five minutes, use the scheduled spawn as the latest kill time and calculate the next cycle automatically.
5. `Still alive` pins the boss at `NOW` indefinitely until Admin updates it.
6. Do not read or write Firebase every second. One-second countdown rendering must be local and use the server clock offset.
7. Every screen must derive time from the same server time and receive the same Firebase-backed state.
8. Never mutate only the rendered `NOW`, `Spawned`, or `Unset` text in the DOM. React state and `next_spawn` are the single display source.
9. React owns boss row grouping and ordering. Helper scripts may add alert classes but must never move, append, or reorder React-managed table rows.

## Realtime consistency contract

- Firebase is the production source of truth. The bundled `server/data/store.json` is only a local fallback/seed and must never overwrite an existing cloud dataset.
- Every Firebase mutation increments `tracker/meta/dataRevision` atomically in the same write.
- `/poll` returns `dataRevision`, `source`, `stale`, and `serverTime`.
- The browser must reject a poll snapshot older than the highest revision it has already accepted.
- A cold Vercel instance must load Firebase before serving the dashboard. It may retry only during cold start; do not add a database read to each countdown tick or normal poll.
- `recentLiveEvents` is bounded. Do not replace it with unbounded history or rely only on a single overwritable event.
- Use boss IDs for identity. Do not identify a boss only by visible name/location text.
- Firebase health must not rely only on one Vercel instance's `.info/connected` value. Count a recent successful RTDB operation as healthy, distinguish connecting/stale/quota/configuration states, and require three consecutive generic failures before showing Offline.
- Never expose raw Firebase error messages or credential details through the health endpoint or status UI.
- Passwords must survive deploys. Until an instance has loaded the cloud snapshot its cache is the bundled `store.json` (old passwords and timers), so on Vercel: refuse every write with 503, refuse logins with a "server is starting" message, and never call `updateSettings` from that cache.
- Settings writes are per key (`syncSettingsUpdates`); never write the whole `settings` object.
- A change is a success only when Firebase confirmed it: every mutation in `server/db.js` goes through `confirmSaved`, `editLists` or `editGuestPasses`, which put the cache back and throw (answered as 503 by the error handler at the end of `server/server.js`). A write returns `true` = confirmed, `false` = refused (`CLOUD_WRITE_FAILED`, "not saved") or `null` = no answer in 8 seconds (`CLOUD_WRITE_UNKNOWN`): it can still arrive, so never call that one "not saved". Every refusal carries a `message` people can read: the dashboard (Inertia) shows it in a pop-up (`sendMessagePage`), where plain JSON would appear as raw text.
- Adding or deleting a boss and every event change run through `editLists` → `firebase.transactionTracker` on the current cloud data, never by writing the cached list back. A change to existing bosses (`updateBoss`, `batchUpdateBosses`) writes only the changed fields (`bosses/<index>/<field>`), never the whole boss: an instance that slept would put its old copy of the other fields back. Before each change the server makes one empty read (`firebase.roundTrip`) so an instance that was asleep catches up; never do that for reads or polls.
- Several Vercel instances run at once, and an idle one is frozen: it hears nothing of the others until it asks Firebase something. So a read never writes: a double-click alert that ran out is worked out when it is read (`withoutExpiredAlert`), never cleared by a write. `test/two-servers.test.js` runs two real instances on one fake database; every new kind of write needs a case there.
- `tracker/meta/lastBossId` and `lastEventId` keep the highest ID ever used, so a new boss or event never takes the ID of a deleted one (reset delays, alerts and logs are kept by ID).
- Guest passes (`settings.temporaryPasswords`) are made, deleted and counted through `editGuestPasses`, on the current cloud list, never from the cached one; only deleting a game server drops its passes together with it, right after the catch-up. A login password this instance does not know is looked up in Firebase once before it is refused.
- Force reload is the setting `forceReloadAt`, the same on every instance. Each page and the HUD reloads itself once, when the order is newer than its own opening by the server clock.
- A full Firebase snapshot without a key means the list is empty (Firebase stores no empty lists).
- Seed Firebase only when its root is confirmed `null` (`seedFullStoreIfEmpty`, a transaction). A read error is not an empty database: `fetchOnce` throws and nothing is written.

## Roles and settings

- Admin: sees every game server; may update/unset/reset boss times, maintain bosses/events, and send double-click member alerts.
- Member: view-only for shared boss/event data and shared alerts. A server's own Member password shows only that server. Member must not mutate boss/event data and must not send double-click alerts.
- Member may freely increase/decrease volume, mute/unmute, choose alert sounds, and change all Display/Audio preferences on their own device.
- Enforce permissions on server routes with `requireAdmin`; hiding a button is not security.
- Display and Audio settings are local per browser/device and must remain available to both Admin and Member. Do not sync these preferences into shared Firebase settings.
- Exception (owner's rule 2026-11-30): Admin picks one sound that **every screen** plays for (a) a special (rift) boss's alert before spawn (`boss.alert_sound`, `PUT /bosses/:id/sound`, rift bosses only), (b) announcements, urgent announcements and the double-click alert (`settings.sharedSounds` `{announcement, urgent, double_click}`, `PUT /settings/shared-sounds`, one settings key, sent on `/poll` and the page props; the dashboard's announcement player reads it via `scripts/patch-dashboard-shared-sounds.js`). Normal and invasion bosses always use each device's own Audio settings. null = the usual sound / the device's choice. Volume, mute and muting a boss stay per device. Both are written only when Admin saves a different sound. The rift sound is set in the rift edit dialog; the shared sounds sit at the end of Settings → Audio, shown to Admin only (`scripts/patch-dashboard-shared-sounds-tab.js` adds an Admin-only `#shared-sounds-mount`, filled by `public/js/rift-panel.js`). The Google Sheets mirror has no column for `alert_sound`.
- Shared settings are limited to data that is intentionally global, such as announcements and server-wide labels.

## Audio and alert behavior

- Browsers require a user interaction before audio can play. Preserve the audio-unlock control and first-interaction handling.
- Alert before spawn, spawn sound, double-click alert, flash, and message must be driven from the same boss/event update.
- Admin double-clicking a boss name toggles the shared pre-spawn alert. When enabled, it flashes for at most five minutes; double-clicking again clears it immediately, and reloading must not replay the same alert sound.
- Any action that starts, restarts, advances, unsets, or resets a boss timer must clear `pre_spawned`, `pre_spawn_expires_at`, and `alerted_by` in the same boss update. This stops flashing immediately on every screen without adding timer-based Firebase traffic.
- Keep sound queuing and event deduplication so rapid updates do not lose or duplicate sounds.
- Owner's rule 2026-12-16: bosses and events whose spawn times are within 1 minute of each other play each sound once (`playSpawnSound`, compared by spawn time from the one that sounded). "Soon" and "spawned" are separate rounds, and a special boss's own sound is always its own round. Messages are never grouped. Double-click, PURPLE and announcement sounds are never held back.
- A Member can receive alerts but cannot initiate shared alerts.
- A poll snapshot is the whole list: a boss or event missing from it (deleted, done or skipped today) is dropped from the page at once, so it never alerts at its old time.
- Live events are judged fresh by the server clock, never the device clock.
- Background tabs do not poll. Admin changes that carry no boss (delete, event edit/skip, resets, log import, invasion switch) add a `data_changed` live event, and announcements an `announcement` one (`urgent`, `resent_at`, `server_id`), in the same atomic write as the change. A hidden tab then reads `/poll` once, or plays the announcement sound. It works out a boss's next cycles itself (`currentCycle`, the rules of `calculateBossAutoAdvance`) and reads `/poll` once after Thai midnight for the new day's events. A broken live line is opened again after 5 s, 15 s, 1 min, then every 5 min, and at once when the network is back or the page is hidden; only while it is down does a hidden page ask `/live-event`, every 30 s. Never put a message or other private text in a live event: `tracker/liveEvent` is publicly readable. Timer writes add no such event.
- Rift phone alert: the "spawned" push follows the moment PURPLE reported the run (`rift_hook_at`), so "PURPLE late by (sec)" cannot make it miss the tick window; the time shown stays the lobby time.

## Events

- An event is listed from its day's midnight, or 60 minutes before the start when that is still the day before (`EVENT_LEAD_MS`, as long as the longest phone alert), until its auto-done time, also past midnight. Auto-done `0` is off, as the form says: the event stays until its day ends or Admin marks it.
- "Done" and "skip" count for the day the event is listed with (`db.eventDate`), never for the next one, even when the click comes after the event ended.

## Firebase quota and data safety

- Countdown updates are local only; no per-second Firebase access.
- Prefer narrow multipath updates for changed boss array positions.
- The current delete operation rewrites the full bosses array because deletion shifts array indexes. Migrating to ID-keyed objects requires a planned, reversible data migration.
- Do not edit, commit, reset, seed, or restore `server/data/store.json` unless the owner explicitly asks to change production data.
- Do not commit Firebase service-account credentials, passwords, session secrets, exported user data, or backups containing secrets.
- Firebase rules must remain version-controlled once added. Member access must be read-only and Admin writes must be validated.
- Rules live in `database.rules.json` (deploy with the Firebase console or `firebase deploy --only database`). Clients may only read `tracker/liveEvent`; everything else goes through the server's Admin SDK.
- The Firebase service account comes only from the `FIREBASE_SERVICE_ACCOUNT` env var (Vercel, Sensitive). `server/cloud-credentials.js` and key files are gitignored and must never be committed.

## Authentication contract

- All dashboard and data endpoints require login.
- Sessions are signed, HttpOnly, Secure in production, SameSite=Lax, and persist for 30 days.
- Session signing material must be stable across Vercel instances. Never include app version, random startup values, or instance-specific values in the signing key.
- Passwords use scrypt hashes. Never document or log real passwords.
- `POST /login` is the only login and `POST /api/settings/passwords` (Admin) the only way to change the Admin or main Member password. The old `/api/auth` routes were removed because a Member could change the Admin password there; never bring them back.
- Every login password is different (Admin, Member, each server's Member, guest passes; `passwordInUse`), because the login finds the role from the password alone.
- A settings reply goes through `withoutSecrets`: no password, hash, token or webhook at any depth, not even to Admin.
- The login password field must submit with Enter as well as the button.

## Change procedure

Before editing:

1. Check `git status`; preserve unrelated and user-owned changes, especially `server/data/store.json`.
2. Read the affected route, `server/db.js`, `server/firebase.js`, and `public/js/realtime-alerts.js` when changing timer/realtime behavior.
3. Confirm the change does not violate the contracts above or increase Firebase reads/writes on a timer.

Before production deployment:

> CRITICAL DEPLOYMENT GATE: This section is mandatory. Stop the deployment if any check fails.
>
> 🛑 IRONCLAD RULE — EXPLICIT USER PERMISSION REQUIRED:
> NEVER deploy to production, push to main, or trigger a release without EXPLICIT, UNAMBIGUOUS permission from the user in the current chat turn (e.g. user expressly types "deploy" or "อนุญาตให้ deploy"). Asking "Ready to deploy?" and receiving any general or ambiguous reply is NOT permission. You MUST halt immediately after tests pass and await explicit deployment authorization.
>
> Preserve `server/data/store.json` byte-for-byte around tests, verify its SHA-256 before/after, and never include it in staged or deployed files.

1. Run syntax checks for changed JavaScript files.
2. Run `npm test`; the Unset, five-minute NOW, Still Alive, and catch-up tests must pass. `npm test` (`scripts/run-tests.js`) runs against a temp copy of `store.json` with `BOSS_TRACKER_OFFLINE=1`, so it never touches user data or a real database. A test that loads a server module requires `./helpers/isolated-data` (or `two-servers`) first; `test/test-isolation.test.js` checks it.
3. Review the staged file list and exclude `server/data/store.json` and secrets.
4. Obtain explicit user permission to deploy. Do NOT deploy without this confirmation.
5. Deploy through GitHub/Vercel and verify the production version, authentication boundary, Firebase readiness, browser console, and relevant user flow.
6. For risky timer/data changes, create and validate a preview first. Keep every existing `stable-v*` tag unchanged; use the primary stable release listed at the top of this file as the recovery point.

## Parallel Google Sheets Mirror & Failover

- Parallel mirroring: Every boss/event/settings mutation is asynchronously mirrored to Google Sheets via `server/google-sheets.js` and `google_apps_script/Code.gs`.
- A field that must survive an outage needs its place in `Code.gs` four times: the header, the full sync, the single row and `readFullStore`; add it as the last column, and the owner has to deploy the script again. A double-click alert is never restored from the sheet, which does not know when it ends.
- Zero Countdown Traffic: Never mirror countdown ticks or second-level loops to Google Sheets.
- Auto-Failover: If Firebase suffers quota exhaustion or service outage, `db.getActiveSource()` resolves to `'google-sheets'`, and the backend dynamically serves/fetches store snapshots from Google Sheets.
- View-only: while an instance runs from the Google Sheets copy every change is refused (`BACKUP_READ_ONLY`) and only devices already logged in can view; the sheet holds `sessionChecks` (fingerprints), never password hashes. An instance that starts during an outage knows the sheet only from the Vercel variables `GOOGLE_SCRIPT_WEBAPP_URL` and `GOOGLE_SCRIPT_SECRET_TOKEN`.
- Nothing secret goes to the sheet: `server/private-settings.js` removes passwords, hashes, tokens and webhooks at any depth before mirroring.
- Active Source Indicator: `/poll` returns dynamic `source`. Top-bar badge visually renders `☁️ Firebase Live`, `📊 Google Sheets`, or `💾 Local Mode`.
- PIN Security: Google Sheets configuration in settings requires PIN verification on every Sheets route (verify, save, test, sync). The PIN is stored only as a scrypt hash; set `GOOGLE_SHEETS_PIN_HASH` in Vercel to rotate it. Never document or commit the plaintext PIN.
- Sheets token: never in the repository (it is public). Apps Script reads `SHEETS_SECRET_TOKEN` from Script Properties and refuses every request while it is missing or shorter than 16 characters; the server uses the saved Sheets setting or `GOOGLE_SCRIPT_SECRET_TOKEN`, with no built-in fallback. The settings form never shows the token (blank = keep) and can generate one (🎲). Test connection passes only when `ping` returns `tokenVerified: true`.

## Phone Alerts (Web Push)

- iPhone (iOS 16.4+, Home Screen app only) and Android/desktop browsers receive boss/event alerts through Web Push: `public/manifest.webmanifest`, `public/sw.js` (no fetch handler, no caching), `public/js/push-notifications.js` (🔔 panel + bilingual guide), `server/push.js`, `server/routes/push.js`.
- Timing is computed in memory from the same boss state and auto-advance as the dashboard. A Google Apps Script trigger (`pushTick` in `google_apps_script/Code.gs`) calls `POST /api/push/tick` once a minute with the `x-push-tick-secret` header. The tick reads nothing from Firebase on an instance that stayed awake and never writes Firebase on a timer. An instance that slept (`firebase.hasSlept`) may hold old boss times, so it asks Firebase once first (`db.catchUpAfterSleep`), and so does the midnight snapshot. Without that answer, or before the cloud snapshot is loaded, the reply is 503 and the trigger covers the same minutes again (up to 3); the second time in a row Firebase is down, so alerts and the log go on from the times the instance has. Vercel spreads ticks over several instances, so the alert window must never come from per-instance memory: the trigger sends back the previous tick's `until` as `since` (stored in Script Property `PUSH_TICK_SINCE`), and without it the window is exactly the last 60 seconds.
- Subscriptions and per-device preferences live outside the tracker root at `push/subscriptions` (`push_preview/` on previews, `push_local/` locally). Writes happen only on subscribe/update/remove and bump `tracker/meta/dataRevision` in the same write. They are per device, never part of shared settings.
- Devices are authorized by the password fingerprint they logged in with; a password change or expired guest pass stops their alerts. Any logged-in role may manage its own device; only Admin can trigger the shared admin alert, which is pushed immediately from `POST /bosses/:id/notify`.
- Invasion bosses follow the shared dashboard visibility (`hideInvasionBosses`): while hidden, no invasion alert of any kind is sent. Each device also has its own `invasion` switch, and the 🔔 panel lists invasion bosses separately.
- Admin announcements (`POST /announcement` and `/announcement/resend`) are pushed immediately after they are saved; clearing an announcement sends nothing. Each device can turn announcements off.
- Message format (owner's choice, `buildAlertMessage`): one icon per kind of alert, no location, no boss colours. Boss soon `⏳ Valefar in 5 min` / `Spawns at 10:43`; boss spawned `🔥 Valefar has spawned` / `10:43`; event soon `📅 <name> in 5 min` / `Starts at 20:00`; event started `🎉 <name> has started`; admin double-click `⚡ About to spawn: <name>`; announcement `📢 <text>` / `Announcement`; urgent `⚠️ <text>` / `Urgent`. Several at once put all names in the title (earliest spawn first) and the times in the body joined by ` · `. Invasion bosses use the same icons with the shared dashboard label in front of the name (`K1 Valefar`, `invasionLabel`).
- Short message style; language and boss names follow the dashboard EN/TH switch (default English).
- Required Vercel env (Sensitive): `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `PUSH_TICK_SECRET`. Without them the feature reports disabled and sends nothing.

- Game servers (owner 2026-12-15): an Admin device alerts only for the server page open on it. `routes/push.js` (`followOpenPage`) sets its `servers` to the viewed server whenever the app sends its prefs (every page open; a server switch reloads the page), so it costs no extra write. A Member or guest device alerts only for its login server (`lockPrefs`).
## Temporary Guest Access & Dual Language

- Temporary Guest: Admin can issue time-limited guest access with auto-expiration (`expiresAt`), isolated to Member permissions only with a distinct purple `🎟️ GUEST` badge.
- Dual-Language System: English is default (`en`), toggleable to Thai (`th`) via header button.
- Boss names follow the language (owner 2026-12-24, replaces the old "never translate" rule). `boss.name` stays English and is the only name used for identity, matching, logs and the PURPLE hook. `public/js/boss-names.js` picks the shown text: Admin's `name_th`, then the built-in l2mdb list, then `name`. Never save a Thai name into `boss.name` from the display layer. Event names are never translated.
- `name_th` is written only when Admin saves a different Thai name, and covers every boss with the same name (a server Admin only reaches its own server). `desktop-app/overlay/boss-names.js` must stay an identical copy.
- What people type (boss, event and server names, places, labels, guest passes) is escaped wherever it goes into HTML: `escapeText` in `realtime-alerts.js`, `server.js` and the HUD. A time typed in an announcement is never converted to the selected time zone (`data-typed`).
- Unified Tooltips: Style #1 amber balloon with arrow (`#custom-unified-tooltip`) unifies all interactive tooltips.

## Custom Boss & Event Font Color System

- Per-Boss & Per-Event Font Color: Admin can customize font colors individually via the Edit Boss / Edit Event modal (`🎨 สีตัวอักษรบอส` / `🎨 สีตัวอักษรกิจกรรม`).
- Presets: 22-color palette + Native Color Picker.
- Strict Event Isolation: Boss colors and Invasion colors never bleed into Event rows. Events maintain their distinct identity (`data-event-id`, `data-is-event`) and default cyan-sky gradient unless a custom color is specified.
- Live Realtime Sync: the boss and event forms send the picked colour with the rest of the form (`scripts/patch-dashboard-colors-and-polling.js`), for the item found by ID, never by name. No colour means the default one: never keep a colour on a device, or one set back to default stays old there. `PUT /bosses/:id/color` and `PUT /events/:id/color` change a colour alone. Each save updates Firebase RTDB with an atomic revision bump and mirrors to Google Sheets.
- Client Reconcile: `reconcileBossRows()` and `reconcileEventRows()` automatically apply font colors and glowing text-shadows without reordering React DOM nodes.

## Windows Desktop App, NSIS Installer & Zero-Vercel-Deploy Release

- Windows Installer: `scripts/build-installer.js` compiles native NSIS `BossTracker-Setup.exe` with desktop shortcut icon (`Boss Tracker.lnk`) and Start Menu entry. The uninstaller removes only the files the app put there (`scripts/installed-files.js`), never the whole folder: people install into folders that hold other files.
- Zero Vercel Deploy Rule: When changing desktop app/HUD code, DO NOT deploy Vercel. Release desktop app independently using `npm run release:desktop` (`scripts/release-desktop-app.js`) to GitHub Releases. The release stays a draft until both files are up, because every app looks at the latest release.
- In-App Auto-Update: Polling checks GitHub releases every 20 minutes. Shows update banner in Main Window and glowing golden badge in Mini HUD. User clicking update triggers background download with percentage progress, silent NSIS execution (`/S`), and seamless app restart. A new web version is never announced as an app update, on the web or in the HUD.
- HUD hotkey: a new key is shown only once Windows accepted it; a refused one leaves the working key, on screen and in use.
- Authentication-Gated HUD: Mini HUD (`hudWindow`) remains completely hidden and displays nothing until the user logs in at `mainWindow`. On logout or unauthenticated session, HUD closes immediately.
- Comprehensive Guide: See `docs/DESKTOP_APP_DEVELOPER_GUIDE.md` for full developer onboarding.

## Boss Report & Midnight Log (Admin only)

- `public/js/boss-report.js` holds the report logic for both the browser panel and the server (`require`d by `server/server.js`). The 📋 Report button is shown to Admin only; Member/Guest never get it.
- Report and log are read-only for tracker data: they read the in-memory cache and never write Firebase. Location is hidden by default; boss names follow the panel's own language, except in the midnight log, which always keeps the English name (import matches on it); the panel opens in the dashboard language until EN/TH is picked in the panel itself.
- `POST /api/report/sheets` (requireAdmin) builds the report on the server and has Apps Script (`write_report`) rewrite only the **Boss Report** tab (normal and invasion tables side by side). If Sheets is not connected or the script is outdated, the panel falls back to copy + Ctrl+V.
- Midnight log: `pushTick` in `google_apps_script/Code.gs` calls `invasionLogTick`, which at 00:00–00:59 Thai time after Mon/Wed/Fri fetches `GET /api/report/snapshot` (same `x-push-tick-secret` as the push tick) and appends every boss's kill/spawn time per server with the date to the **Invasion Log** tab, once per night, deleting rows older than 30 days. The main server is saved as `Main` (never its name, so a server move changes nothing); invasion bosses are saved under the badge label (`invasionLabel`) active that night, even while hidden on the dashboard. Hidden columns keep kind, boss ID and full ISO times.
- Admin reads the log through `GET /api/report/log` (requireAdmin) → Apps Script `get_log`, and picks a night from a calendar per server. No timer in the browser.
- After-log reset (owner's rule): only after the scheduled midnight log is saved (never on `runInvasionLogNow`), Apps Script calls `POST /api/report/after-log` (same trigger secret, accepted only Tue/Thu/Sat 00:00–01:59 Thailand time, once per night via `INVASION_RESET_DONE`). It sets `hideInvasionBosses: true` (per-key settings write) and clears invasion bosses' times with the same fields as `/bosses/reset-invasion-kill-times`, through `db.batchUpdateBosses`. Normal bosses are never touched. They stay hidden until Admin shows invasion again. This is the only scheduled Firebase write in the project: at most three nights a week.
- Import: `POST /api/report/log/import` (requireAdmin, confirmed in the browser) puts one night's **invasion-server** times back on the invasion bosses. The server re-reads that night from the log (the browser only names date/loggedAt/server), matches by boss ID (unique name as fallback), never touches main-server bosses, catches passed spawns up with `calculateBossAutoAdvance`, clears `pre_spawned`/`pre_spawn_expires_at`/`alerted_by`, and writes once through `db.batchUpdateBosses`.

## Rift Dungeon Bosses (kind `rift`)

- A rift boss (e.g. Maluk at Maluk's Castle) has no kill. Admin enters the open (start of play) time or the real close time of one run; the other is derived, and if both are given the close time wins. Timeline per boss, editable: lobby `lobby_min` (5) → play `run_min` (60) → closing `closing_min` (1) → next start `cooldown_min` (360) after the real close. It repeats by itself until Admin enters a new time or Unsets.
- Cycle (owner's sheet history 2026-12-02..05): after a run where the boss spawned (an entered time or ✅), the next lobby opens `cooldown_min` after the close (Maluk 7 h 06 min lobby to lobby). After a run where it did not spawn (❌, or nobody marked it), the next lobby is `skip_min` after that run's lobby; Admin sets `skip_min` in the Rift dialog ("Not spawned: next lobby after", default 6 h, owner's choice 2026-12-05), never shorter than one whole run. The game adds a random few to ~30 minutes; Admin corrects those by entering the lobby time. Version 1.3.76–1.3.77 used 7 h 06 for every run: wrong, the 2026-12-05 08:45 lobby came 56 min before it.
- Stored as `kind: 'rift'` + `rift: {lobby_min, run_min, closing_min, cooldown_min, open_at, close_at}` with `next_spawn`/`last_kill_time` null and `is_invasion` false. Logic lives in `public/js/rift-schedule.js` (browser + server).
- `db.getBosses()` projects rifts for every outbound list (/poll, dashboard props, push, report, HUD, API): `next_spawn` = lobby of the run shown, plus `rift_phase` (real phase), `rift_confirmed` and `rift_*_at`. Only a ✅ Spawned run (`rift.confirmed: true`, set by Spawned, cleared by entering a time or Not spawned) is `pinned_alive` (NOW) from its lobby until the real close; its dashboard row reads `NOW · 36m 50s`, counting down to `rift_close_at` (`scripts/patch-dashboard-rift-close.js`, local one-second ticker). A run nobody marked did not spawn (owner 2026-12-08): it never shows NOW and plays no spawned sound; at its lobby time the next run is shown at once. NOW comes only from the PURPLE hook or ✅. Nothing is written on a timer; use `db.getBoss()` (raw) for writes. Auto-advance and maintenance resets skip rifts.
- Spawned / Not spawned (owner's rule, the rift appears only about half the time): `PUT /bosses/:id` with `rift_spawned` keeps the normal timeline from that run's start; `not_spawned` (also the dashboard row button) stores `close_at` = that run's real close (start + play + closing) with `skip: true`; the next lobby is that run's lobby + `skip_min`, and NOW ends at once. Both apply to the run showing NOW, or the one that just closed; Spawned also undoes a mistaken Not spawned. Nothing to mark → 409.
- `PUT /bosses/:id` refuses kill, still alive, spawn adjust and maintenance toggle for a rift (400). It accepts `rift` times/durations, name/location/chance/color, Unset and the double-click alert. Alerts: 5 min before the lobby (sound, Web Push, HUD); at the lobby only for a Spawned run (PURPLE or ✅); none at start or close.
- Admin manages rifts (times, timeline, chance, font color) in the Settings menu **Rift** tab: `scripts/patch-dashboard-rift-tab.js` adds the Admin-only tab with an empty `#rift-settings-mount`, which `public/js/rift-panel.js` fills. The tab is a list like the events list: each rift shows its next lobby (or close + next lobby during a run) and one run length, with ✏️ Edit only (no Unset: the owner found it confusing); "+ Add rift boss" opens the same dialog. The dialog takes the lobby time as HH:MM only (`RiftSchedule.lobbyFromClock` picks the nearest day) and both gaps in hours + minutes (wait after close = `cooldown_min`, Not spawned lobby-to-lobby = `skip_min`), with a live line showing both lobby-to-lobby times. ✅ / ❌ / 🕒 are only on the dashboard boss row (owner's choice 2026-12-04), not in this tab. Dashboard rows get a `data-rift-phase` attribute, and rift rows show ✅ Spawned / ❌ Not spawned / 🕒 Adjust time instead of the kill / still alive / spawn-in buttons (`scripts/patch-dashboard-rift-row.js`, prop `isRift`; clicks call `window.BossTrackerRift.mark`, one request per click). Every time field takes the time the **lobby opens** (what the game shows); `RiftSchedule.openAtFromLobby` adds `lobby_min` before saving, so the stored `open_at` stays the start of play. On a rift row, ⋮ → Edit opens the rift dialog (lobby time, name, chance, lobby/play/closing/wait minutes, color) instead of the generic Edit Boss dialog (`scripts/patch-dashboard-rift-edit.js`); it moves the timer only when the lobby time is changed. A rift row at NOW counts each game phase on its own, like the game: `LOBBY · 04m 59s` until play starts, `NOW · 59m 59s` until play ends, `CLOSING · 59s` until players are removed (`scripts/patch-dashboard-rift-phase.js`, row prop `riftTimes`, the same local one-second ticker). After a spawn the next lobby opens `cooldown_min` after the close; after no spawn it is `skip_min` after the lobby. Google Sheets keeps the rift in a "Rift (JSON)" column (redeploy `Code.gs` to use it).

- Rift boss texts are **English only** (owner's rule 2026-12-06), whatever the dashboard language: the phase countdown `LOBBY · 04:59` / `NOW · 00:59:59` / `CLOSING · 00:56` (dashboard via `scripts/patch-dashboard-rift-english.js`, HUD `riftPhaseLabel(item, now, 'en')`), the ✅ / ❌ / 🕒 tooltips, their confirm and toasts, the 🕒 dialog and the 🌀 "Opened!" toast. The Settings → Rift tab and the ✏️ edit dialog follow the EN/TH switch.

- Edit and 🕒 also take **play time left** in one box that works like the boss time box: `[MM]:[SS]`, the clicked part highlighted, two digits in minutes jump to seconds (owner 2026-12-07). It also accepts (`42`, `42:10`, `0:42:10`; `RiftSchedule.parseRemaining` / `openAtFromRemaining`): start of play = now + time left − `run_min`, saved with `confirmed: true` (counts as opened; `normalizeRift` keeps `confirmed` only when the request sends it with the time). It wins over the lobby time, and a live line shows the lobby and close it gives. Owner's request 2026-12-06.

## Rift Opened Hook (PURPLE notification)

- `POST /api/rift/opened` marks a rift as opened (same as Admin ✅ with the lobby time), for an Android phone or emulator (e.g. MuMu) that forwards the PURPLE app's notification "รอยแยกปราสาทของมัลลุคได้ปรากฏ" with MacroDroid. It sits before the session check and is authenticated only by `RIFT_HOOK_SECRET` (Vercel env, Sensitive) in header `x-rift-hook-secret`; without the env it answers 503.
- Body: `boss_id` (required when there is more than one rift), optional `delay_min` (0–10). The notification comes when the lobby opens (owner, 2026-12-07), so the lobby is the request time to the second, minus the rift's `hook_delay_sec` (Admin field "PURPLE late by (sec)" in the rift dialog, 0–600, default 0) so Admin tunes it without a code change or deploy. A `delay_min` sent by the device overrides it; MacroDroid sends only `boss_id`. The real lobby is 1 minute (`lobby_min: 1`).
- Optional helper, **off by default** (owner's rule 2026-12-06): Admin switches it in Settings → Rift ("Auto-mark from PURPLE notifications"), stored as shared setting `riftHookEnabled` via `PUT /settings/rift-hook` (requireAdmin, one key, unchanged writes nothing) and sent on `/poll`. While off, the hook answers `{ignored: true}` and writes nothing. Manual ✅ / ❌ / 🕒 always work.
- One PURPLE account plays on one server, so Admin picks exactly one (owner 2026-12-15): Settings → Rift → "Server of the PURPLE account", shared setting `riftHookServer` (default `main`), same route with `{server}`. The phone's `boss_id` never changes: `riftHookTarget` maps it to the same rift on the picked server (same ID, then `copied_from`, then a unique name) and never marks another server. Deleting the picked server turns the hook off.
- Settings → Rift → "Copy the secret" (owner 2026-12-15) gives the main Admin `RIFT_HOOK_SECRET` for the Maluk Signal app on another device: `POST /settings/rift-hook/secret` (requireMainAdmin, no-store, only on a click, no Firebase). Never send it in page props, `/poll` or a log.
- The sender is our own Android app "Maluk Signal" (`tools/rift-app`, owner 2026-12-15; MacroDroid's free days expired and it went silent). It runs in MuMu (or any Android 8+ phone with PURPLE), reads notifications only, and calls the hook once per new Maluk notification, with retries for 8 minutes. Notifications delivered within 3 minutes of an Android start or a pause are old ones and are not sent. The owner types the secret in the app; it stays in the app's private storage. Build with `bash tools/rift-app/build.sh` (no Gradle; tools in `D:\android-build-tools`); the APK and the signing key are in `D:\BossTracker-Rift-App`. Never commit the key, and never lose it: updates need the same one.
- The hook also stores `rift_hook_at` (notification) and `rift_hook_lobby_at` on the boss (top-level, not in `rift`). Edit and 🕒 show "📱 PURPLE notified … · lobby …" for 24 hours with a "Use this time" button (the exact day is kept).
- The hook's write is announced as live event `rift_opened` (`db.updateBoss(..., { eventType })`). Every screen answers locally in `realtime-alerts.js`: the same sound as the Admin double-click alert once (owner's choice; fresh events only, muted devices stay silent), a 🌀 "Opened!" toast, and the row flash (`realtime-pre-spawn-flash`) for five minutes from the event, also after a reload. The scheduled spawn sound for that lobby is skipped so it does not double. No timer writes.
- One Firebase write per real opening. The Maluk notification can stay in the phone list, and MacroDroid fires again whenever PURPLE posts anything else (2026-12-07: 13:36, 14:03, 14:41). So any call within half of the shorter lobby-to-lobby gap (about 3 h; never less than 20 min) after the last accepted one (`rift_hook_at`), or after the opened run (`confirmed` + `open_at`), is a repeat and writes nothing, even if Admin has moved the time since. MacroDroid also clears the notification that fired it (action "Clear Notifications · Use Notification Trigger"). A repeat for a run already marked opened within 20 minutes also writes nothing. Clears `pre_spawned`/`pre_spawn_expires_at`/`alerted_by`. Never touches non-rift bosses.
## Game servers (owner 2026-12-14)

- One site, one dashboard per game server. Each server page looks exactly like the old dashboard and shows only that server's bosses (normal, invasion, rift) and events. `server/servers.js` resolves the server per request: header `x-tracker-server`, then `?server=`, then cookie `bt_server`, then main. An unknown or deleted server means main.
- The main server is the existing data (no `server_id`, `settings.serverName`, top-level `invasionLabel`/`invasionColor`/`hideInvasionBosses`) and cannot be deleted. Other servers live in the shared setting `settings.servers` (`{ s2: { name, color, invasionLabel, invasionColor, hideInvasionBosses, order } }`, written as one per-key settings write); their bosses and events carry `server_id`.
- Every server is separate (owner 2026-12-15: "แยกทั้งหมด ตามพาส ... เวลาสร้างเซิฟ ไห้กอปมาทั้งหมดก่อน"): bosses (normal, invasion, rift), events, invasion settings, announcement, Admin-set sounds (`sharedSounds`), maintenance end time, per-boss maintenance delays and maintenance actions all belong to the server being viewed. Adding, editing or deleting a boss changes only that server. Nothing links one server's bosses to another's.
- A new server starts as a full copy of the main server (`db.copyRosterToServer`, run once on `POST /servers`): every boss (Unset; a rift keeps its schedule without the Spawned mark; `copied_from` = the main boss ID, for reference only), every event, each boss's maintenance delay (stored under the copy's `boss_<id>`) and the Admin sounds. Bosses and events go in **one** multipath write (`firebase.syncServerCopy`): as two writes, the first one's realtime echo replaced the cache and the copied events were lost (2026-12-15). Delays are one more write. ⚙ Servers → "Copy events from main" (`POST /servers/:id/copy-events`, requireMainAdmin) adds only the main events a server lacks (same name, time and days = same event), in one write.
- Passwords (owner 2026-12-15: "แอทมินจะต้องมีแถบเซิฟไห้เลือก แต่เมมเบอร์ จะเห็นแค่บอสตัวเอง"): the Admin password sees every server through the server bar and is the only one who adds, edits and deletes servers. Each non-main server may have its own Member password (`settings.servers[id].memberPasswordHash`, scrypt, set in the ⚙ Servers dialog or in Admin → System Passwords while viewing that server; on a non-main page that Member box never writes the main Member password). Logging in with it gives a Member session carrying `server`: `currentServer` ignores the header/query/cookie, `/poll` and the page list only that server, no server bar is drawn, `/api/v1/time-bosses` and live events are filtered, and `guardServerItems` refuses writes to another server's bosses/events. The existing Member password and main-server guest passes are locked to the main server the same way (no server bar; `sessionServer`). Only Admin switches servers. Every login password must be different (`passwordInUse`). Changing a server's Member password or deleting the server ends its sessions and its phones' alerts (fingerprint includes the server). Guest passes belong to the server the Admin is viewing when making them (`server_id`) and are deleted with the server. Phone alerts: a Member or guest device follows only its own server (`lockedServer`/`recordPrefs`, applied when sending too); only Admin picks servers in the 🔔 panel, and a non-main server's name is put in front so the same boss on two servers is never confused. Announcements are per server on the page and on phones.
- Display, Audio and Invasion tabs are per server on each device: device settings for a non-main server live in localStorage `dashboard.<key>@<server>` (`server-switcher.js`, loaded as the first script; a server's first read starts from main's value). Sheets connection, backups, force reload and the midnight log stay site-wide (`requireMainAdmin`, which refuses any server-locked session).
- Each server has its own invasion show/hide, label and colour; changing one never touches another. Resets and maintenance actions apply to the server being viewed. The after-log reset hides and clears invasion on every server.
- `public/js/server-switcher.js` (outside the React root) draws the server bar, remembers each device's choice (cookie + localStorage), adds the `x-tracker-server` header to the page's own requests, and gives Admin the add/edit/delete dialog (`POST /servers`, `PUT /servers/:id`, `DELETE /servers/:id`, requireMainAdmin). Deleting a server deletes its bosses and events after a browser confirm.
- Web sounds follow the page being viewed: realtime-alerts ignores live events of other servers. Phone push: each device picks servers in the 🔔 panel (`prefs.servers`, default main only); a non-main server's name is put in front (`⏳ Eloni 2 Valefar in 5 min`, invasion `Eloni 2 K1 Valefar`). Announcements and the admin double-click alert go only to devices following that server (another server's announcement starts with `<name>: `).
- The Midnight Invasion Log saves other servers under their name (normal) and `<name> <label>` (invasion). The Sheets mirror has a Server column on Bosses and Events, so Code.gs must be redeployed. The desktop Mini HUD shows the main server only.

## Files that define the system

- `server/server.js`: authentication, roles, routes, dashboard data, cold-start handling.
- `server/db.js`: cache, boss/event logic, five-minute NOW auto-advance, active data source resolution.
- `server/firebase.js`: Firebase initialization and atomic revisioned writes.
- `server/google-sheets.js`: parallel database adapter, async queue, and failover fetcher.
- `google_apps_script/Code.gs`: Google Apps Script Web App implementation.
- `public/js/realtime-alerts.js`: client revision guard, clock offset, audio, tooltips, and dynamic language switcher.
- `desktop-app/main.js`: Electron main process, Administrator elevation, window orchestration, and auto-update downloader.
- `desktop-app/overlay/`: frameless, transparent Mini Game HUD overlay.
- `scripts/build-installer.js` & `scripts/release-desktop-app.js`: NSIS installer builder and desktop release pipeline.
- `docs/HANDOVER_DEVELOPER_GUIDE.md` & `docs/DESKTOP_APP_DEVELOPER_GUIDE.md`: architecture handover guides.
- `test/boss-timer.test.js` & `test/parallel-sheets-and-guest.test.js`: regression and behavioral test suites.
- `server/data/store.json`: user-owned local data; never treat it as current production truth.

If the requested change conflicts with this document, stop and ask the owner before implementing it.
