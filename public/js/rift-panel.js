// Rift dungeon panel (Admin only), shown in the Settings menu "Rift" tab
// (scripts/patch-dashboard-rift-tab.js renders an empty #rift-settings-mount there).
// Adds and edits rift bosses (kind "rift"), takes the open or real close time of a run and the
// font color. Everything goes through the Admin routes (POST /bosses, PUT /bosses/:id); this file
// never touches Firebase and has no timer. Dashboard rows only get a data-rift-phase attribute
// (no text, no reordering): React owns the rows.
(function (root) {
    'use strict';
    if (typeof document === 'undefined') return;
    const RS = root.RiftSchedule;
    if (!RS) return;

    const STR = {
        en: {
            title: 'Rift dungeons', add: 'Add rift boss', name: 'Boss name', name_th: 'Thai name (optional)',
            location: 'Rift name', chance: 'Chance %', lobby: 'Lobby (min)', run: 'Play (min)', closing: 'Closing (min)', hook_delay: 'PURPLE late by (sec)', hook_delay_hint: 'How many seconds after the lobby opens the PURPLE notification comes. 0 = on time.',
            cooldown: 'Wait after close (min)', create: 'Add', save: 'Save', open_time: 'Lobby opens',
            close_time: 'Close (players removed)', time_hint: 'Enter the time the lobby opens, as shown in the game, or the time players are removed from the dungeon. If you enter both, the close time is used.',
            sound: 'Alert sound for this boss (every screen)', sound_default: 'Each device\'s own choice (default)', play: 'Play sound',
            sound_hint: 'Everyone hears this before the rift opens. Each device can still change volume or mute.',
            shared_title: 'Sounds everyone hears', shared_hint: 'Every screen plays these. Normal and invasion bosses keep each device\'s own sound. Volume and mute stay per device.',
            shared_announcement: 'Announcement', shared_urgent: 'Urgent announcement', shared_double_click: 'Double-click alert',
            shared_announcement_default: 'Usual sound (Notification)', shared_urgent_default: 'Usual sound (Call)', shared_double_click_default: 'Each device\'s own choice',
            edit_title: '✏️ Edit rift', edit_time_hint: 'Lobby opens: change it only to move the timer. Left as it is, the current run stays.',
            set_time: 'Save time', unset: 'Unset', none: 'No rift bosses yet.', loading: 'Loading…', failed: 'Could not load. Try again.',
            saved: 'Saved', error: 'Not saved', unset_confirm: 'Unset {name}? Its timer stops on every screen.',
            phase_LOBBY: 'Lobby', phase_OPEN: 'Open', phase_CLOSING: 'Closing', phase_CLOSED: 'Closed', phase_null: 'Unset',
            next: 'Start {start} · close {close}', durations: 'Name, chance and timeline', color: 'Font color', custom: 'Custom',
            spawned: '✅ Opened', not_spawned: '❌ Not opened', adjust: '🕒 Adjust time', mark_hint: 'For the run showing NOW (or the one that just closed). Opened: NOW stays with a countdown to the close. Not opened or no press: the next lobby uses the Not opened gap set in Edit.',
            not_spawned_confirm: '{name} did not open? The next start moves to {time}.',
            row_not_spawned_confirm: 'Did this dungeon NOT open? The next lobby uses the Not opened gap (set in Settings → Rift → Edit).',
            row_saved: 'Saved · next start {time}', row_nothing: 'No run to mark right now', cancel: 'Cancel', adjust_title: '🕒 Adjust time',
            add_btn: '+ Add rift boss', add_title: '➕ Add rift boss', edit_btn: '✏️ Edit', next_lobby: 'Next lobby {time}', closes: 'Closes {time}', unset_state: 'Unset · no time yet',
            wait: 'Wait after close', hours: 'h', minutes: 'min', cycle: 'One run = {time}', minutes_unit: 'min', cycle_both: 'Lobby to lobby · opened {spawned} · not opened {skipped}', wait_hint: 'When the dungeon opened: from the close until the next lobby opens.', skip_gap: 'Not opened: next lobby after', skip_hint: 'When the dungeon did not open (❌ or no press): from that lobby time to the next lobby. Adjust it to what the game shows.',
            lobby_clock: 'Lobby opens (time)', lobby_clock_hint: 'Type the lobby time shown in the game (HH:MM). The nearest day is picked for you. Leave it as it is to keep the current run.',
            add_clock_hint: 'Optional: the time a lobby opened or will open (HH:MM). Leave empty and set it later with 🕒 on the boss row.',
            marks_hint: 'Use ✅ Opened / ❌ Not opened / 🕒 Adjust time on the boss row in the dashboard.',
            hook_seen: '📱 PURPLE notified {notified} · lobby {lobby}', hook_use: 'Use this time',
            remaining: 'Play time left (in game)', remaining_preview: '→ lobby {lobby} · close {close} (counts as opened)', remaining_bad: 'Up to the play time (e.g. 42:10)',
            hook_title: 'Auto-mark from PURPLE notifications', hook_on: 'On', hook_off: 'Off', hook_server: 'Server of the PURPLE account', hook_server_hint: 'Only this server is marked. Other servers are never touched. Nothing to change on the phone.', hook_server_missing: 'Choose a server', hook_secret: 'Copy the secret', hook_secret_hint: 'For the Maluk Signal app on another device: paste it there. Do not share it.', hook_secret_copied: 'Copied. Paste it in Maluk Signal.', hook_secret_manual: 'Press and hold to copy:', hook_hint: 'Optional. When on, an Android emulator that sees the PURPLE notification «Maluk rift has appeared» marks the rift ✅ Opened by itself (lobby = 1 min before the notification). Off: those signals are ignored. You can always press ✅ / ❌ / 🕒 yourself.'
        },
        th: {
            title: 'ดันเจี้ยนริฟท์', add: 'เพิ่มบอสริฟท์', name: 'ชื่อบอส', name_th: 'ชื่อไทย (ไม่บังคับ)',
            location: 'ชื่อริฟท์', chance: 'โอกาส %', lobby: 'ล็อบบี้ (นาที)', run: 'เวลาเล่น (นาที)', closing: 'ปิดตัว (นาที)', hook_delay: 'PURPLE แจ้งช้า (วินาที)', hook_delay_hint: 'แจ้งเตือน PURPLE มาช้ากว่าล็อบบี้เปิดกี่วินาที 0 = ตรงเวลา',
            cooldown: 'รอหลังปิด (นาที)', create: 'เพิ่ม', save: 'บันทึก', open_time: 'เวลาเปิดล็อบบี้',
            close_time: 'เวลาปิด (ตัวละครออกจากดัน)', time_hint: 'ใส่เวลาที่ล็อบบี้เปิดตามในเกม หรือเวลาที่ตัวละครถูกส่งออกจากดัน ใส่อย่างเดียวพอ ถ้าใส่ทั้งสองจะใช้เวลาปิด',
            sound: 'เสียงเตือนบอสตัวนี้ (ทุกหน้าจอ)', sound_default: 'ตามที่แต่ละเครื่องเลือก (ค่าเริ่มต้น)', play: 'ฟังเสียง',
            sound_hint: 'ทุกคนได้ยินเสียงนี้ก่อนริฟท์เปิด แต่ละเครื่องยังปรับระดับเสียงหรือปิดเสียงได้เอง',
            shared_title: 'เสียงที่ทุกคนได้ยินเหมือนกัน', shared_hint: 'ทุกหน้าจอเล่นเสียงนี้ ส่วนบอสปกติและบอสอินเวชั่นใช้เสียงของแต่ละเครื่อง ระดับเสียงและการปิดเสียงยังเป็นของแต่ละเครื่อง',
            shared_announcement: 'ประกาศ', shared_urgent: 'ประกาศด่วน', shared_double_click: 'ดับเบิลคลิกแจ้งเตือน',
            shared_announcement_default: 'เสียงปกติ (Notification)', shared_urgent_default: 'เสียงปกติ (Call)', shared_double_click_default: 'ตามที่แต่ละเครื่องเลือก',
            edit_title: '✏️ แก้ไขริฟท์', edit_time_hint: 'เวลาเปิดล็อบบี้: แก้เฉพาะเมื่อต้องการเลื่อนเวลา ถ้าไม่แก้ รอบปัจจุบันคงเดิม',
            set_time: 'บันทึกเวลา', unset: 'Unset', none: 'ยังไม่มีบอสริฟท์', loading: 'กำลังโหลด…', failed: 'โหลดไม่สำเร็จ ลองใหม่',
            saved: 'บันทึกแล้ว', error: 'บันทึกไม่สำเร็จ', unset_confirm: 'Unset {name}? ตัวจับเวลาจะหยุดทุกหน้าจอ',
            phase_LOBBY: 'ล็อบบี้', phase_OPEN: 'เปิดอยู่', phase_CLOSING: 'กำลังปิด', phase_CLOSED: 'ปิดอยู่', phase_null: 'Unset',
            next: 'เริ่ม {start} · ปิด {close}', durations: 'ชื่อ โอกาส และช่วงเวลา', color: '🎨 สีตัวอักษรบอส', custom: 'เลือกเอง',
            spawned: '✅ เกิด', not_spawned: '❌ ไม่เกิด', adjust: '🕒 ปรับเวลา', mark_hint: 'ใช้กับรอบที่ขึ้น NOW (หรือรอบที่เพิ่งปิด) เกิด: ค้าง NOW พร้อมนับถอยหลังถึงเวลาปิด ไม่เกิดหรือไม่กด: ล็อบบี้รอบถัดไปใช้ระยะ ไม่เกิด ที่ตั้งไว้ในแก้ไข',
            not_spawned_confirm: '{name} ไม่เกิดใช่ไหม? รอบถัดไปจะเริ่ม {time}',
            row_not_spawned_confirm: 'รอบนี้ริฟท์ไม่เกิดใช่ไหม? ล็อบบี้รอบถัดไปจะใช้ระยะ ไม่เกิด ที่ตั้งไว้ (ตั้งค่า → Rift → แก้ไข)',
            row_saved: 'บันทึกแล้ว · รอบถัดไปเริ่ม {time}', row_nothing: 'ตอนนี้ยังไม่มีรอบให้กด', cancel: 'ยกเลิก', adjust_title: '🕒 ปรับเวลา',
            add_btn: '+ เพิ่มบอสริฟท์', add_title: '➕ เพิ่มบอสริฟท์', edit_btn: '✏️ แก้ไข', next_lobby: 'ล็อบบี้ถัดไป {time}', closes: 'ปิด {time}', unset_state: 'Unset · ยังไม่ได้ใส่เวลา',
            wait: 'พักหลังปิด', hours: 'ชม.', minutes: 'นาที', cycle: '1 รอบ = {time}', minutes_unit: 'นาที', cycle_both: 'ล็อบบี้ถึงล็อบบี้ · เกิด {spawned} · ไม่เกิด {skipped}', wait_hint: 'ตอนบอสเกิด: นับจากเวลาปิด จนล็อบบี้รอบถัดไปเปิด', skip_gap: 'ไม่เกิด: ล็อบบี้ถัดไปห่าง', skip_hint: 'ตอนบอสไม่เกิด (กด ❌ หรือไม่มีใครกด): นับจากล็อบบี้รอบนี้ ถึงล็อบบี้รอบถัดไป ปรับตามที่เห็นในเกมได้',
            lobby_clock: 'เวลาเปิดล็อบบี้', lobby_clock_hint: 'ใส่เวลาล็อบบี้ตามในเกม (ชม.:นาที) ระบบเลือกวันที่ใกล้ที่สุดให้เอง ถ้าไม่แก้ รอบปัจจุบันคงเดิม',
            add_clock_hint: 'ไม่ใส่ก็ได้: เวลาที่ล็อบบี้เปิดหรือจะเปิด (ชม.:นาที) ใส่ทีหลังด้วยปุ่ม 🕒 ในแถวบอส',
            marks_hint: 'กด ✅ เกิด / ❌ ไม่เกิด / 🕒 ปรับเวลา ได้ที่แถวบอสในหน้าหลัก',
            hook_seen: '📱 PURPLE แจ้งเตือน {notified} · ล็อบบี้ {lobby}', hook_use: 'ใช้เวลานี้',
            remaining: 'เวลาเล่นที่เหลือ (ในเกม)', remaining_preview: '→ ล็อบบี้ {lobby} · ปิด {close} (นับเป็นดันเปิด)', remaining_bad: 'ไม่เกินเวลาเล่น (เช่น 42:10)',
            hook_title: 'ตั้งดันเปิดอัตโนมัติจากแจ้งเตือน PURPLE', hook_on: 'เปิด', hook_off: 'ปิด', hook_server: 'เซิร์ฟที่บัญชี PURPLE เล่นอยู่', hook_server_hint: 'ตั้งดันเปิดให้เฉพาะเซิร์ฟนี้ เซิร์ฟอื่นไม่ถูกแตะ ไม่ต้องแก้อะไรในมือถือ', hook_server_missing: 'เลือกเซิร์ฟ', hook_secret: 'คัดลอกรหัสลับ', hook_secret_hint: 'สำหรับแอป Maluk Signal ในเครื่องอื่น นำไปวางในแอป อย่าส่งให้คนอื่น', hook_secret_copied: 'คัดลอกแล้ว นำไปวางในแอป Maluk Signal', hook_secret_manual: 'กดค้างเพื่อคัดลอก:', hook_hint: 'ระบบเสริม ใช้หรือไม่ใช้ก็ได้ เมื่อเปิด Android จำลองที่เห็นแจ้งเตือน PURPLE «รอยแยกปราสาทของมัลลุคได้ปรากฏ» จะตั้งดันเปิด ✅ ให้เอง (ล็อบบี้ = 1 นาทีก่อนแจ้งเตือน) เมื่อปิด ระบบไม่สนสัญญาณนี้ ยังกด ✅ / ❌ / 🕒 เองได้เสมอ'
        }
    };
    const lang = () => { try { return localStorage.getItem('tracker_lang') === 'th' ? 'th' : 'en'; } catch (_) { return 'en'; } };
    const tr = (key, vars) => String(STR[lang()][key] ?? STR.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? vars[k] : ''));
    // Rift boss row actions (✅ ❌ 🕒, their toasts and the 🕒 dialog) are English only (owner's rule 2026-12-06).
    const en = (key, vars) => String(STR.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] !== undefined ? vars[k] : ''));

    function h(tag, attrs, ...children) {
        const el = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (v === null || v === undefined || v === false) continue;
            if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
            else el.setAttribute(k, v === true ? '' : String(v));
        }
        for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
        return el;
    }

    function isAdminPage() {
        try {
            const page = JSON.parse(document.getElementById('app')?.getAttribute('data-page') || '{}');
            return page.props?.auth?.user?.role === 'admin';
        } catch (_) { return false; }
    }

    const pad = (n) => String(n).padStart(2, '0');
    const clock = (iso) => { if (!iso) return '—'; const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const toInput = (iso) => { if (!iso) return ''; const d = new Date(iso); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const fromInput = (value) => (value ? new Date(value).toISOString() : undefined); // datetime-local is this device's local time
    const HEX = /^#[0-9a-f]{6}$/i;
    const serverNow = () => { try { if (typeof root.getTrackerServerNow === 'function') return root.getTrackerServerNow().getTime(); } catch (_) {} return Date.now(); };

    let mount = null;
    let bosses = [];
    let status = '';
    let sharedSounds = {};
    let riftHookEnabled = false;
    let riftHookServer = null;
    let servers = [];
    let canManage = false;

    async function api(method, url, body) {
        const res = await fetch(url, {
            method,
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            body: body ? JSON.stringify(body) : undefined
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.success === false) throw new Error(json.message || tr('error'));
        return json;
    }

    async function load() {
        status = tr('loading');
        render();
        try {
            const res = await fetch('/poll', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            const json = await res.json();
            if (!res.ok || json.notReady) throw new Error('not ready');
            bosses = (json.bosses || []).filter(RS.isRift);
            if (json.sharedSounds !== undefined) sharedSounds = json.sharedSounds || {};
            riftHookEnabled = json.riftHookEnabled === true;
            riftHookServer = json.riftHookServer || null;
            servers = Array.isArray(json.servers) ? json.servers : [];
            canManage = json.canManageServers === true;
            status = '';
        } catch (_) {
            status = tr('failed');
        }
        render();
    }

    // Optional helper (off by default): an emulator forwards the PURPLE "rift has appeared"
    // notification to POST /api/rift/opened. One PUT per change; shared for every Admin.
    function hookSwitch() {
        const input = h('input', { type: 'checkbox', checked: riftHookEnabled, onchange: () => {
            const enabled = input.checked;
            run(() => api('PUT', '/settings/rift-hook', { enabled }));
        } });
        // One PURPLE account plays on one server, so exactly one server is picked (owner 2026-12-15).
        const picker = canManage && servers.length > 1 ? h('label', { class: 'rp-field' }, tr('hook_server'),
            h('select', { class: 'rp-select', name: 'hook_server', onchange: (e) => {
                const server = e.target.value;
                if (server) run(() => api('PUT', '/settings/rift-hook', { server }));
            } },
                riftHookServer ? null : h('option', { value: '', selected: true }, tr('hook_server_missing')),
                servers.map(s => h('option', { value: s.id, selected: s.id === riftHookServer }, s.name))),
            h('span', { class: 'rp-note' }, tr('hook_server_hint'))) : null;
        return h('div', { class: 'rp-card rp-hook' },
            h('label', { class: 'rp-hook-row' }, input, h('strong', null, tr('hook_title')),
                h('span', { class: `rp-phase ${riftHookEnabled ? 'rp-phase-OPEN' : ''}` }, riftHookEnabled ? tr('hook_on') : tr('hook_off'))),
            picker,
            canManage ? secretCopy() : null,
            h('span', { class: 'rp-note' }, tr('hook_hint')));
    }

    // Sets up the Maluk Signal app on another device. The secret is fetched only on a click and is
    // shown only when the browser refuses to copy it.
    function secretCopy() {
        const out = h('div', { class: 'rp-note', role: 'status' }, tr('hook_secret_hint'));
        const button = h('button', { type: 'button', class: 'rp-btn', onclick: async () => {
            button.disabled = true;
            try {
                const { secret } = await api('POST', '/settings/rift-hook/secret');
                try {
                    await navigator.clipboard.writeText(secret);
                    out.replaceChildren(tr('hook_secret_copied'));
                } catch (_) {
                    const field = h('input', { type: 'text', class: 'rp-secret', readonly: true, value: secret, 'aria-label': tr('hook_secret') });
                    out.replaceChildren(tr('hook_secret_manual'), field);
                    field.select();
                }
            } catch (e) {
                out.replaceChildren(e.message || tr('error'));
            }
            button.disabled = false;
        } }, tr('hook_secret'));
        return h('div', { class: 'rp-secret-row' }, button, out);
    }

    async function run(action) {
        try {
            await action();
            await load();
            if (!status) { status = tr('saved'); render(); }
        } catch (e) {
            status = `${tr('error')}: ${e.message}`;
            render();
        }
    }

    const numberField = (label, name, value) => h('label', { class: 'rp-field' }, label,
        h('input', { type: 'number', name, min: '0', step: '1', value: value ?? '', inputmode: 'numeric' }));

    // "7 h 06 min" / "7 ชม. 06 นาที"
    const hm = (total) => `${Math.floor(total / 60)} ${tr('hours')} ${pad(total % 60)} ${tr('minutes')}`;

    // "Spawned: 7 h 06 min · Not spawned: 6 h 30 min" (lobby to lobby)
    const cycleText = (d) => tr('cycle_both', { spawned: hm(RS.cycleMinutes(d)), skipped: hm(RS.skipMinutes(d)) });

    // An hours + minutes pair stored as one minutes value (name_h / name_m).
    const hoursMinutes = (label, name, total, hint) => h('div', { class: 'rp-wait' }, h('span', null, label),
        h('div', { class: 'rp-grid' },
            h('label', { class: 'rp-unit' }, h('input', { type: 'number', name: `${name}_h`, min: '0', max: '168', step: '1', value: Math.floor(total / 60), inputmode: 'numeric' }), tr('hours')),
            h('label', { class: 'rp-unit' }, h('input', { type: 'number', name: `${name}_m`, min: '0', max: '59', step: '1', value: total % 60, inputmode: 'numeric' }), tr('minutes'))),
        hint ? h('span', { class: 'rp-note' }, hint) : null);

    // Lobby / play / closing in minutes; the two gaps in hours + minutes: the wait after the close when
    // the boss spawned (cooldown_min) and the lobby-to-lobby gap when it did not (skip_min).
    // A live line shows both lobby-to-lobby times.
    function durationFields(rift) {
        const r = { ...RS.DEFAULTS, ...(rift || {}) };
        const cycle = h('p', { class: 'rp-cycle' });
        const box = h('div', { class: 'rp-timeline', oninput: () => update() },
            h('div', { class: 'rp-grid' },
                numberField(tr('lobby'), 'lobby_min', r.lobby_min),
                numberField(tr('run'), 'run_min', r.run_min),
                numberField(tr('closing'), 'closing_min', r.closing_min)),
            hoursMinutes(tr('wait'), 'cooldown', r.cooldown_min, tr('wait_hint')),
            hoursMinutes(tr('skip_gap'), 'skip', r.skip_min, tr('skip_hint')),
            // How late PURPLE is, so Admin can tune the hook without a code change (owner 2026-12-07).
            h('div', { class: 'rp-grid' },
                h('label', { class: 'rp-field' }, tr('hook_delay'),
                    h('input', { type: 'number', name: 'hook_delay_sec', min: '0', max: '600', step: '1', value: r.hook_delay_sec ?? 0, inputmode: 'numeric' }),
                    h('span', { class: 'rp-note' }, tr('hook_delay_hint')))),
            cycle);
        function update() {
            const form = box.closest('form');
            if (!form) return;
            const d = readDurations(form);
            cycle.textContent = Object.values(d).every(Number.isFinite) ? cycleText(d) : '';
        }
        queueMicrotask(update);
        return box;
    }

    function readDurations(form) {
        const num = (name) => Number(form.elements[name].value || 0);
        return {
            lobby_min: num('lobby_min'),
            run_min: num('run_min'),
            closing_min: num('closing_min'),
            cooldown_min: num('cooldown_h') * 60 + num('cooldown_m'),
            skip_min: num('skip_h') * 60 + num('skip_m'),
            hook_delay_sec: form.elements.hook_delay_sec ? num('hook_delay_sec') : 0
        };
    }

    // The open field holds the time the lobby opens (what the game shows); the server stores the
    // start of play, lobby_min later. A close time wins when both are filled. Null when both are empty.
    function timesFromForm(form, rift) {
        const close = fromInput(form.elements.close_at && form.elements.close_at.value);
        if (close) return { close_at: close };
        const lobby = fromInput(form.elements.open_at && form.elements.open_at.value);
        const open = lobby ? RS.openAtFromLobby(lobby, rift) : null;
        return open ? { open_at: open } : null;
    }

    // Per-boss alert sound (same list and labels as the Edit Boss dialog, realtime-alerts.js).
    // '' = each device's own choice. Saved with PUT /bosses/:id/sound only when it changed.
    function soundField(current) {
        const sounds = root.BossTrackerAlertSounds;
        if (!sounds) return null;
        const select = h('select', { name: 'alert_sound', class: 'rp-select' },
            h('option', { value: '' }, tr('sound_default')),
            sounds.keys.map(k => h('option', { value: k, selected: k === current }, sounds.labels[k] || k)));
        return h('div', { class: 'rp-sound' }, `🔔 ${tr('sound')}`,
            h('div', { class: 'rp-grid' }, select,
                h('button', { type: 'button', class: 'rp-btn', 'aria-label': tr('play'), 'data-unified-tooltip': tr('play'), onclick: () => sounds.preview(select.value || 'alert') }, '▶')),
            h('span', { class: 'rp-note' }, tr('sound_hint')));
    }

    // Font color: same presets as the Edit Boss dialog (realtime-alerts.js) plus the native picker.
    // The chosen value lives in a hidden input named "color" ('' = default).
    function colorField(current) {
        const value = HEX.test(current || '') ? current.toLowerCase() : '';
        const hidden = h('input', { type: 'hidden', name: 'color', value });
        const presets = Array.isArray(root.BossTrackerColorPresets) ? root.BossTrackerColorPresets : [{ key: 'default', color: '', label_en: 'Default', label_th: 'ค่าเริ่มต้น', dot: '#ffffff' }];
        const preview = h('span', { class: 'rp-preview' }, 'Maluk');
        const swatches = [];
        const pick = (color) => {
            hidden.value = color;
            preview.style.color = color || '';
            for (const s of swatches) s.setAttribute('aria-pressed', String((s.dataset.color || '') === color));
            custom.value = color || '#ffffff';
        };
        const custom = h('input', { type: 'color', class: 'rp-custom', 'aria-label': tr('custom'), title: tr('custom'), value: value || '#ffffff', oninput: (e) => pick(e.target.value.toLowerCase()) });
        for (const p of presets) {
            const label = lang() === 'th' ? p.label_th : p.label_en;
            const swatch = h('button', {
                type: 'button', class: 'rp-swatch', 'data-color': p.color || '', 'aria-label': label, 'data-unified-tooltip': label,
                'aria-pressed': String((p.color || '') === value),
                style: `background:${p.color || '#27272a'};${p.color ? '' : 'border-style:dashed'}`,
                onclick: () => pick(p.color || '')
            });
            swatches.push(swatch);
        }
        preview.style.color = value || '';
        return h('div', { class: 'rp-color' },
            h('div', { class: 'rp-color-head' }, h('span', null, tr('color')), preview),
            h('div', { class: 'rp-swatches' }, swatches, custom),
            hidden);
    }

    // "Next lobby 19:29", or while a run is going "Closes 13:29 · next lobby 19:29".
    function nextLine(rift) {
        const s = RS.riftState(rift, serverNow());
        if (!s) return tr('unset_state');
        const isoOf = (ms) => new Date(ms).toISOString();
        if (s.phase === 'CLOSED') return tr('next_lobby', { time: clock(isoOf(s.lobbyAt)) });
        const next = RS.riftState(rift, s.closeAt);
        return `${tr('closes', { time: clock(isoOf(s.closeAt)) })} · ${tr('next_lobby', { time: clock(isoOf(next.lobbyAt)) })}`;
    }

    // One compact row per rift, like the event list: name, next lobby, one-run length, ✏️ and Unset.
    // ✅ / ❌ / 🕒 live on the dashboard boss row only (owner's choice).
    const thaiHint = (name) => (root.BossTrackerNames && root.BossTrackerNames.suggest(name)) || name;
    const shownName = (boss) => (root.BossTrackerNames ? root.BossTrackerNames.shown(boss) : boss.name);

    function bossCard(boss) {
        const rift = boss.rift || {};
        const unset = !boss.rift_phase;
        return h('div', { class: 'rp-card rp-row', 'data-rift-id': String(boss.id) },
            h('div', { class: 'rp-head' },
                h('strong', { style: HEX.test(boss.color || '') ? `color:${boss.color}` : null }, shownName(boss),
                    h('span', { class: 'rp-loc' }, `${boss.location ? ` · ${boss.location}` : ''}${boss.chance_of_appearing ? ` · ${boss.chance_of_appearing}%` : ''}`)),
                h('span', { class: `rp-phase rp-phase-${boss.rift_phase || 'none'}` }, tr(`phase_${boss.rift_phase || null}`))),
            h('p', { class: 'rp-note' }, unset ? tr('unset_state') : nextLine(rift), ` · ${cycleText(rift)}`),
            h('div', { class: 'rp-grid' },
                h('button', { type: 'button', class: 'rp-btn', onclick: () => editDialog(boss) }, tr('edit_btn'))));
    }

    function render() {
        if (!mount || !mount.isConnected) return;
        mount.replaceChildren(h('div', { id: 'rift-panel' },
            h('div', { class: 'rp-head' },
                h('h2', null, `🌀 ${tr('title')}`),
                h('button', { type: 'button', class: 'rp-btn rp-primary', onclick: () => addDialog() }, tr('add_btn'))),
            status ? h('p', { class: 'rp-status', role: 'status' }, status) : null,
            bosses.length ? bosses.map(bossCard) : h('p', { class: 'rp-note' }, tr('none')),
            h('p', { class: 'rp-note' }, tr('marks_hint')),
            hookSwitch()));
    }

    // Shared sounds (Admin only), shown at the end of Settings → Audio in #shared-sounds-mount
    // (scripts/patch-dashboard-shared-sounds-tab.js): one sound every screen plays for
    // announcements, urgent announcements and the double-click alert. '' = the usual sound / each
    // device's choice. One PUT /settings/shared-sounds on Save; the server skips an unchanged write.
    let soundsMount = null;
    let soundsStatus = '';

    async function loadSharedSounds() {
        try {
            const res = await fetch('/poll', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            const json = await res.json();
            if (!res.ok || json.notReady) throw new Error('not ready');
            if (json.sharedSounds !== undefined) sharedSounds = json.sharedSounds || {};
        } catch (_) {
            soundsStatus = tr('failed');
        }
        renderSharedSounds();
    }

    function renderSharedSounds() {
        if (!soundsMount || !soundsMount.isConnected) return;
        soundsMount.replaceChildren(h('div', { id: 'shared-sounds-panel' },
            soundsStatus ? h('p', { class: 'rp-status', role: 'status' }, soundsStatus) : null,
            sharedSoundsCard()));
    }

    function sharedSoundsCard() {
        const sounds = root.BossTrackerAlertSounds;
        if (!sounds) return null;
        const keys = sounds.sharedKeys || sounds.keys;
        const row = (slot) => {
            const select = h('select', { name: slot, class: 'rp-select' },
                h('option', { value: '' }, tr(`shared_${slot}_default`)),
                keys.map(k => h('option', { value: k, selected: k === (sharedSounds[slot] || '') }, sounds.labels[k] || k)));
            return h('div', { class: 'rp-sound' }, tr(`shared_${slot}`),
                h('div', { class: 'rp-grid' }, select,
                    h('button', { type: 'button', class: 'rp-btn', 'aria-label': tr('play'), 'data-unified-tooltip': tr('play'), onclick: () => select.value && sounds.preview(select.value) }, '▶')));
        };
        const form = h('form', { class: 'rp-card', onsubmit: (e) => {
            e.preventDefault();
            const body = {};
            for (const slot of ['announcement', 'urgent', 'double_click']) body[slot] = form.elements[slot].value || null;
            api('PUT', '/settings/shared-sounds', body)
                .then(json => { sharedSounds = json.sharedSounds || body; soundsStatus = tr('saved'); })
                .catch(err => { soundsStatus = `${tr('error')}: ${err.message}`; })
                .then(renderSharedSounds);
        } },
        h('h3', null, `🔔 ${tr('shared_title')}`),
        h('p', { class: 'rp-note' }, tr('shared_hint')),
        row('announcement'), row('urgent'), row('double_click'),
        h('button', { type: 'submit', class: 'rp-btn rp-primary' }, tr('save')));
        return form;
    }

    function injectStyles() {
        if (document.getElementById('rift-panel-style')) return;
        const style = document.createElement('style');
        style.id = 'rift-panel-style';
        style.textContent = `
            #rift-panel{display:flex;flex-direction:column;gap:10px;padding:12px 16px 16px;color:#f4f4f5;font:12px/1.45 system-ui,sans-serif}
            #rift-panel h2{margin:0;font-size:13px;font-weight:700}
            #rift-panel h3{margin:0;font-size:12px;color:#a1a1aa}
            #rift-panel .rp-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
            #rift-panel .rp-card{border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:10px;display:flex;flex-direction:column;gap:8px;background:rgba(255,255,255,.02)}
            #rift-panel .rp-grid{display:flex;flex-wrap:wrap;gap:6px;align-items:flex-end}
            #rift-panel .rp-field{display:flex;flex-direction:column;gap:2px;font-size:10px;color:#a1a1aa;flex:1 1 120px;min-width:0}
            #rift-panel input:not([type=color]):not([type=hidden]){background:#18181b;color:#f4f4f5;border:1px solid #3f3f46;border-radius:6px;padding:5px 7px;font:12px system-ui;min-width:0;color-scheme:dark}
            #rift-panel .rp-sound{display:flex;flex-direction:column;gap:4px;font-size:10px;color:#a1a1aa}
            #rift-panel select.rp-select{flex:1 1 140px;min-width:0;background:#18181b;color:#f4f4f5;border:1px solid #3f3f46;border-radius:6px;padding:5px 7px;font:12px system-ui;color-scheme:dark}
            #rift-panel .rp-btn{padding:6px 10px;border-radius:8px;border:1px solid #3f3f46;background:#18181b;color:#f4f4f5;font:600 11px system-ui;cursor:pointer;align-self:flex-start}
            #rift-panel .rp-primary{background:#7c3aed;border-color:#7c3aed;color:#fff}
            #rift-panel .rp-danger{color:#fca5a5;border-color:#7f1d1d}
            #rift-panel .rp-time{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px dashed rgba(255,255,255,.12);border-radius:8px}
            #rift-panel .rp-yes{background:#14532d;border-color:#16a34a;color:#dcfce7}
            #rift-panel .rp-no{background:#450a0a;border-color:#dc2626;color:#fee2e2}
            #rift-panel .rp-note{margin:0;font-size:10px;color:#a1a1aa}
            #rift-panel .rp-status{margin:0;font-size:11px;color:#fbbf24}
            #rift-panel .rp-loc{font-weight:400;color:#71717a}
            #rift-panel .rp-phase{font-size:10px;font-weight:700;padding:1px 7px;border-radius:999px;background:#27272a;color:#a1a1aa;white-space:nowrap}
            #rift-panel .rp-phase-LOBBY{background:#713f12;color:#fde68a}
            #rift-panel .rp-phase-OPEN{background:#14532d;color:#86efac}
            #rift-panel .rp-phase-CLOSING{background:#7f1d1d;color:#fecaca}
            #rift-panel summary{cursor:pointer;color:#c4b5fd;font-size:11px}
            #rift-panel .rp-edit{display:flex;flex-direction:column;gap:8px;margin-top:8px}
            #rift-panel .rp-color{display:flex;flex-direction:column;gap:5px}
            #rift-panel .rp-color-head{display:flex;align-items:center;justify-content:space-between;font-size:10px;color:#a1a1aa}
            #rift-panel .rp-preview{font-weight:700;font-size:12px;color:#fff}
            #rift-panel .rp-swatches{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
            #rift-panel .rp-swatch{width:18px;height:18px;border-radius:50%;border:1px solid rgba(255,255,255,.35);padding:0;cursor:pointer}
            #rift-panel .rp-swatch[aria-pressed=true]{outline:2px solid #fff;outline-offset:1px}
            #rift-panel .rp-custom{width:26px;height:20px;padding:0;border:1px solid #3f3f46;border-radius:5px;background:none;cursor:pointer}
            #rift-panel .rp-row{gap:6px}
            #rift-panel .rp-mmss{display:inline-flex;align-items:center;align-self:flex-start;background:#18181b;border:1px solid #3f3f46;border-radius:6px;padding:4px 8px;cursor:text}#rift-panel .rp-mmss:focus-within{border-color:rgba(251,191,36,.6)}#rift-panel .rp-mmss b{font:600 16px ui-monospace,Consolas,monospace;color:#f4f4f5;padding:0 1px}#rift-panel .rp-mmss input.rp-mmss-part{font:600 16px ui-monospace,Consolas,monospace!important;text-align:center;width:2.4ch!important;max-width:2.4ch;padding:1px 0!important;border:0!important;background:transparent!important;border-radius:3px!important;caret-color:transparent}#rift-panel .rp-mmss input.rp-mmss-part::placeholder{color:#f4f4f5;opacity:1}#rift-panel .rp-mmss input.rp-mmss-part:focus{outline:none;background:#2563eb!important}#rift-panel .rp-mmss input.rp-mmss-part::selection{background:#2563eb;color:#fff}
            #rift-panel .rp-hookline{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:rgba(124,58,237,.15);border:1px solid rgba(124,58,237,.45);font-size:11px;color:#ddd6fe}
            #rift-panel .rp-hook-row{cursor:pointer}#rift-panel .rp-hook .rp-field{flex:none}#rift-panel .rp-hook select.rp-select{flex:none;width:100%}
            #rift-panel .rp-hook-row{display:flex;align-items:center;gap:8px}
            #rift-panel .rp-hook input{width:16px;height:16px;accent-color:#7c3aed}
            #rift-panel .rp-secret-row{display:flex;flex-direction:column;align-items:flex-start;gap:4px}
            #rift-panel .rp-hook input.rp-secret{display:block;box-sizing:border-box;width:100%;height:auto;margin-top:4px;padding:6px 8px;border-radius:8px;border:1px solid rgba(124,58,237,.45);background:#0f172a;color:#fff;font-family:monospace}
            #rift-panel .rp-secret-row>.rp-note{width:100%}
            #rift-panel .rp-narrow{flex:0 1 80px}
            #rift-panel .rp-timeline{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid rgba(255,255,255,.08);border-radius:8px}
            #rift-panel .rp-wait{display:flex;flex-direction:column;gap:2px;font-size:10px;color:#a1a1aa}
            #rift-panel .rp-unit{display:flex;align-items:center;gap:5px;font-size:11px;color:#d4d4d8}
            #rift-panel .rp-unit input{width:64px}
            #rift-panel .rp-cycle{margin:0;font-size:11px;font-weight:700;color:#c4b5fd}
            #rift-panel.rp-dialog{background:#101012;border:1px solid #3f3f46;border-radius:14px;width:min(440px,100%);box-sizing:border-box;margin:auto}
            [data-rift-action]{padding:3px!important;font-size:12px!important;line-height:1!important}
            /* Rift rows have ✅ ❌ 🕒 ⋮ (4 buttons): widen the 76px action column, only in tables that hold a rift row. */
            table:has([data-rift-action]) col[style*="76px"]{width:104px!important}
            tr[data-rift-phase]{box-shadow:inset 3px 0 0 #7c3aed}
            tr[data-rift-phase="OPEN"],tr[data-rift-phase="CLOSING"]{box-shadow:inset 3px 0 0 #22c55e}
        `.replace(/#rift-panel/g, ':is(#rift-panel,#shared-sounds-panel)'); // same look in Settings → Audio
        document.head.appendChild(style);
    }

    // ---------- Dashboard row buttons (scripts/patch-dashboard-rift-row.js) ----------
    // ✅ / ❌ / 🕒 on a rift row call mark(id, action). One request per click, nothing on a timer.
    function toast(text, ok) {
        const old = document.getElementById('rift-toast');
        if (old) old.remove();
        const el = h('div', { id: 'rift-toast', role: 'status', style: `position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:100003;padding:8px 14px;border-radius:10px;font:600 12px system-ui;color:#fff;background:${ok ? '#166534' : '#7f1d1d'};box-shadow:0 6px 20px rgba(0,0,0,.4);max-width:calc(100vw - 32px)` }, text);
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 3500);
    }

    async function send(id, body) {
        try {
            const json = await api('PUT', `/bosses/${id}`, body);
            const start = json.boss && json.boss.rift_start_at;
            toast(start ? en('row_saved', { time: clock(start) }) : en('saved'), true);
            if (mount && mount.isConnected) load();
        } catch (e) {
            toast(/No rift run/.test(e.message) ? en('row_nothing') : `${en('error')}: ${e.message}`, false);
        }
    }

    // A row button only knows the boss id: read the projected boss from /poll (server memory, no
    // Firebase read) when a dialog opens. Nothing is fetched on a timer.
    async function findBoss(id) {
        try {
            const res = await fetch('/poll', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            const json = await res.json();
            return (json.bosses || []).find(b => String(b.id) === String(id) && RS.isRift(b)) || null;
        } catch (_) { return null; }
    }

    // Opened from Settings → Rift, this sits outside the Settings window (Radix Dialog), which sets
    // pointer-events:none on <body>, pulls focus back into itself and closes on a press outside
    // (2026-12-19: the fields took no typing). So this overlay takes pointer events itself, its
    // events stop here, and focus moving into it is not handed back to the Settings window.
    const SHIELDED = ['focusin', 'focusout', 'pointerdown', 'mousedown', 'touchstart', 'touchmove', 'wheel'];
    function dialog(form) {
        const old = document.getElementById('rift-time-dialog');
        if (old && old.closeDialog) old.closeDialog();
        else if (old) old.remove();
        let close = () => {};
        const overlay = h('div', { id: 'rift-time-dialog', role: 'dialog', 'aria-modal': 'true', style: 'position:fixed;inset:0;z-index:100002;background:rgba(0,0,0,.6);display:flex;padding:16px;overflow-y:auto;pointer-events:auto', onclick: (e) => { if (e.target === overlay) close(); } }, form);
        const stop = (e) => e.stopPropagation();
        for (const type of SHIELDED) overlay.addEventListener(type, stop);
        const keepFocus = (e) => { if (e.relatedTarget && overlay.contains(e.relatedTarget)) e.stopImmediatePropagation(); };
        window.addEventListener('focusout', keepFocus, true);
        close = () => { window.removeEventListener('focusout', keepFocus, true); overlay.remove(); };
        overlay.closeDialog = close;
        document.body.appendChild(overlay);
        return close;
    }

    // The last PURPLE notification time (set by POST /api/rift/opened), shown in Edit and 🕒 for
    // 24 hours with a button that puts its lobby time into the form. Null when there is none.
    const HOOK_SHOWN_MS = 24 * 60 * 60 * 1000;
    function hookLine(boss, say, onUse) {
        const at = Date.parse(boss && boss.rift_hook_at || '');
        const lobby = Date.parse(boss && boss.rift_hook_lobby_at || '');
        if (!Number.isFinite(at) || !Number.isFinite(lobby) || serverNow() - at > HOOK_SHOWN_MS) return null;
        const iso = (ms) => new Date(ms).toISOString();
        const day = new Date(at).toDateString() === new Date(serverNow()).toDateString() ? '' : ` (${new Date(at).getDate()}/${new Date(at).getMonth() + 1})`;
        return h('div', { class: 'rp-hookline' },
            h('span', null, say('hook_seen', { notified: clock(iso(at)) + day, lobby: clock(iso(lobby)) })),
            h('button', { type: 'button', class: 'rp-btn', onclick: () => onUse(lobby) }, say('hook_use')));
    }

    // "Play time left" read from the game's countdown (e.g. 42:10). The run is worked out from it
    // and counts as opened. A live line shows the lobby and close it gives.
    // Two boxes, minutes and seconds (owner 2026-12-07: "click and type each group"). Clicking a box
    // selects it, so typing replaces it; two digits in minutes jump to seconds; a dot, colon or
    // space also jumps; Backspace in an empty seconds box goes back to minutes. The hidden
    // "remaining" input carries MM:SS for the form.
    function remainingParts(minutes, seconds) {
        const m = String(minutes || '').replace(/\D/g, '').slice(0, 2);
        const s = String(seconds || '').replace(/\D/g, '').slice(0, 2);
        return m || s ? `${m.padStart(2, '0')}:${s.padStart(2, '0')}` : '';
    }

    function remainingField(say, getRift) {
        const preview = h('span', { class: 'rp-note' });
        const input = h('input', { type: 'hidden', name: 'remaining', value: '' });
        const part = (label) => h('input', {
            inputmode: 'numeric', autocomplete: 'off', maxlength: '2', placeholder: '00',
            class: 'rp-mmss-part', 'aria-label': label
        });
        const mm = part('minutes'), ss = part('seconds');
        const sync = () => { input.value = remainingParts(mm.value, ss.value); update(); };
        for (const el of [mm, ss]) {
            // Select at once (not later), so a digit typed right after the jump is not overwritten.
            el.addEventListener('focus', () => el.select());
            el.addEventListener('mouseup', (e) => { e.preventDefault(); el.select(); });
            el.addEventListener('input', () => {
                // Phone keyboards send no key name, so a dot/colon/space is also caught here.
                const separator = /[.:,\s]/.test(el.value);
                el.value = el.value.replace(/\D/g, '').slice(0, 2);
                if (el === mm && (mm.value.length === 2 || (separator && mm.value))) ss.focus();
                sync();
            });
        }
        mm.addEventListener('keydown', (e) => {
            if (['.', ':', ' ', ',', 'ArrowRight'].includes(e.key)) { e.preventDefault(); ss.focus(); }
        });
        ss.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && !ss.value) { e.preventDefault(); mm.focus(); }
            if (e.key === 'ArrowLeft') { e.preventDefault(); mm.focus(); }
            if (['.', ':', ' ', ','].includes(e.key)) e.preventDefault();
        });
        // Looks and works like the boss time box: one box, the clicked part highlighted.
        const box = h('span', { class: 'rp-mmss' }, mm, h('b', null, ':'), ss);
        box.addEventListener('mousedown', (e) => { if (e.target === box || e.target.tagName === 'B') { e.preventDefault(); mm.focus(); } });
        function update() {
            const value = input.value.trim();
            if (!value) { preview.textContent = ''; return; }
            const rift = getRift();
            const ms = RS.parseRemaining(value, rift);
            if (ms === null) { preview.textContent = say('remaining_bad'); return; }
            const s = RS.riftState({ ...rift, open_at: RS.openAtFromRemaining(ms, serverNow(), rift) }, serverNow());
            const iso = (t) => new Date(t).toISOString();
            preview.textContent = say('remaining_preview', { lobby: clock(iso(s.lobbyAt)), close: clock(iso(s.closeAt)) });
        }
        return h('div', { class: 'rp-field rp-remaining' }, h('span', null, say('remaining')),
            box, input, preview);
    }

    function remainingRift(form, rift) {
        const ms = form.elements.remaining ? RS.parseRemaining(form.elements.remaining.value, rift) : null;
        return ms === null ? null : { open_at: RS.openAtFromRemaining(ms, serverNow(), rift), confirmed: true };
    }

    function adjustDialog(boss) {
        let close = () => {};
        const form = h('form', { id: 'rift-panel', class: 'rp-dialog', onsubmit: (e) => {
            e.preventDefault();
            // Play time left wins: it is read from the run in progress.
            const times = remainingRift(form, boss.rift || {}) || timesFromForm(form, boss.rift);
            if (!times) return;
            close();
            send(boss.id, { rift: times });
        } },
        h('h2', null, en('adjust_title')),
        remainingField(en, () => boss.rift || {}),
        h('div', { class: 'rp-grid' },
            h('label', { class: 'rp-field' }, en('open_time'), h('input', { type: 'datetime-local', name: 'open_at', value: toInput(boss.rift_lobby_at) })),
            h('label', { class: 'rp-field' }, en('close_time'), h('input', { type: 'datetime-local', name: 'close_at' }))),
        hookLine(boss, en, (lobby) => {
            form.elements.open_at.value = toInput(new Date(lobby).toISOString());
            form.elements.close_at.value = '';
        }),
        h('p', { class: 'rp-note' }, en('time_hint')),
        h('div', { class: 'rp-grid' },
            h('button', { type: 'submit', class: 'rp-btn rp-primary' }, en('set_time')),
            h('button', { type: 'button', class: 'rp-btn', onclick: () => close() }, en('cancel'))));
        close = dialog(form);
    }

    // ⋮ → Edit on a rift row (scripts/patch-dashboard-rift-edit.js) opens this instead of the
    // generic Edit Boss dialog, which has no rift fields. One PUT on Save.
    // The same dialog adds (boss = null) and edits a rift, like the event dialog. The lobby time is
    // HH:MM only; RS.lobbyFromClock picks the nearest day. One request on Save.
    function riftDialog(boss) {
        let close = () => {};
        const editing = Boolean(boss);
        const rift = (boss && boss.rift) || {};
        const lobbyShown = editing && boss.rift_lobby_at ? clock(boss.rift_lobby_at) : '';
        const form = h('form', { id: 'rift-panel', class: 'rp-dialog', onsubmit: (e) => {
            e.preventDefault();
            const durations = readDurations(form);
            const body = {
                name: form.elements.name.value,
                name_th: form.elements.name_th.value,
                location: form.elements.location.value,
                chance_of_appearing: form.elements.chance.value || '100',
                color: form.elements.color.value || null,
                rift: durations
            };
            // Only a changed time moves the timer; otherwise the run (and a ✅ Spawned) stays.
            // Play time left (read in the game) wins over the lobby time.
            const fromRemaining = remainingRift(form, durations);
            const typed = form.elements.lobby_clock.value;
            if (fromRemaining) {
                body.rift = { ...durations, ...fromRemaining };
            } else if (typed && typed !== lobbyShown) {
                // "Use this time" from the PURPLE line keeps that exact day; a typed time picks the nearest day.
                const exact = form.dataset.exactLobby && clock(form.dataset.exactLobby) === typed ? form.dataset.exactLobby : null;
                const open = RS.openAtFromLobby(exact || RS.lobbyFromClock(typed, serverNow()), durations);
                if (open) body.rift = { ...durations, open_at: open };
            }
            close();
            if (!editing) {
                run(() => api('POST', '/bosses', { kind: 'rift', ...body }));
                return;
            }
            const sound = form.elements.alert_sound ? (form.elements.alert_sound.value || null) : undefined;
            const soundChanged = sound !== undefined && sound !== (boss.alert_sound || null);
            send(boss.id, body).then(() => soundChanged ? api('PUT', `/bosses/${boss.id}/sound`, { alert_sound: sound }).catch(e => toast(`${tr('error')}: ${e.message}`, false)) : null);
        } },
        h('h2', null, editing ? tr('edit_title') : tr('add_title')),
        h('div', { class: 'rp-grid' },
            h('label', { class: 'rp-field' }, tr('name'), h('input', { name: 'name', required: true, maxlength: '100', value: editing ? boss.name || '' : '', placeholder: 'Maluk', oninput: (e) => { form.elements.name_th.placeholder = thaiHint(e.target.value); } })),
            h('label', { class: 'rp-field' }, tr('name_th'), h('input', { name: 'name_th', maxlength: '100', autocomplete: 'off', value: editing ? boss.name_th || '' : '', placeholder: thaiHint(editing ? boss.name : 'Maluk') })),
            h('label', { class: 'rp-field' }, tr('location'), h('input', { name: 'location', maxlength: '100', value: editing ? boss.location || '' : '', placeholder: "Maluk's Castle" })),
            h('label', { class: 'rp-field rp-narrow' }, tr('chance'), h('input', { name: 'chance', type: 'number', min: '0', max: '100', value: editing ? boss.chance_of_appearing || '' : '50' }))),
        h('div', { class: 'rp-grid' },
            h('label', { class: 'rp-field' }, tr('lobby_clock'), h('input', { type: 'time', name: 'lobby_clock', value: lobbyShown })),
            editing ? remainingField(tr, () => readDurations(form)) : null),
        editing ? hookLine(boss, tr, (lobby) => {
            form.dataset.exactLobby = new Date(lobby).toISOString();
            form.elements.lobby_clock.value = clock(form.dataset.exactLobby);
        }) : null,
        h('p', { class: 'rp-note' }, editing ? tr('lobby_clock_hint') : tr('add_clock_hint')),
        durationFields(rift),
        editing ? soundField(boss.alert_sound) : null,
        colorField(editing ? boss.color : ''),
        h('div', { class: 'rp-grid' },
            h('button', { type: 'submit', class: 'rp-btn rp-primary' }, editing ? tr('save') : tr('create')),
            h('button', { type: 'button', class: 'rp-btn', onclick: () => close() }, tr('cancel'))));
        close = dialog(form);
    }

    const editDialog = (boss) => riftDialog(boss);
    const addDialog = () => riftDialog(null);

    async function withBoss(bossOrId, open) {
        const boss = bossOrId && typeof bossOrId === 'object' && bossOrId.rift ? bossOrId : await findBoss(bossOrId && typeof bossOrId === 'object' ? bossOrId.id : bossOrId);
        if (!boss) return toast(en('failed'), false);
        open(boss);
    }

    function mark(id, action) {
        if (!isAdminPage()) return;
        if (action === 'spawned') return send(id, { rift_spawned: true });
        if (action === 'not_spawned') {
            if (!root.confirm(en('row_not_spawned_confirm'))) return;
            return send(id, { not_spawned: true });
        }
        if (action === 'adjust') return withBoss(id, adjustDialog);
    }

    function edit(bossOrId) {
        if (!isAdminPage()) return;
        return withBoss(bossOrId, editDialog);
    }

    root.BossTrackerRift = { mark, edit };

    // The Rift and Audio tabs mount and unmount their empty divs as the Admin switches tabs.
    function checkMount() {
        const el = document.getElementById('rift-settings-mount');
        if (el !== mount) {
            mount = el;
            if (mount && isAdminPage()) load();
        }
        const sounds = document.getElementById('shared-sounds-mount');
        if (sounds !== soundsMount) {
            soundsMount = sounds;
            soundsStatus = '';
            if (soundsMount && isAdminPage()) loadSharedSounds();
        }
    }

    function start() {
        if (!document.getElementById('app')) return; // dashboard only
        injectStyles();
        if (!isAdminPage()) return;
        new MutationObserver(checkMount).observe(document.body, { childList: true, subtree: true });
        checkMount();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
})(typeof window !== 'undefined' ? window : globalThis);
