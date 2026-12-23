(function () {
    'use strict';

    // Owner's choice: boss location is hidden by default in the main table (website and
    // desktop app, which loads this same page). The dashboard writes its Display setting
    // back on every load, so every existing device already holds "true"; switch it off
    // once per device before React reads it. After that the Display toggle is honoured.
    // This is a local per-device preference and is never synced to shared settings.
    try {
        if (localStorage.getItem('dashboard.locationHiddenDefault') !== '1') {
            localStorage.setItem('dashboard.showLocation', 'false');
            localStorage.setItem('dashboard.locationHiddenDefault', '1');
        }
    } catch (_) {}

    // Owner's choice: the panel starts at the narrowest width that still shows every
    // top-bar button (measured: Admin and Guest 41rem, Member 37rem; the old 36rem default
    // cut off Settings/Pin/Close). Applied once per device, and only when the width is
    // still unset or the old default, so a width someone picked in Display is kept.
    // The desktop app resizes its window to match through the existing panel-width bridge.
    try {
        const role = document.currentScript?.dataset.role;
        const defaultRem = role === 'member' ? 37 : 41;
        if (role && localStorage.getItem('dashboard.panelWidthDefault') !== '1') {
            const current = localStorage.getItem('dashboard.webMaxWidthRem');
            if (current === null || current === '36') {
                localStorage.setItem('dashboard.webMaxWidthRem', String(defaultRem));
                const needPx = defaultRem * 16 + 16;
                if (window.electronAPI?.setPanelWidth && window.innerWidth < needPx) {
                    window.electronAPI.setPanelWidth(defaultRem).catch?.(() => {});
                }
            }
            localStorage.setItem('dashboard.panelWidthDefault', '1');
        }
    } catch (_) {}

    const DB_URL = 'https://boss-timel2m-default-rtdb.asia-southeast1.firebasedatabase.app';
    const LIVE_URL = `${DB_URL}/tracker/liveEvent.json`;
    const suppressInitialPreSpawnAudio = performance.getEntriesByType?.('navigation')?.[0]?.type === 'reload';
    if (suppressInitialPreSpawnAudio) {
        const originalPlay = HTMLMediaElement.prototype.play;
        const suppressUntil = Date.now() + 3000;
        const guardedPlay = function (...args) {
            const src = String(this.currentSrc || this.src || '');
            if (Date.now() < suppressUntil && /\/(?:pop2|ultraman)\.mp3(?:\?|$)/i.test(src)) {
                return Promise.resolve();
            }
            return originalPlay.apply(this, args);
        };
        HTMLMediaElement.prototype.play = guardedPlay;
        setTimeout(() => {
            if (HTMLMediaElement.prototype.play === guardedPlay) HTMLMediaElement.prototype.play = originalPlay;
        }, 3100);
    }
    const SOUND_FILES = {
        alert: '/alert.mp3', bell: '/bell.mp3', flute: '/flute.mp3',
        warHorn: '/warHorn.mp3', levelUp: '/game.wav', ratedRSuperstar: '/rated-r.mp3',
        jokowi: '/jokowi.mp3', virus: '/virus.mp3', walls: '/walls.mp3', shaq: '/shaq.mp3',
        hey: '/hey.mp3', kaget: '/kaget.mp3', kontlo: '/kontlo.mp3', kukuku: '/kukuku.mp3',
        lawan: '/lawan.mp3', ultraman: '/ultraman.mp3', kuntilanak: '/kuntilanak.mp3',
        justSpawned: '/just-spawned.mp3', pop2: '/pop2.mp3', notification: '/notification.mp3'
    };
    // Play alert clips one at a time across this script and the React dashboard.
    // notification.mp3 is the audio-unlock clip and stays outside the queue.
    window.BossTrackerAudioQueue?.installAlertAudioQueue({
        paths: [...Object.values(SOUND_FILES).filter(path => path !== '/notification.mp3'), '/call.mp3']
    });

    const state = {
        bosses: new Map(),
        events: new Map(),
        lastEventId: sessionStorage.getItem('bossTracker.lastLiveEvent') || '',
        seenEventIds: new Set(sessionStorage.getItem('bossTracker.lastLiveEvent') ? [sessionStorage.getItem('bossTracker.lastLiveEvent')] : []),
        audioUnlocked: false,
        streamConnected: false,
        streamFailed: false,
        alerted: new Set(),
        // "soon|/alert.mp3" -> spawn time (ms) of the boss or event that last sounded (playSpawnSound).
        soundGroups: new Map(),
        initialAlertScanDone: false,
        lastPlayedAt: 0,
        serverOffset: 0,
        initialEventsLoaded: false,
        audioQueue: [],
        audioPlaying: false,
        highestDataRevision: 0,
        lastGoodPollData: null,
        // bossId -> server time (ms) until which a rift row flashes after the PURPLE hook
        // marked it opened (live event 'rift_opened'). Local only; no Firebase traffic.
        riftOpenedUntil: new Map()
    };

    const RIFT_OPENED_FLASH_MS = 5 * 60 * 1000;

    function setting(key, fallback) {
        const raw = localStorage.getItem(`dashboard.${key}`);
        if (raw === null) return fallback;
        try { return JSON.parse(raw); } catch (_) { return raw; }
    }

    function isMuted(id, kind) {
        const muted = setting('mutedBossIds', []);
        const values = Array.isArray(muted) ? muted.map(String) : [];
        return values.includes(`${kind}_${id}`) || values.includes(String(id));
    }

    // Same choices and defaults as the dashboard's Audio settings panel, so
    // every screen plays exactly what that panel shows.
    const ALERT_BEFORE_SOUNDS = ['alert', 'bell', 'flute', 'warHorn', 'levelUp', 'ratedRSuperstar',
        'jokowi', 'virus', 'walls', 'shaq', 'hey', 'kaget', 'kontlo', 'kukuku', 'lawan', 'ultraman', 'kuntilanak'];

    function preSpawnSoundKey() {
        const raw = localStorage.getItem('dashboard.preSpawnSound');
        if (raw === 'off' || raw === 'pop2' || raw === 'ultraman') return raw;
        return raw === 'false' ? 'off' : 'ultraman';
    }

    function justSpawnedSoundKey() {
        const raw = localStorage.getItem('dashboard.justSpawnedSound');
        if (raw === 'off' || raw === 'default' || raw === 'ultraman') return raw;
        return raw === 'true' ? 'default' : 'off';
    }

    // A special (rift) boss's own sound, set by Admin, wins over this device's choice. Normal and
    // invasion bosses always use the device's choice (owner's rule).
    function alertBeforeSoundKey(item, kind) {
        if (kind === 'boss' && item && item.kind === 'rift' && ALERT_BEFORE_SOUNDS.includes(item.alert_sound)) return item.alert_sound;
        const raw = localStorage.getItem('dashboard.alertSound');
        return ALERT_BEFORE_SOUNDS.includes(raw) ? raw : 'alert';
    }

    function soundPath(key, fallback) {
        if (!key || key === 'off') return null;
        if (key === 'call') return '/call.mp3';
        return SOUND_FILES[key] || (String(key).startsWith('/') ? key : fallback);
    }

    // Shared sounds set by Admin (settings.sharedSounds, from the page props and /poll): every
    // screen plays the same sound for announcements, urgent announcements and the double-click
    // alert. Null = the usual sound / this device's choice. Volume and mute stay per device.
    const SHARED_SOUND_KEYS = [...ALERT_BEFORE_SOUNDS, 'pop2', 'justSpawned', 'call', 'notification'];
    function sharedSoundKey(slot) {
        const key = state.sharedSounds && state.sharedSounds[slot];
        return SHARED_SOUND_KEYS.includes(key) ? key : null;
    }
    window.BossTrackerSharedSounds = {
        // Used by the dashboard's announcement player (scripts/patch-dashboard-shared-sounds.js).
        announcement: (urgent) => {
            const key = sharedSoundKey(urgent ? 'urgent' : 'announcement');
            return key ? soundPath(key, null) : null;
        },
        // True when this tab already played this announcement while it was in the background, so the
        // dashboard does not play it again on return (scripts/patch-dashboard-announcement.js).
        alreadyHeard: (resentAt) => Boolean(resentAt) && state.heardAnnouncementAt === String(resentAt)
    };

    const I18N = {
        en: {
            lang_code: 'EN',
            lang_toggle_title: 'Language: English (Click to switch to Thai)',
            search_placeholder: 'Search...',
            bosses_tab: 'Bosses',
            invasion_tab: 'Invasion',
            events_tab: 'Events',
            show_muted: 'Show Muted',
            hide_muted: 'Hide Muted',
            settings: 'Settings',
            audio_status_connected: 'Realtime Audio Connected',
            audio_status_fallback: 'Polling Audio (Fallback)',
            audio_status_connecting: 'Audio Connecting...',
            audio_status_blocked: 'Audio Blocked — Click again to enable',
            audio_status_enable: 'Enable Audio',
            tz_title: 'Time Zone GMT+{offset} (Click to switch)',
            tz_notice: '🕐 Time Zone GMT+{offset}',
            guest_badge_title: 'Guest Access — Temporary session',
            spawn_soon_notice: '🔔 Spawn Soon — {name} will spawn in {min} min',
            spawned_notice: '🔥 Spawned — {name} has spawned!',
            offline_notice: '⚠️ Offline — Connection lost',
            lang_switched: '🌐 Language changed to English',
            tooltip_kill_now: 'Kill Now (2 Clicks)',
            tooltip_confirm_kill: 'Confirm Kill Now',
            tooltip_still_alive_2x: 'Still Alive (2 Clicks)',
            tooltip_spawn_5m: 'Spawn in 5 Minutes (2 Clicks)',
            tooltip_spawn_1m: 'Spawn in 1 Minute (2 Clicks)',
            tooltip_not_spawned: 'Not Spawned (2 Clicks)',
            tooltip_still_alive_once: 'Still Alive',
            tooltip_spawn_5m_once: 'Set Spawn to 5 Minutes',
            tooltip_spawn_1m_once: 'Set Spawn to 1 Minute',
            tooltip_not_spawned_once: 'Mark as Not Spawned',
            tooltip_rift_spawned: 'Dungeon opened (next lobby 6 h after the close)',
            tooltip_rift_not_spawned: 'Dungeon did not open (next lobby after the Not opened gap)',
            tooltip_rift_adjust: 'Adjust rift time (open or real close)',
            tooltip_action_applied: 'Applied',
            tooltip_event_done: 'Mark Event Done (2 Clicks)',
            tooltip_skip_today: 'Skip Today (2 Clicks)',
            tooltip_pin_still_alive: 'Pin Still Alive (2 Clicks)',
            tooltip_confirm_2nd: 'Confirm with Second Click',
            tooltip_pre_spawn_notify: 'Double-click to notify members',
            tooltip_pre_spawn_clear: 'Double-click to clear pre-spawn alert',
            tooltip_edit_boss: 'Edit Boss',
            tooltip_delete_boss: 'Delete Boss',
            tooltip_delete: 'Delete',
            tooltip_custom_kill: 'Custom Kill Time',
            tooltip_more_options: 'More Options',
            tooltip_advance_cycle: 'Advance Cycle',
            tooltip_unpin: 'Unpin',
            tooltip_pin: 'Pin',
            tooltip_unmute: 'Unmute Alert',
            tooltip_mute: 'Mute Alert',
            tooltip_update_spawn: 'Update Spawn',
            tooltip_reset_time: 'Reset Time',
            tooltip_undo: 'Undo',
            tooltip_close: 'Close',
            tooltip_save: 'Save',
            tooltip_cancel: 'Cancel',
            tooltip_passwords: 'Manage Passwords',
            tab_display: 'Display',
            tab_audio: 'Audio',
            tab_invasion: 'Invasion',
            tab_events: 'Events',
            tab_admin: 'Admin',
            system_label: 'System:',
            tab_passwords: 'System Passwords',
            tab_guest: 'Guest Access',
            tab_sheets: 'Google Sheets',
            pre_spawn_toast: '⚠️ Boss Alert — {name} is about to spawn!',
            rift_opened_toast: '🌀 {name} opened (PURPLE)',
            verify_admin_title: '🛡️ Admin Verification',
            verify_admin_desc: 'Currently in Member/Guest mode. Please enter Admin password to unlock:',
            verify_admin_ph: 'Current Admin password',
            verify_btn_title: 'Verify Admin',
            verify_btn: '🔓 Verify',
            admin_pwd_label: '🛡️ Admin Password',
            admin_badge: 'System Control',
            admin_pwd_ph: 'New password (min 8 chars)',
            admin_pwd_hint: 'For Admin mode: record boss kill times, add/delete bosses, manage events',
            member_pwd_label: '👥 Member Password',
            member_badge: 'View Access',
            member_pwd_ph: 'New password (min 8 chars)',
            member_pwd_hint: 'For clan members: view boss timetable, countdown timers, and audio alerts',
            pwd_cloud_notice: 'Changes will sync to Firebase Cloud automatically',
            cancel_btn: 'Cancel',
            save_pwd_btn: '💾 Save Passwords',
            save_admin_pwd_btn: '💾 Save Admin password',
            save_member_pwd_btn: '💾 Save Member password',
            member_pwd_main_note: 'This is the main server\'s Member password. Each other server sets its own on its own page.',
            member_pwd_server_note: 'This password opens only this server. The main server and other servers keep their own.',
            guest_section_title: 'Generate Temporary Passwords (Guest Access)',
            guest_label_field: 'Name / Note',
            guest_label_ph: 'e.g. Guest #1 / Friend',
            guest_duration_field: 'Expiration Duration',
            guest_dur_1: '1 Hour (1 hr)',
            guest_dur_6: '6 Hours (6 hrs)',
            guest_dur_12: '12 Hours (12 hrs)',
            guest_dur_24: '1 Day (24 hrs)',
            guest_dur_72: '3 Days (72 hrs)',
            guest_dur_168: '7 Days (1 week)',
            guest_pwd_field: 'Guest Password (or generate random)',
            guest_pwd_ph: 'Type password or generate random',
            guest_random_btn: '🎲 Random',
            guest_create_btn: '➕ Create',
            guest_table_title: '📋 All Temporary Passwords',
            guest_refresh_btn: '🔄 Refresh',
            guest_col_name: 'Name / Note',
            guest_col_pwd: 'Password',
            guest_col_expires: 'Expires',
            guest_col_status: 'Status',
            guest_col_action: 'Actions',
            guest_loading: 'Loading...',
            sheets_lock_title: 'Protected Configuration Area',
            sheets_lock_desc: 'Parallel Google Sheets database settings are protected. Enter password to access:',
            sheets_lock_ph: 'Enter password...',
            sheets_unlock_btn: '🔓 Unlock',
            sheets_unlocked_badge: '🔓 Unlocked',
            sheets_lock_btn: '🔒 Lock',
            sheets_url_label: '🌐 Google Apps Script Web App URL',
            sheets_url_hint: 'Web app URL from Google Sheets Deployment (must end with /exec)',
            sheets_token_label: '🔑 Secret Token',
            sheets_token_hint: 'Must match SHEETS_SECRET_TOKEN in Apps Script → Project Settings → Script Properties. Blank = keep the saved token.',
            sheets_mirror_label: 'Enable Parallel Mirror',
            sheets_mirror_hint: 'Sync bosses and events to Google Sheets in background on every update',
            sheets_failover_label: 'Enable Auto Failover',
            sheets_failover_hint: 'Serve data from Google Sheets if Firebase is offline or quota exceeded',
            sheets_test_btn: '⚡ Test Connection',
            sheets_sync_btn: '🔄 Sync All Now',
            sheets_save_btn: '💾 Save Settings',
            sheets_script_guide: '📖 <b>Script file:</b> located at <code>google_apps_script/Code.gs</code> with guide in <code>google_apps_script/README.md</code>',
            boss_font_color: 'Boss Font Color',
            event_font_color: 'Event Font Color',
            color_preview: 'Preview',
            color_default: 'Default',
            color_custom: 'Custom Color',
            invasion_sync_admin_only: '🔒 Admin Only (Synced to all screens)',
            invasion_sync_all: '🌐 Synced to all screens',
            download_app_tooltip: 'Download Windows Desktop App (HUD Overlay)',
            download_modal_title: 'Boss Tracker for Windows',
            download_modal_badge: 'Windows Installer (Setup)',
            download_feat_hud: 'Mini HUD Overlay: In-game floating boss timer on top of Lineage 2',
            download_feat_clickthrough: 'Click-Through Mode: Press Alt+F12 to click through into the game without stealing focus',
            download_feat_audio: 'Integrated Audio: Spawn and pre-spawn alerts directly on your desktop',
            download_feat_light: 'Easy install: desktop shortcut, Start Menu entry, and in-app auto-update',
            download_modal_cta: '📥 Install on Windows (Setup .exe)',
            download_modal_portable: '📦 Portable (.zip)',
            download_modal_close: 'Close',
            download_app_update_tooltip: '✨ New update available: v{version} (Click to download)'
        },
        th: {
            lang_code: 'TH',
            lang_toggle_title: 'ภาษา: ไทย (กดเพื่อเปลี่ยนเป็น English)',
            search_placeholder: 'ค้นหา...',
            bosses_tab: 'บอส',
            invasion_tab: 'สงครามบุกรุก',
            events_tab: 'กิจกรรม',
            show_muted: 'แสดงรายการปิดเสียง',
            hide_muted: 'ซ่อนรายการปิดเสียง',
            settings: 'ตั้งค่า',
            boss_font_color: 'สีตัวอักษรบอส',
            event_font_color: 'สีตัวอักษรกิจกรรม',
            color_preview: 'ตัวอย่าง',
            color_default: 'ค่าเริ่มต้น',
            color_custom: 'เลือกสีเอง',
            invasion_sync_admin_only: '🔒 เฉพาะผู้ดูแลระบบ (ซิงค์กับทุกจอ)',
            invasion_sync_all: '🌐 ซิงค์กับทุกจอ',
            audio_status_connected: 'เสียงเรียลไทม์เชื่อมต่อแล้ว',
            audio_status_fallback: 'เสียงเชื่อมต่อสำรอง',
            audio_status_connecting: 'กำลังเชื่อมต่อเสียง...',
            audio_status_blocked: 'เบราว์เซอร์บล็อกเสียง กรุณากดอีกครั้ง',
            audio_status_enable: 'เปิดเสียงแจ้งเตือน',
            tz_title: 'เขตเวลา GMT+{offset} (กดเพื่อสลับ)',
            tz_notice: '🕐 เปลี่ยนเขตเวลาเป็น GMT+{offset}',
            guest_badge_title: 'เข้าใช้งานด้วยรหัสชั่วคราว',
            spawn_soon_notice: '🔔 บอสใกล้เกิด — {name} จะเกิดใน {min} นาที',
            spawned_notice: '🔥 บอสเกิดแล้ว — {name} เกิดแล้ว!',
            offline_notice: '⚠️ ออฟไลน์ — การเชื่อมต่อขาดหาย',
            lang_switched: '🌐 เปลี่ยนภาษาเป็น ภาษาไทย เรียบร้อย',
            tooltip_kill_now: 'บันทึกเวลาตายตอนนี้ (คลิก 2 ครั้ง)',
            tooltip_confirm_kill: 'คลิกครั้งที่ 2 เพื่อยืนยันเวลาตาย',
            tooltip_still_alive_2x: 'บอสยังไม่ตาย (คลิก 2 ครั้ง)',
            tooltip_spawn_5m: 'บอสเกิดใน 5 นาที (คลิก 2 ครั้ง)',
            tooltip_spawn_1m: 'บอสเกิดใน 1 นาที (คลิก 2 ครั้ง)',
            tooltip_not_spawned: 'บอสยังไม่เกิด (คลิก 2 ครั้ง)',
            tooltip_still_alive_once: 'ตั้งสถานะบอสยังไม่ตาย',
            tooltip_spawn_5m_once: 'ตั้งให้บอสเกิดใน 5 นาที',
            tooltip_spawn_1m_once: 'ตั้งให้บอสเกิดใน 1 นาที',
            tooltip_not_spawned_once: 'ตั้งสถานะบอสยังไม่เกิด',
            tooltip_rift_spawned: 'Dungeon opened (next lobby 6 h after the close)', // rift: English only (owner)
            tooltip_rift_not_spawned: 'Dungeon did not open (next lobby after the Not opened gap)',
            tooltip_rift_adjust: 'Adjust rift time (open or real close)',
            tooltip_action_applied: 'ดำเนินการแล้ว',
            tooltip_event_done: 'กิจกรรมเสร็จแล้ว (กด 2 ครั้ง)',
            tooltip_skip_today: 'ข้ามกิจกรรมวันนี้ (กด 2 ครั้ง)',
            tooltip_pin_still_alive: 'ปักหมุดว่ายังไม่จบ (กด 2 ครั้ง)',
            tooltip_confirm_2nd: 'กดครั้งที่ 2 เพื่อยืนยัน',
            tooltip_pre_spawn_notify: 'ดับเบิลคลิกชื่อบอสเพื่อแจ้งเตือนสมาชิก',
            tooltip_pre_spawn_clear: 'ดับเบิลคลิกชื่อบอสเพื่อยกเลิกการแจ้งเตือน',
            tooltip_edit_boss: 'แก้ไขบอส',
            tooltip_delete_boss: 'ลบบอส',
            tooltip_delete: 'ลบ',
            tooltip_custom_kill: 'กำหนดเวลาตายเอง',
            tooltip_more_options: 'ตัวเลือกเพิ่มเติม',
            tooltip_advance_cycle: 'ข้ามรอบ',
            tooltip_unpin: 'ยกเลิกปักหมุด',
            tooltip_pin: 'ปักหมุด',
            tooltip_unmute: 'เปิดเสียงแจ้งเตือน',
            tooltip_mute: 'ปิดเสียงแจ้งเตือน',
            tooltip_update_spawn: 'อัปเดตเวลาเกิด',
            tooltip_reset_time: 'รีเซ็ตเวลา',
            tooltip_undo: 'ย้อนกลับ',
            tooltip_close: 'ปิด',
            tooltip_save: 'บันทึก',
            tooltip_cancel: 'ยกเลิก',
            tooltip_passwords: 'จัดการรหัสผ่าน',
            tab_display: 'การแสดงผล',
            tab_audio: 'เสียงแจ้งเตือน',
            tab_invasion: 'สงครามบุกรุก',
            tab_events: 'กิจกรรม',
            tab_admin: 'ผู้ดูแลระบบ',
            system_label: 'ระบบ:',
            tab_passwords: 'รหัสผ่านระบบ',
            tab_guest: 'ไอดีชั่วคราว (Guest)',
            tab_sheets: 'Google Sheets',
            pre_spawn_toast: '⚠️ แจ้งเตือนบอส — {name} กำลังจะเกิด!',
            rift_opened_toast: '🌀 {name} opened (PURPLE)', // rift: English only (owner)
            verify_admin_title: '🛡️ ยืนยันตัวตนผู้ดูแลระบบ',
            verify_admin_desc: 'ปัจจุบันอยู่ในโหมด สมาชิก/ผู้เยี่ยมชม กรุณากรอกรหัสผ่าน Admin เพื่อปลดล็อก:',
            verify_admin_ph: 'รหัสผ่าน Admin ปัจจุบัน',
            verify_btn_title: 'ยืนยัน Admin',
            verify_btn: '🔓 ยืนยัน',
            admin_pwd_label: '🛡️ รหัสผ่าน Admin',
            admin_badge: 'ควบคุมระบบ',
            admin_pwd_ph: 'รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)',
            admin_pwd_hint: 'สำหรับโหมด Admin: บันทึกเวลาตาย เพิ่ม/ลบบอส และจัดการกิจกรรม',
            member_pwd_label: '👥 รหัสผ่าน Member',
            member_badge: 'ดูข้อมูล',
            member_pwd_ph: 'รหัสผ่านใหม่ (อย่างน้อย 8 ตัวอักษร)',
            member_pwd_hint: 'สำหรับสมาชิกแคลน: ดูตารางเวลาบอส นับถอยหลัง และรับเสียงแจ้งเตือน',
            pwd_cloud_notice: 'การเปลี่ยนแปลงจะซิงค์ไปยัง Firebase Cloud อัตโนมัติ',
            cancel_btn: 'ยกเลิก',
            save_pwd_btn: '💾 บันทึกรหัสผ่าน',
            save_admin_pwd_btn: '💾 บันทึกรหัส Admin',
            save_member_pwd_btn: '💾 บันทึกรหัส Member',
            member_pwd_main_note: 'นี่คือรหัส Member ของเซิร์ฟหลัก เซิร์ฟอื่นตั้งรหัสของตัวเองในหน้าเซิร์ฟนั้น',
            member_pwd_server_note: 'รหัสนี้เข้าได้เฉพาะเซิร์ฟนี้ เซิร์ฟหลักและเซิร์ฟอื่นใช้รหัสของตัวเอง',
            guest_section_title: 'สร้างรหัสผ่านชั่วคราว (Guest Access)',
            guest_label_field: 'ชื่อผู้ใช้ / บันทึกช่วยจำ',
            guest_label_ph: 'เช่น Guest #1 / เพื่อน',
            guest_duration_field: 'ระยะเวลาหมดอายุ',
            guest_dur_1: '1 ชั่วโมง (1 ชม.)',
            guest_dur_6: '6 ชั่วโมง (6 ชม.)',
            guest_dur_12: '12 ชั่วโมง (12 ชม.)',
            guest_dur_24: '1 วัน (24 ชม.)',
            guest_dur_72: '3 วัน (72 ชม.)',
            guest_dur_168: '7 วัน (1 สัปดาห์)',
            guest_pwd_field: 'รหัสผ่าน Guest (หรือสุ่มอัตโนมัติ)',
            guest_pwd_ph: 'พิมพ์รหัสผ่าน หรือกดสุ่ม',
            guest_random_btn: '🎲 สุ่ม',
            guest_create_btn: '➕ สร้าง',
            guest_table_title: '📋 รายการรหัสผ่านชั่วคราวทั้งหมด',
            guest_refresh_btn: '🔄 รีเฟรช',
            guest_col_name: 'ชื่อ / หมายเหตุ',
            guest_col_pwd: 'รหัสผ่าน',
            guest_col_expires: 'หมดอายุ',
            guest_col_status: 'สถานะ',
            guest_col_action: 'การกระทำ',
            guest_loading: 'กำลังโหลด...',
            sheets_lock_title: 'พื้นที่ตั้งค่าที่มีการป้องกัน',
            sheets_lock_desc: 'การตั้งค่าฐานข้อมูลคู่ขนาน Google Sheets ถูกป้องกัน กรุณากรอกรหัสผ่านเพื่อเข้าใช้งาน:',
            sheets_lock_ph: 'กรอกรหัสผ่าน...',
            sheets_unlock_btn: '🔓 ปลดล็อก',
            sheets_unlocked_badge: '🔓 ปลดล็อกแล้ว',
            sheets_lock_btn: '🔒 ล็อก',
            sheets_url_label: '🌐 Google Apps Script Web App URL',
            sheets_url_hint: 'URL เว็บแอปจากการ Deploy ใน Google Sheets (ต้องลงท้ายด้วย /exec)',
            sheets_token_label: '🔑 Secret Token',
            sheets_token_hint: 'ต้องตรงกับ SHEETS_SECRET_TOKEN ใน Apps Script → การตั้งค่าโปรเจ็กต์ → พร็อพเพอร์ตี้ของสคริปต์ ว่างไว้ = ใช้รหัสเดิม',
            sheets_mirror_label: 'เปิดการคัดลอกฐานข้อมูลคู่ขนาน',
            sheets_mirror_hint: 'ซิงค์บอสและกิจกรรมไปยัง Google Sheets ในเบื้องหลังทุกครั้งที่มีการอัปเดต',
            sheets_failover_label: 'เปิดการสลับสายข้อมูลอัตโนมัติ (Auto Failover)',
            sheets_failover_hint: 'ดึงข้อมูลจาก Google Sheets หาก Firebase ออฟไลน์หรือโควตาเต็ม',
            sheets_test_btn: '⚡ ทดสอบการเชื่อมต่อ',
            sheets_sync_btn: '🔄 ซิงค์ข้อมูลทั้งหมดเดี๋ยวนี้',
            sheets_save_btn: '💾 บันทึกการตั้งค่า',
            sheets_script_guide: '📖 <b>ไฟล์สคริปต์:</b> อยู่ที่ <code>google_apps_script/Code.gs</code> พร้อมคู่มือใน <code>google_apps_script/README.md</code>',
            download_app_tooltip: 'ดาวน์โหลดแอปเดสก์ท็อป Windows (HUD Overlay)',
            download_modal_title: 'Boss Tracker สำหรับ Windows',
            download_modal_badge: 'ตัวติดตั้ง Windows (Setup)',
            download_feat_hud: 'Mini HUD Overlay: หน้าต่างลอยแสดงเวลานับถอยหลังบอสทับบนเกม Lineage 2',
            download_feat_clickthrough: 'โหมดคลิกทะลุ: กดปุ่ม Alt+F12 เพื่อคลิกทะลุเข้าเกมได้ 100% ไม่กวนการเล่น',
            download_feat_audio: 'ระบบเสียงเตือน: แจ้งเตือนบอสเกิดและเตือนล่วงหน้าตรงถึงเดสก์ท็อป',
            download_feat_light: 'ติดตั้งง่าย: มีไอคอนบนหน้าจอและเมนู Start พร้อมอัปเดตอัตโนมัติในแอป',
            download_modal_cta: '📥 ติดตั้งลงวินโดวส์ (Setup .exe มีไอคอนหน้าจอ)',
            download_modal_portable: '📦 โหมดพกพา (.zip)',
            download_modal_close: 'ปิดหน้าต่าง',
            download_app_update_tooltip: '✨ มีอัปเดตใหม่เวอร์ชัน v{version} (คลิกเพื่อดาวน์โหลด)'
        }
    };

    function getLanguage() {
        const stored = localStorage.getItem('tracker_lang');
        if (stored === 'th' || stored === 'en') return stored;
        return 'en';
    }

    function setLanguage(lang) {
        if (lang !== 'en' && lang !== 'th') lang = 'en';
        localStorage.setItem('tracker_lang', lang);
        document.documentElement.lang = lang === 'th' ? 'th-TH' : 'en-GB';
        updateLanguageButton();
        updateTimezoneButton();
        updateStatus();
        if (typeof window.updateFbBadge === 'function') window.updateFbBadge();
        if (window.attachAdminSettingsToReactDialog && document.querySelector('[role="dialog"]')) {
            window.attachAdminSettingsToReactDialog();
        }
        translateVisibleUi();
        enhanceUi();
        if (window.electronAPI && typeof window.electronAPI.syncLanguage === 'function') {
            window.electronAPI.syncLanguage(lang);
        }
        // Phone alerts (push-notifications.js) follow the dashboard language.
        try { window.dispatchEvent(new CustomEvent('tracker:languagechange', { detail: { lang } })); } catch (_) {}
    }
    try {
        document.documentElement.lang = getLanguage() === 'th' ? 'th-TH' : 'en-GB';
    } catch (_) {}

    function t(key, params) {
        const lang = getLanguage();
        let str = (I18N[lang] && I18N[lang][key]) || (I18N.en && I18N.en[key]) || key;
        if (params) {
            for (const [k, v] of Object.entries(params)) {
                str = str.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
            }
        }
        return str;
    }

    // Shared clock for actions that must be consistent across user devices.
    // The offset is refreshed from /poll; countdown rendering remains local.
    window.getTrackerServerNow = function () {
        return new Date(Date.now() + state.serverOffset);
    };

    // React's production bundle contains presentation text directly. Keep one
    // reversible dictionary here so the language button also updates screens
    // that are rendered after the initial page load (settings, menus and toasts).
    const SYSTEM_TEXT = [
        ['Settings', 'ตั้งค่า'], ['Customize your tracker', 'ปรับแต่งตัวติดตามของคุณ'],
        ['Appearance', 'รูปลักษณ์'], ['Layout', 'เค้าโครง'], ['Font', 'แบบอักษร'],
        ['Text size', 'ขนาดตัวอักษร'], ['Row information', 'ข้อมูลในแถว'],
        ['Table UX', 'การใช้งานตาราง'], ['Sound effects', 'เอฟเฟกต์เสียง'],
        ['Timing & volume', 'เวลาและระดับเสียง'], ['Invasion options', 'ตัวเลือกสงครามบุกรุก'],
        ['Boss colour', 'สีบอส'], ['Position', 'ตำแหน่ง'], ['Before', 'ก่อน'], ['After', 'หลัง'],
        ['Own column', 'แยกคอลัมน์'], ['Disabled', 'ปิดใช้งาน'],
        ['Split invasion table', 'แยกตารางสงครามบุกรุก'], ['Label source', 'แหล่งที่มาของป้าย'],
        ['Badge label', 'ข้อความบนป้าย'], ['Emoji', 'อีโมจิ'], ['Example', 'ตัวอย่าง'],
        ['Alert before spawn', 'แจ้งเตือนก่อนเกิด'], ['Boss alert sound', 'เสียงแจ้งเตือนบอส'],
        ['Just-spawned sound', 'เสียงเมื่อบอสเกิด'], ['Pre-spawn alert', 'เสียงเตือนก่อนเกิด'],
        ['Action button tooltips', 'คำอธิบายปุ่มการทำงาน'],
        ['Show tooltips when hovering action buttons', 'แสดงคำอธิบายเมื่อชี้ปุ่มการทำงาน'],
        ['Row Actions', 'ปุ่มการทำงานในแถว'], ['Hover to reveal actions', 'ชี้เมาส์เพื่อแสดงปุ่ม'],
        ['Hides row buttons until you hover the row', 'ซ่อนปุ่มในแถวจนกว่าจะชี้เมาส์'],
        ['Split spawn status buttons', 'แยกปุ่มสถานะการเกิด'],
        ['Replaces kill buttons with status shortcuts', 'แทนปุ่มบันทึกเวลาตายด้วยปุ่มสถานะลัด'],
        ['Configured Events', 'กิจกรรมที่ตั้งค่าไว้'], ['No events configured yet.', 'ยังไม่มีกิจกรรมที่ตั้งค่า'],
        ['Event management is available to admins.', 'การจัดการกิจกรรมสำหรับผู้ดูแลระบบเท่านั้น'],
        ['Add Boss', 'เพิ่มบอส'], ['Edit Boss', 'แก้ไขบอส'], ['Delete Boss', 'ลบบอส'],
        ['Boss Name', 'ชื่อบอส'], ['Name', 'ชื่อ'], ['Location', 'สถานที่'],
        ['Interval (HH:MM)', 'รอบเวลา (ชม.:นาที)'], ['Chance (%)', 'โอกาส (%)'],
        ['Last Kill Time', 'เวลาตายล่าสุด'], ['Next Spawn Time', 'เวลาเกิดถัดไป'],
        ['Time killed', 'เวลาที่ตาย'], ['Update spawn', 'อัปเดตเวลาเกิด'],
        ['Still alive', 'ยังไม่ตาย'], ['Still alive — pinned', 'ยังไม่ตาย — ปักหมุด'],
        ['Not spawned', 'ยังไม่เกิด'], ['Pre-spawning', 'กำลังเตรียมเกิด'],
        ['Maintenance', 'ปิดปรับปรุง'], ['Post Maintenance Mode', 'โหมดหลังปิดปรับปรุง'],
        ['Reset Boss Time', 'รีเซ็ตเวลาบอส'], ['Maintenance End Time', 'เวลาสิ้นสุดการปิดปรับปรุง'],
        ['Delay (h / m)', 'เวลาหน่วง (ชม. / นาที)'], ['Spawns', 'เวลาเกิด'],
        ['Copy delay', 'คัดลอกเวลาหน่วง'], ['Save Config', 'บันทึกการตั้งค่า'],
        ['Copied delay from', 'คัดลอกเวลาหน่วงจาก'],
        ['Select a boss name below; Paste appears only on that row.', 'เลือกชื่อบอสปลายทางด้านล่าง แล้วปุ่มวางจะปรากฏเฉพาะแถวนั้น'],
        ['Select as paste destination', 'เลือกเป็นบอสปลายทาง'],
        ['Paste copied delay here', 'วางเวลาหน่วงที่บอสตัวนี้'],
        ['Apply Reset Boss Time', 'ใช้การรีเซ็ตเวลาบอส'],
        ['Normal', 'ปกติ'], ['Invasion boss', 'บอสสงครามบุกรุก'],
        ['Schedule', 'ตารางเวลา'], ['Occurs On', 'วันที่เกิด'], ['Days', 'วัน'],
        ['Event Name', 'ชื่อกิจกรรม'], ['Event Time', 'เวลากิจกรรม'],
        ['Time for Today', 'เวลาสำหรับวันนี้'], ['Name for Today', 'ชื่อสำหรับวันนี้'],
        ['This only affects today\'s occurrence.', 'มีผลเฉพาะกิจกรรมของวันนี้'],
        ['Send announcement', 'ส่งประกาศ'], ['Type your message…', 'พิมพ์ข้อความ…'],
        ['Urgent', 'เร่งด่วน'], ['Clear for all', 'ล้างสำหรับทุกคน'],
        ['Resend alert sound', 'ส่งเสียงแจ้งเตือนอีกครั้ง'], ['Force all users to reload their page', 'บังคับให้ผู้ใช้ทุกคนโหลดหน้าใหม่'],
        ['Search bosses by name or location', 'ค้นหาชื่อบอสหรือสถานที่'],
        ['Search…', 'ค้นหา…'], ['No results', 'ไม่พบผลลัพธ์'], ['No bosses', 'ไม่พบบอส'],
        ['Loading…', 'กำลังโหลด…'], ['Close', 'ปิด'], ['Cancel', 'ยกเลิก'],
        ['Save', 'บันทึก'], ['Delete', 'ลบ'], ['Undo', 'ย้อนกลับ'],
        ['None', 'ไม่มี'], ['Preview', 'ตัวอย่าง'], ['Customise', 'ปรับแต่ง'],
        ['Download desktop app', 'ดาวน์โหลดแอปเดสก์ท็อป'], ['Get App', 'ดาวน์โหลดแอป'],
        ['[AUTO] time may not be accurate', '[อัตโนมัติ] เวลาอาจไม่แม่นยำ'],
        ['Manually updated <2 min ago', 'อัปเดตด้วยตนเองไม่ถึง 2 นาที'],
        ['[MAINTENANCE] time not yet updated', '[ปิดปรับปรุง] เวลายังไม่ได้อัปเดต'],
        ['(optional)', '(ไม่บังคับ)'], ['(disabled)', '(ปิดใช้งาน)']
    ];

    const SYSTEM_TEXT_LOOKUP = {
        en: new Map(SYSTEM_TEXT.map(([en, th]) => [th, en])),
        th: new Map(SYSTEM_TEXT.map(([en, th]) => [en, th]))
    };

    function translatedSystemValue(text, lookup) {
        const exact = lookup.get(text);
        if (exact) return exact;
        const lang = getLanguage();
        let match = text.match(/^(Save Config|บันทึกการตั้งค่า) \((\d+\/\d+)\)$/);
        if (match) return `${lang === 'th' ? 'บันทึกการตั้งค่า' : 'Save Config'} (${match[2]})`;
        match = text.match(/^(Apply Reset Boss Time|ใช้การรีเซ็ตเวลาบอส) \((\d+\/\d+)\)$/);
        if (match) return `${lang === 'th' ? 'ใช้การรีเซ็ตเวลาบอส' : 'Apply Reset Boss Time'} (${match[2]})`;
        return null;
    }

    function translateSystemText() {
        const lookup = SYSTEM_TEXT_LOOKUP[getLanguage()];
        const roots = document.querySelectorAll('[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper], .fixed');
        for (const root of roots) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
                const parent = node.parentElement;
                // The boss report has its own EN/TH switch, so leave its text alone.
                if (!parent || parent.closest('script, style, textarea, tbody, #boss-report-overlay')) continue;
                if (parent.classList.contains('truncate') && parent.classList.contains('text-[11px]') && node === parent.firstChild) continue;
                const raw = node.nodeValue || '';
                const text = raw.trim();
                const translated = translatedSystemValue(text, lookup);
                if (translated) node.nodeValue = raw.replace(text, translated);
            }
        }

        for (const element of document.querySelectorAll('input[placeholder], textarea[placeholder]')) {
            const translated = translatedSystemValue((element.placeholder || '').trim(), lookup);
            if (translated) element.placeholder = translated;
        }
        for (const element of document.querySelectorAll('[aria-label], [data-unified-tooltip], [title]')) {
            if (element.closest('tbody, #boss-report-overlay')) continue;
            for (const attribute of ['aria-label', 'data-unified-tooltip', 'title']) {
                const value = element.getAttribute(attribute);
                if (!value) continue;
                const translated = translatedSystemValue(value.trim(), lookup);
                if (translated) element.setAttribute(attribute, translated);
            }
        }
    }

    window.getLanguage = getLanguage;
    window.setLanguage = setLanguage;
    window.t = t;

    function ensureStatusButton() {
        if (document.getElementById('realtime-audio-status')) return;
        const style = document.createElement('style');
        style.textContent = `
            @keyframes realtimeBossPulse {
                0%, 100% { background-color: rgba(220, 38, 38, .12); box-shadow: inset 0 0 0 1px rgba(239, 68, 68, .25); }
                50% { background-color: rgba(239, 68, 68, .48); box-shadow: inset 0 0 0 2px #f87171, 0 0 18px rgba(239, 68, 68, .7); }
            }
            .realtime-pre-spawn-flash { animation: realtimeBossPulse .8s ease-in-out infinite !important; }
            #compact-system-controls {
                display: inline-flex;
                align-items: center;
                gap: 3px;
                min-width: 0;
                margin-left: 2px;
                padding-left: 3px;
                border-left: 1px solid rgba(255,255,255,.08);
                overflow: visible !important;
                white-space: nowrap;
                flex-shrink: 0 !important;
            }
            #compact-system-controls .compact-system-control {
                position: relative !important;
                inset: auto !important;
                display: inline-flex !important;
                align-items: center !important;
                justify-content: center !important;
                width: 20px !important;
                height: 20px !important;
                min-width: 20px !important;
                margin: 0 !important;
                padding: 0 !important;
                border: 0 !important;
                border-radius: 5px !important;
                background: transparent !important;
                color: rgba(255,255,255,.55) !important;
                box-shadow: none !important;
                animation: none !important;
                backdrop-filter: none !important;
                font: 11px/1 system-ui !important;
                cursor: pointer;
                opacity: 1 !important;
                transform: none !important;
            }
            #compact-system-controls .compact-system-control:hover {
                background: rgba(255,255,255,.07) !important;
                color: rgba(255,255,255,.92) !important;
            }
            #compact-system-controls .compact-system-control[hidden] { display: none !important; }
            #compact-system-controls #header-firebase-status-badge,
            #compact-system-controls #header-version-control,
            #compact-system-controls #header-timezone-control,
            #compact-system-controls #header-language-control {
                width: auto !important;
                min-width: 0 !important;
                max-width: none !important;
                height: 22px !important;
                padding: 0 6px !important;
                gap: 4px !important;
                border: 1px solid rgba(255,255,255,.16) !important;
                border-radius: 6px !important;
                background: rgba(255,255,255,.055) !important;
                font: 600 9px/1 system-ui !important;
                letter-spacing: 0 !important;
                flex: 0 0 auto !important;
            }
            #compact-system-controls #header-language-control {
                color: #38bdf8 !important;
                font-weight: 700 !important;
                min-width: 44px !important;
                cursor: pointer;
            }
            #compact-system-controls #header-language-control:hover {
                background: rgba(56, 189, 248, 0.16) !important;
                border-color: rgba(56, 189, 248, 0.35) !important;
                color: #7dd3fc !important;
            }
            #compact-system-controls #header-firebase-status-badge .system-badge-label,
            #compact-system-controls #header-version-control .system-badge-label,
            #compact-system-controls #header-timezone-control .system-badge-label,
            #compact-system-controls #header-language-control .system-badge-label {
                display: block;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #compact-system-controls #header-firebase-status-badge[data-status="connected"] { color: #34d399 !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="google_sheets"] { color: #34d399 !important; border-color: rgba(52, 211, 153, 0.45) !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="local"] { color: #fbbf24 !important; border-color: rgba(251, 191, 36, 0.45) !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="connecting"] { color: #60a5fa !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="stale"] { color: #fbbf24 !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="quota_exceeded"],
            #compact-system-controls #header-firebase-status-badge[data-status="configuration_error"] { color: #f87171 !important; }
            #compact-system-controls #header-firebase-status-badge[data-status="offline"] { color: #f59e0b !important; }
            #compact-system-controls #header-download-app-control {
                width: auto !important;
                min-width: 44px !important;
                padding: 0 6px !important;
                color: #93c5fd !important;
                background: rgba(59, 130, 246, 0.12) !important;
                border: 1px solid rgba(59, 130, 246, 0.3) !important;
                border-radius: 6px !important;
            }
            #compact-system-controls #header-download-app-control:hover {
                background: rgba(59, 130, 246, 0.25) !important;
                border-color: rgba(59, 130, 246, 0.55) !important;
            }
            #compact-system-controls #header-timezone-control {
                width: 58px !important;
                min-width: 58px !important;
                max-width: 58px !important;
                flex: 0 0 58px !important;
                color: #fbbf24 !important;
            }
            #compact-system-controls #header-timezone-control .system-badge-label {
                overflow: visible;
                text-overflow: clip;
            }
            #compact-system-controls #pwd-pill-label { display: none !important; }
            #admin-pwd-floating-bar, #top-floating-status-bar { display: none !important; }

            /* Style #1 Universal Balloon Tooltip */
            #custom-unified-tooltip {
                position: fixed;
                z-index: 999999;
                pointer-events: none;
                background: var(--primary, #d97706);
                color: var(--primary-foreground, #09090b);
                font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
                font-size: 12px;
                font-weight: 400;
                line-height: 16px;
                padding: 6px 12px;
                border-radius: 6px;
                white-space: nowrap;
                opacity: 0;
                transform: scale(0.95);
                transition: opacity 0.15s ease-out, transform 0.15s ease-out;
                display: none;
                max-width: 384px;
            }
            #custom-unified-tooltip.active {
                display: block;
                opacity: 1;
                transform: scale(1);
            }
            #custom-unified-tooltip .custom-unified-tooltip-arrow {
                position: absolute;
                width: 10px;
                height: 10px;
                background: var(--primary, #d97706);
                border-radius: 2px;
                transform: rotate(45deg);
            }
            #custom-unified-tooltip[data-side="top"] .custom-unified-tooltip-arrow {
                bottom: -5px;
            }
            #custom-unified-tooltip[data-side="bottom"] .custom-unified-tooltip-arrow {
                top: -5px;
            }

            @media (max-width: 430px) {
                #compact-system-controls { gap: 2px; }
                #compact-system-controls #header-firebase-status-badge,
                #compact-system-controls #header-version-control,
                #compact-system-controls #header-timezone-control,
                #compact-system-controls #header-language-control { padding-inline: 4px !important; font-size: 8px !important; }
            }
        `;
        document.head.appendChild(style);
        ensureUnifiedTooltip();
        const button = document.createElement('button');
        button.id = 'realtime-audio-status';
        button.type = 'button';
        button.textContent = '🔇';
        button.setAttribute('data-unified-tooltip', t('audio_status_enable'));
        button.setAttribute('aria-label', t('audio_status_enable'));
        button.className = 'compact-system-control';
        button.addEventListener('click', unlockAudio);
        document.body.appendChild(button);
        ensureTimezoneButton();
        ensureLanguageButton();
        ensureDownloadAppButton();
        updateStatus();
    }

    function ensureUnifiedTooltip() {
        if (document.getElementById('custom-unified-tooltip')) return;
        const tooltip = document.createElement('div');
        tooltip.id = 'custom-unified-tooltip';
        tooltip.className = 'custom-unified-tooltip';
        tooltip.setAttribute('role', 'tooltip');
        tooltip.setAttribute('aria-hidden', 'true');
        tooltip.innerHTML = '<span class="custom-unified-tooltip-arrow"></span><span class="custom-unified-tooltip-text"></span>';
        document.body.appendChild(tooltip);
    }

    function selectedTimezoneOffset() {
        return localStorage.getItem('dashboard.timeZoneOffset') === '8' ? 8 : 7;
    }

    function ensureTimezoneButton() {
        if (document.getElementById('header-timezone-control')) return;
        const button = document.createElement('button');
        button.id = 'header-timezone-control';
        button.type = 'button';
        button.className = 'compact-system-control no-drag';
        button.addEventListener('click', () => {
            const next = selectedTimezoneOffset() === 7 ? 8 : 7;
            localStorage.setItem('dashboard.timeZoneOffset', String(next));
            updateTimezoneButton();
            applyTimezoneDisplay(true);
            showNotice(t('tz_notice', { offset: next }), false);
        });
        document.body.appendChild(button);
        updateTimezoneButton();
    }

    function updateTimezoneButton() {
        const button = document.getElementById('header-timezone-control');
        if (!button) return;
        const offset = selectedTimezoneOffset();
        button.innerHTML = `<span aria-hidden="true">🕐</span><span class="system-badge-label">GMT+${offset}</span>`;
        const titleText = t('tz_title', { offset });
        button.setAttribute('data-unified-tooltip', titleText);
        button.setAttribute('aria-label', titleText);
        button.removeAttribute('title');
    }

    function ensureLanguageButton() {
        if (document.getElementById('header-language-control')) return;
        const button = document.createElement('button');
        button.id = 'header-language-control';
        button.type = 'button';
        button.className = 'compact-system-control no-drag';
        button.addEventListener('click', () => {
            const next = getLanguage() === 'en' ? 'th' : 'en';
            setLanguage(next);
            showNotice(t('lang_switched'), false);
        });
        document.body.appendChild(button);
        updateLanguageButton();
    }

    function updateLanguageButton() {
        const button = document.getElementById('header-language-control');
        if (!button) return;
        const current = getLanguage();
        if (current === 'th') {
            button.innerHTML = '<span class="system-badge-label" style="font-weight:700; color:#38bdf8;">🌐 TH</span>';
        } else {
            button.innerHTML = '<span class="system-badge-label" style="font-weight:700; color:#38bdf8;">🌐 EN</span>';
        }
        const titleText = t('lang_toggle_title');
        button.setAttribute('data-unified-tooltip', titleText);
        button.setAttribute('aria-label', titleText);
        button.removeAttribute('title');
    }

function ensureDownloadAppButton() {
        if (document.getElementById('header-download-app-control')) return;
        const button = document.createElement('button');
        button.id = 'header-download-app-control';
        button.type = 'button';
        button.className = 'compact-system-control no-drag';
        button.addEventListener('click', () => {
            openDownloadAppModal();
        });
        document.body.appendChild(button);
        updateDownloadAppButton();
    }

    function updateDownloadAppButton() {
        const button = document.getElementById('header-download-app-control');
        if (!button) return;
        const currentVer = state.appVersion || '1.3.50';
        const dismissedVer = localStorage.getItem('bossTracker.dismissedAppUpdate');
        const hasUpdate = Boolean(state.appVersion && dismissedVer !== state.appVersion);

        if (hasUpdate) {
            button.innerHTML = `<span aria-hidden="true" style="color:#60a5fa;position:relative;display:inline-flex;align-items:center;">💻<span class="update-badge-dot" style="position:absolute;top:-4px;right:-5px;width:7px;height:7px;background:#ef4444;border-radius:50%;box-shadow:0 0 6px #ef4444;animation:pulse 1.5s infinite;"></span></span><span class="system-badge-label" style="font-weight:700; color:#93c5fd;">App</span>`;
            const titleText = t('download_app_update_tooltip', { version: currentVer });
            button.setAttribute('data-unified-tooltip', titleText);
            button.setAttribute('aria-label', titleText);
        } else {
            button.innerHTML = '<span aria-hidden="true" style="color:#60a5fa;">💻</span><span class="system-badge-label" style="font-weight:700; color:#93c5fd;">App</span>';
            const titleText = t('download_app_tooltip');
            button.setAttribute('data-unified-tooltip', titleText);
            button.setAttribute('aria-label', titleText);
        }
        button.removeAttribute('title');
    }

    function openDownloadAppModal() {
        const currentVer = state.appVersion || '1.3.50';
        try {
            localStorage.setItem('bossTracker.dismissedAppUpdate', currentVer);
        } catch (_) {}
        updateDownloadAppButton();
        const existing = document.getElementById('download-app-modal-overlay');
        if (existing) {
            existing.remove();
            return;
        }

        const overlay = document.createElement('div');
        overlay.id = 'download-app-modal-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.78);backdrop-filter:blur(5px);z-index:100005;display:flex;align-items:center;justify-content:center;padding:16px;animation:fadeIn 0.2s ease-out;';

        const defaultDownloadUrl = 'https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Setup.exe';
        const downloadUrl = (state.settings?.appDownloadUrl || localStorage.getItem('dashboard.appDownloadUrl') || defaultDownloadUrl).trim();

        overlay.innerHTML = `
            <div style="background:#0f172a;border:1px solid rgba(56,189,248,0.35);border-radius:14px;box-shadow:0 0 35px rgba(56,189,248,0.2), 0 20px 40px rgba(0,0,0,0.85);max-width:480px;width:100%;padding:22px;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;position:relative;">
                <button type="button" id="close-download-modal-btn" style="position:absolute;top:14px;right:14px;background:rgba(255,255,255,0.08);border:none;color:#94a3b8;width:28px;height:28px;border-radius:50%;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:14px;transition:all 0.2s;" onmouseover="this.style.color='#fff';this.style.background='rgba(255,255,255,0.18)'" onmouseout="this.style.color='#94a3b8';this.style.background='rgba(255,255,255,0.08)'">✕</button>
                
                <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
                    <div style="width:40px;height:40px;border-radius:10px;background:linear-gradient(135deg,#0284c7,#38bdf8);display:flex;align-items:center;justify-content:center;font-size:22px;box-shadow:0 0 15px rgba(56,189,248,0.5);">💻</div>
                    <div>
                        <h3 style="margin:0;font-size:16px;font-weight:700;color:#f8fafc;">${t('download_modal_title')}</h3>
                        <span style="display:inline-block;margin-top:3px;font-size:11px;font-weight:700;color:#38bdf8;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.3);padding:1px 7px;border-radius:999px;">${t('download_modal_badge')}</span>
                    </div>
                </div>

                <div style="margin:16px 0;display:flex;flex-direction:column;gap:9px;background:rgba(15,23,42,0.6);border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:12px;">
                    <div style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:#e2e8f0;">
                        <span style="font-size:15px;flex-shrink:0;">🪟</span>
                        <span>${t('download_feat_hud')}</span>
                    </div>
                    <div style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:#e2e8f0;">
                        <span style="font-size:15px;flex-shrink:0;">🖱️</span>
                        <span>${t('download_feat_clickthrough')}</span>
                    </div>
                    <div style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:#e2e8f0;">
                        <span style="font-size:15px;flex-shrink:0;">🔊</span>
                        <span>${t('download_feat_audio')}</span>
                    </div>
                    <div style="display:flex;align-items:flex-start;gap:8px;font-size:12.5px;color:#e2e8f0;">
                        <span style="font-size:15px;flex-shrink:0;">⚡</span>
                        <span>${t('download_feat_light')}</span>
                    </div>
                </div>

                <div style="display:flex;flex-direction:column;gap:8px;margin-top:16px;">
                    <a id="download-app-setup-link" href="${defaultDownloadUrl}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:flex;align-items:center;justify-content:center;gap:8px;background:linear-gradient(135deg,#0284c7,#2563eb);color:#ffffff;font-weight:700;font-size:13px;padding:10px 16px;border-radius:8px;box-shadow:0 0 18px rgba(37,99,235,0.4);border:1px solid rgba(147,197,253,0.3);transition:all 0.2s;">
                        <span>${t('download_modal_cta')}</span>
                    </a>
                    <div style="display:flex;gap:8px;">
                        <a href="https://github.com/tinnakornid2/Boss-time/releases/latest/download/BossTracker-Windows-Portable.zip" target="_blank" rel="noopener noreferrer" style="flex:1;text-decoration:none;display:flex;align-items:center;justify-content:center;gap:6px;background:rgba(255,255,255,0.08);color:#e2e8f0;font-weight:600;font-size:12px;padding:8px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.14);transition:all 0.2s;">
                            <span>${t('download_modal_portable')}</span>
                        </a>
                        <button type="button" id="dismiss-download-modal-btn" style="padding:8px 16px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.1);color:#94a3b8;font-weight:600;font-size:12px;border-radius:8px;cursor:pointer;">
                            ${t('download_modal_close')}
                        </button>
                    </div>
                </div>
            </div>
        `;

        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) overlay.remove();
        });
        overlay.querySelector('#close-download-modal-btn').addEventListener('click', () => overlay.remove());
        // Admin may override the installer link in settings; only accept https URLs
        if (/^https:\/\//i.test(downloadUrl)) overlay.querySelector('#download-app-setup-link').href = downloadUrl;
        overlay.querySelector('#dismiss-download-modal-btn').addEventListener('click', () => overlay.remove());
        // Inside the desktop app (Electron) a target=_blank link opens an empty window
        // instead of downloading. Download in place there; browsers keep the new tab.
        if (/Electron/i.test(navigator.userAgent)) {
            overlay.querySelectorAll('a[target="_blank"]').forEach(link => link.removeAttribute('target'));
        }

        document.body.appendChild(overlay);
    }

    function shiftClockText(text, deltaMinutes) {
        return String(text).replace(/\b([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\b/g, (match, hour, minute, second) => {
            const totalMinutes = (Number(hour) * 60 + Number(minute) + deltaMinutes + 1440) % 1440;
            const shiftedHour = Math.floor(totalMinutes / 60);
            const shiftedMinute = totalMinutes % 60;
            return `${String(shiftedHour).padStart(2, '0')}:${String(shiftedMinute).padStart(2, '0')}${second === undefined ? '' : `:${second}`}`;
        });
    }

    function applyTimezoneDisplay(force) {
        const browserOffset = -new Date().getTimezoneOffset() / 60;
        const deltaMinutes = Math.round((selectedTimezoneOffset() - browserOffset) * 60);
        for (const element of document.querySelectorAll('span, time, td, p, div')) {
            // The boss report renders its times in the selected timezone already.
            if (element.childElementCount || element.closest('#compact-system-controls, [role="tooltip"], #boss-report-overlay')) continue;
            const current = element.textContent || '';
            if (!/\b(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/.test(current)) continue;
            const previousRendered = element.dataset.timezoneRenderedText;
            const source = previousRendered && current === previousRendered
                ? (element.dataset.timezoneSourceText || current)
                : current;
            if (!force && previousRendered === current && element.dataset.timezoneOffset === String(selectedTimezoneOffset())) continue;
            const rendered = shiftClockText(source, deltaMinutes);
            element.dataset.timezoneSourceText = source;
            element.dataset.timezoneRenderedText = rendered;
            element.dataset.timezoneOffset = String(selectedTimezoneOffset());
            if (rendered !== current) element.textContent = rendered;
        }
    }

    function updateStatus(message) {
        const button = document.getElementById('realtime-audio-status');
        if (!button) return;
        if (message) {
            button.textContent = '⚠️';
            button.setAttribute('data-unified-tooltip', message);
            button.setAttribute('aria-label', message);
            button.removeAttribute('title');
        }
        else if (state.audioUnlocked) {
            button.textContent = state.streamConnected ? '🔊' : state.streamFailed ? '📡' : '🔉';
            const title = state.streamConnected
                ? t('audio_status_connected')
                : state.streamFailed
                    ? t('audio_status_fallback')
                    : t('audio_status_connecting');
            button.setAttribute('data-unified-tooltip', title);
            button.setAttribute('aria-label', title);
            button.removeAttribute('title');
            button.style.borderColor = state.streamConnected ? '#22c55e' : '#f59e0b';
        } else {
            button.textContent = '🔇';
            const title = t('audio_status_enable');
            button.setAttribute('data-unified-tooltip', title);
            button.setAttribute('aria-label', title);
            button.removeAttribute('title');
        }
    }

    function mountCompactHeaderControls() {
        const header = document.querySelector('[data-tauri-drag-region]');
        const leftControls = header?.firstElementChild;
        if (!leftControls) return false;

        let controls = document.getElementById('compact-system-controls');
        if (!controls) {
            controls = document.createElement('div');
            controls.id = 'compact-system-controls';
            controls.className = 'no-drag';
            leftControls.appendChild(controls);
        } else if (controls.parentElement !== leftControls) {
            leftControls.appendChild(controls);
        }

        const firebase = document.getElementById('header-firebase-status-badge');
        const version = document.getElementById('header-version-control');
        const timezone = document.getElementById('header-timezone-control');
        const langBtn = document.getElementById('header-language-control');
        const audio = document.getElementById('realtime-audio-status');
        const downloadBtn = document.getElementById('header-download-app-control');
        const pushBtn = document.getElementById('header-push-control');
        const reportBtn = document.getElementById('header-report-control');
        for (const element of [firebase, version, timezone, langBtn, reportBtn, pushBtn, downloadBtn, audio]) {
            if (!element) continue;
            element.classList.add('compact-system-control', 'no-drag');
            if (element.parentElement !== controls) controls.appendChild(element);
        }

        // Display Guest badge if current user is temporary guest
        try {
            const root = document.getElementById('app');
            const page = JSON.parse(root?.getAttribute('data-page') || '{}');
            if (page.props?.auth?.user?.role === 'guest') {
                let guestBadge = document.getElementById('header-guest-badge');
                if (!guestBadge) {
                    guestBadge = document.createElement('span');
                    guestBadge.id = 'header-guest-badge';
                    guestBadge.className = 'compact-system-control no-drag';
                    guestBadge.style.cssText = 'width:auto!important; padding:0 6px!important; background:rgba(168,85,247,0.18)!important; border:1px solid rgba(168,85,247,0.45)!important; border-radius:6px!important; color:#c084fc!important; font-size:9.5px!important; font-weight:700!important;';
                    guestBadge.textContent = '🎟️ GUEST';
                    controls.appendChild(guestBadge);
                }
                const guestTitle = t('guest_badge_title');
                guestBadge.setAttribute('data-unified-tooltip', guestTitle);
                guestBadge.setAttribute('aria-label', guestTitle);
                guestBadge.removeAttribute('title');
            }
        } catch (_) {}

        return true;
    }

    async function unlockAudio() {
        const audio = new Audio('/notification.mp3');
        audio.volume = 0.01;
        try {
            await audio.play();
            audio.pause();
            audio.currentTime = 0;
            state.audioUnlocked = true;
            localStorage.setItem('dashboard.audioUnlocked', 'true');
            updateStatus();
        } catch (_) {
            state.audioUnlocked = false;
            updateStatus(t('audio_status_blocked'));
        }
    }

    async function playSoundNow(path) {
        if (!path || Number(setting('alertVolume', 0.8)) <= 0) return false;
        const now = Date.now();
        const audio = new Audio(path);
        audio.volume = Math.max(0, Math.min(1, Number(setting('alertVolume', 0.8))));
        try {
            await audio.play();
            state.audioUnlocked = true;
            state.lastPlayedAt = now;
            updateStatus();
            return true;
        } catch (_) {
            state.audioUnlocked = false;
            updateStatus(t('audio_status_blocked'));
            return false;
        }
    }

    function playSound(path) {
        if (!path) return;
        state.audioQueue.push(path);
        if (state.audioPlaying) return;
        state.audioPlaying = true;
        (async function drain() {
            while (state.audioQueue.length) {
                await playSoundNow(state.audioQueue.shift());
                await new Promise(resolve => setTimeout(resolve, 400));
            }
            state.audioPlaying = false;
        })();
    }

    function updateToastStackOffset() {
        const container = document.getElementById('realtime-toast-container');
        if (!container) return;
        const visibleChildren = Array.from(container.children).filter(el => el.style.display !== 'none');
        const count = visibleChildren.length;
        const height = count > 0 ? container.offsetHeight : 0;
        const offset = count > 0 ? (height + 8) : 0;
        document.documentElement.style.setProperty('--realtime-toast-offset', `${offset}px`);
    }

    function ensureToastContainer() {
        let container = document.getElementById('realtime-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'realtime-toast-container';
            container.style.cssText = 'position:fixed;left:12px;bottom:12px;right:auto;top:auto;display:flex;flex-direction:column;gap:6px;z-index:100001;pointer-events:none;max-width:min(440px,92vw);';
            document.body.appendChild(container);
            if (typeof MutationObserver !== 'undefined') {
                const obs = new MutationObserver(() => updateToastStackOffset());
                obs.observe(container, { childList: true, subtree: true });
            }
        }
        return container;
    }

    function removeTargetNotice(targetId) {
        if (!targetId) return;
        const container = document.getElementById('realtime-toast-container');
        if (!container) return;
        const existing = container.querySelectorAll(`[data-alert-target="${targetId}"]`);
        for (const el of existing) el.remove();
        updateToastStackOffset();
    }

        function isInvasionHidden() {
        if (state.settings && typeof state.settings.hideInvasionBosses === 'boolean') {
            return state.settings.hideInvasionBosses;
        }
        try {
            const raw = localStorage.getItem('dashboard.hideInvasionBosses');
            if (raw === 'true') return true;
            if (raw === 'false') return false;
        } catch (_) {}
        const root = document.getElementById('app');
        if (root) {
            try {
                const page = JSON.parse(root.getAttribute('data-page') || '{}');
                if (typeof page.props?.hideInvasionBosses === 'boolean') {
                    return Boolean(page.props.hideInvasionBosses);
                }
            } catch (_) {}
        }
        return false;
    }

    if (typeof window !== 'undefined') {
        window.isAdmin = function () { return Boolean(state.isAdmin); };
        window.isInvasionHidden = isInvasionHidden;
        window.setInvasionHidden = function (hidden) {
        const shouldHide = Boolean(hidden);
        if (!state.settings) state.settings = {};
        state.settings.hideInvasionBosses = shouldHide;
        try {
            localStorage.setItem('dashboard.hideInvasionBosses', String(shouldHide));
        } catch (_) {}
        fetch('/settings/invasion-visibility', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hide_invasion_bosses: shouldHide })
        }).catch(() => {});
        reconcileBossRows();
        updateStatus();
    };
    }

    // Boss names follow the EN/TH switch (boss-names.js); boss.name itself stays English.
    function shownBossName(boss) {
        return typeof BossTrackerNames === 'undefined' ? (boss?.name || '') : BossTrackerNames.shown(boss);
    }

    function hasBossName(text, boss) {
        return text.includes(boss.name) || text.includes(shownBossName(boss));
    }

    function getItemAlertDisplay(item, kind) {
        if (!item) return { plainName: '', color: '', isInvasion: false, invColor: '', prefixTag: '', locationText: '' };
        const isInvasion = kind === 'boss' && Boolean(item.is_invasion);
        const invLabel = (state.settings?.invasionLabel || localStorage.getItem('dashboard.invasionLabel') || 'L3').trim();
        const invColor = getEffectiveBossColor({ is_invasion: true }) || '#facc15';

        let color = '';
        let prefixTag = '';
        if (kind === 'boss') {
            color = getEffectiveBossColor(item);
            if (isInvasion) {
                prefixTag = `[${invLabel}] `;
            }
        } else if (kind === 'event') {
            color = (item.color && String(item.color).trim()) || '#38bdf8';
        }

        const locationText = item.location ? ` (${item.location})` : '';
        const shownName = kind === 'boss' ? shownBossName(item) : item.name;
        const plainName = `${prefixTag}${shownName}${locationText}`;
        return {
            plainName,
            shownName,
            color,
            isInvasion,
            invColor,
            prefixTag,
            locationText
        };
    }

    function showNotice(message, urgent, targetId = null, alertType = null, options = null) {
        if (!window.electronAPI && (!document.hasFocus() || document.hidden) && 'Notification' in window && Notification.permission === 'granted') {
            try {
                new Notification('Boss Tracker', {
                    body: message,
                    icon: '/favicon.png',
                    silent: true
                });
            } catch (_) {}
        }
        const container = ensureToastContainer();
        // If an alert for the same boss/event already exists (e.g. pre-spawn notice),
        // remove it so it does not compete for space with the newer alert (such as spawned)
        if (targetId !== null) {
            removeTargetNotice(targetId);
        }
        while (container.children.length >= 3) {
            container.firstElementChild.remove();
        }
        const toast = document.createElement('div');
        toast.className = 'realtime-alert-toast-item';
        if (targetId !== null) toast.setAttribute('data-alert-target', String(targetId));
        if (alertType) toast.setAttribute('data-alert-type', alertType);

        const customColor = options?.color;
        const isInvasion = Boolean(options?.isInvasion);
        const invColor = options?.invColor || '#facc15';

        // Border & glow
        let borderStyle = urgent ? '#ef4444' : '#38bdf8';
        let glowStyle = urgent
            ? '0 0 10px rgba(239,68,68,0.45), 0 4px 18px rgba(0,0,0,0.85)'
            : '0 0 10px rgba(56,189,248,0.4), 0 4px 18px rgba(0,0,0,0.85)';
        let bgStyle = urgent ? 'rgba(127,29,29,0.96)' : 'rgba(15,23,42,0.96)';

        if (isInvasion && !urgent) {
            borderStyle = invColor;
            glowStyle = `0 0 10px ${invColor}66, 0 4px 18px rgba(0,0,0,0.85)`;
        }

        toast.style.cssText = `pointer-events:auto;transition:all 0.25s ease-out;padding:6px 11px;border-radius:6px;background:${bgStyle};border:1px solid ${borderStyle};color:white;font:700 11.5px/1.3 system-ui,-apple-system,sans-serif;box-shadow:${glowStyle};text-shadow:0 1px 2px rgba(0,0,0,0.9);white-space:nowrap;cursor:pointer`;

        let toastHtml = '';
        if (options && (customColor || isInvasion || true)) {
            const fontColor = customColor || (isInvasion ? invColor : '#ffffff');
            const shadow = (fontColor && fontColor !== '#ffffff' && fontColor !== '#f4f4f5') ? `text-shadow:0 0 8px ${fontColor}80;` : '';
            const tag = options.prefixTag || '';
            const loc = options.location ? ` ${options.location}` : '';
            const rawName = options.rawName || '';

            const isThai = getLanguage() === 'th' || message.includes('เกิด') || message.includes('นาที');
            // The admin double-click alert is urgent (red) but is not a spawn: check it first.
            const isPreSpawn = alertType === 'pre_spawn';
            const isRiftOpened = alertType === 'rift_opened';
            let icon = isRiftOpened ? '🌀' : isPreSpawn ? '⚡' : (urgent ? '🔥' : '🔔');
            let actionText = '';
            if (isRiftOpened) {
                actionText = 'Opened!'; // rift: English only (owner's rule)
            } else if (isPreSpawn) {
                actionText = isThai ? 'เตรียมตัว!' : 'Get Ready!';
            } else if (urgent) {
                actionText = isThai ? 'เกิดแล้ว!' : 'Spawned!';
            } else if (options.minLeft) {
                actionText = isThai ? `อีก ${options.minLeft} นาที` : `in ${options.minLeft} min`;
            }

            toastHtml = `
                <div style="display:flex;align-items:center;gap:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    <span style="flex-shrink:0;">${icon}</span>
                    <span style="color:${fontColor};${shadow}font-weight:bold;">${tag}${rawName}${loc ? `<span style="opacity:0.75;font-weight:normal;font-size:10.5px;">${loc}</span>` : ''}</span>
                    ${actionText ? `<span style="opacity:0.6;margin:0 2px;">•</span><span style="font-weight:600;flex-shrink:0;">${actionText}</span>` : ''}
                </div>
            `.trim();
            toast.innerHTML = toastHtml;
        } else {
            toast.textContent = message;
        }

        if (window.electronAPI && typeof window.electronAPI.showTopToast === 'function') {
            window.electronAPI.showTopToast({
                message,
                urgent,
                targetId,
                alertType,
                options,
                html: toastHtml
            });
            // Suppress duplicate visual toast inside mainWindow to prevent desktop screen collision
            toast.style.display = 'none';
        }

        toast.onclick = () => { toast.remove(); updateToastStackOffset(); };
        container.appendChild(toast);
        updateToastStackOffset();
        setTimeout(() => toast.remove(), 10000);
    }
    function isRowEvent(row) {
        if (!row) return false;
        if (row.hasAttribute('data-event-id') || row.getAttribute('data-is-event') === 'true') return true;
        if (row.hasAttribute('data-boss-id')) return false;
        return Boolean(
            row.querySelector('button[title*="Done"], button[title*="Skip"], button[title*="Undo"], svg.lucide-calendar-check, svg.lucide-calendar')
        );
    }

    function bossRows(boss) {
        if (!boss?.name) return [];
        if (boss.id) {
            const byId = document.querySelectorAll(`tr[data-boss-id="${boss.id}"]`);
            if (byId.length > 0) return Array.from(byId).filter(row => !isRowEvent(row));
            return [];
        }
        return Array.from(document.querySelectorAll('tr')).filter(row => {
            if (isRowEvent(row) || row.hasAttribute('data-boss-id')) return false;
            const text = row.textContent || '';
            if (!hasBossName(text, boss)) return false;
            const invLabel = state.settings?.invasionLabel || '';
            const localInvLabel = localStorage.getItem('dashboard.invasionLabel') || '';
            const hasInvBadge = Boolean(
                row.querySelector('.bg-yellow-400\\/20, .border-yellow-400\\/30, .tracking-wide, .bg-purple-900\\/50') ||
                (invLabel && text.includes(invLabel)) ||
                (localInvLabel && text.includes(localInvLabel)) ||
                text.includes('INV') || text.includes('L3') || text.includes('K2') || text.includes('K6') || text.includes('⚡')
            );
            if (boss.is_invasion) return hasInvBadge;
            return !hasInvBadge;
        });
    }

    function eventRows(event) {
        if (!event?.name) return [];
        if (event.id) {
            const byId = document.querySelectorAll(`tr[data-event-id="${event.id}"]`);
            if (byId.length > 0) return Array.from(byId);
            return [];
        }
        return Array.from(document.querySelectorAll('tr')).filter(row => {
            if (!isRowEvent(row) || row.hasAttribute('data-event-id')) return false;
            const text = row.textContent || '';
            return text.includes(event.name);
        });
    }

    function cacheBossColor(id, color) {
        if (!id) return;
        const numId = Number(id);
        const clean = color && String(color).trim();
        if (clean && clean !== '#ffffff') {
            try { localStorage.setItem(`boss_color_${numId}`, clean); } catch (_) {}
        }
    }

    function getCachedBossColor(id) {
        if (!id) return null;
        const numId = Number(id);
        try {
            const stored = localStorage.getItem(`boss_color_${numId}`);
            if (stored && stored !== '#ffffff') return stored;
        } catch (_) {}
        return null;
    }

    function getEffectiveBossColor(boss) {
        if (!boss) return '';
        // The shared Invasion colour is authoritative for every Invasion boss.
        // This keeps the boss name and its Invasion badge in the same colour,
        // even when the boss still has a legacy per-boss colour saved.
        if (boss.is_invasion) {
            if (state.settings && state.settings.invasionColor) {
                return String(state.settings.invasionColor).trim();
            }
            try {
                const invColor = localStorage.getItem('dashboard.invasionColor');
                if (invColor && String(invColor).trim()) return String(invColor).trim();
            } catch (_) {}
            if (boss.color && String(boss.color).trim()) {
                return String(boss.color).trim();
            }
            return '#facc15';
        }
        if (boss.color && String(boss.color).trim() && String(boss.color).trim() !== '#ffffff') {
            const c = String(boss.color).trim();
            if (typeof cacheBossColor === 'function') cacheBossColor(boss.id, c);
            return c;
        }
        if (typeof getCachedBossColor === 'function') {
            const cached = getCachedBossColor(boss.id);
            if (cached) return cached;
        }
        return '';
    }

    function syncBossColorStyles() {
        const rules = [];
        for (const boss of state.bosses.values()) {
            const id = Number(boss.id);
            const color = getEffectiveBossColor(boss);
            if (!Number.isSafeInteger(id) || id < 0 || !/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)) continue;
            // These cells are the boss-name cells in all three React row types.
            // A rule keyed by ID remains effective when React replaces a row.
            const cell = `tr[data-boss-id="${id}"] > td.truncate:is(.font-medium,.font-semibold)`;
            const textShadow = (color !== '#ffffff' && color !== '#f4f4f5') ? `text-shadow:0 0 10px ${color}80!important;` : '';
            rules.push(`${cell},${cell} span,${cell} span.pre-spawn-name-blink,${cell} span.pre-spawn-name-blink-no-color{color:${color}!important;${textShadow}}`);
        }
        const css = rules.join('\n');
        let style = document.getElementById('boss-name-colors-by-id');
        if (!style) {
            style = document.createElement('style');
            style.id = 'boss-name-colors-by-id';
            document.head.appendChild(style);
        }
        if (style.textContent !== css) style.textContent = css;
    }

    function applyRowBossColor(row, boss) {
        if (!row || !boss || isRowEvent(row)) return;
        const rowBossId = row.getAttribute('data-boss-id');
        if (rowBossId && String(boss.id) !== rowBossId) return;

        const color = getEffectiveBossColor(boss);
        const tds = row.querySelectorAll('td');
        const invLabel = (state.settings?.invasionLabel || '').trim();
        const localInvLabel = (localStorage.getItem('dashboard.invasionLabel') || '').trim();
        for (const td of tds) {
            if (td.textContent && hasBossName(td.textContent, boss)) {
                if (color) {
                    td.style.setProperty('color', color, 'important');
                    td.setAttribute('data-boss-custom-color', color);
                    const spans = td.querySelectorAll('span');
                    for (const sp of spans) {
                        const spText = (sp.textContent || '').trim();
                        if (sp.classList.contains('pre-spawn-flash-label') ||
                            sp.classList.contains('bg-yellow-400/20') ||
                            sp.classList.contains('border-yellow-400/30') ||
                            sp.classList.contains('tracking-wide') ||
                            sp.classList.contains('text-[0.72em]') ||
                            spText === 'INV' ||
                            spText === 'L3' ||
                            spText === 'K2' ||
                            spText === 'K6' ||
                            (invLabel && spText === invLabel) ||
                            (localInvLabel && spText === localInvLabel) ||
                            spText === 'Pre-spawning') {
                            continue;
                        }
                        sp.style.setProperty('color', color, 'important');
                        if (color !== '#ffffff' && color !== '#f4f4f5') {
                            sp.style.setProperty('text-shadow', `0 0 10px ${color}80`, 'important');
                        } else {
                            sp.style.removeProperty('text-shadow');
                        }
                    }
                } else if (td.hasAttribute('data-boss-custom-color')) {
                    td.removeAttribute('data-boss-custom-color');
                    td.style.removeProperty('color');
                    const spans = td.querySelectorAll('span');
                    for (const sp of spans) {
                        sp.style.removeProperty('color');
                        sp.style.removeProperty('text-shadow');
                    }
                }
                break;
            }
        }
    }

    function applyRowEventColor(row, event) {
        if (!row || !event) return;
        const rowEventId = row.getAttribute('data-event-id');
        if (rowEventId && String(event.id) !== rowEventId) return;

        const color = (event.color && String(event.color).trim()) || '';
        const tds = row.querySelectorAll('td');
        for (const td of tds) {
            if (td.textContent && td.textContent.includes(event.name)) {
                if (color) {
                    td.style.setProperty('color', color, 'important');
                    td.setAttribute('data-event-custom-color', color);
                    const spans = td.querySelectorAll('span');
                    for (const sp of spans) {
                        const spText = (sp.textContent || '').trim();
                        if (color !== '#ffffff' && color !== '#f4f4f5') {
                            sp.style.setProperty('text-shadow', `0 0 10px ${color}80`, 'important');
                        } else {
                            sp.style.removeProperty('text-shadow');
                        }
                    }
                } else if (td.hasAttribute('data-event-custom-color')) {
                    td.removeAttribute('data-event-custom-color');
                    td.style.removeProperty('color');
                    const spans = td.querySelectorAll('span');
                    for (const sp of spans) {
                        sp.style.removeProperty('color');
                        sp.style.removeProperty('text-shadow');
                    }
                }
                break;
            }
        }
    }

    function reconcileEventRows() {
        for (const event of state.events.values()) {
            for (const row of eventRows(event)) {
                applyRowEventColor(row, event);
            }
        }
    }

    function reconcileBossRows() {
        const now = Date.now() + state.serverOffset;
        syncBossColorStyles();
        for (const row of document.querySelectorAll('tr.realtime-pre-spawn-flash')) {
            row.classList.remove('realtime-pre-spawn-flash');
        }
        for (const boss of state.bosses.values()) {
            const expiry = new Date(boss.pre_spawn_expires_at || 0).getTime();
            const riftOpened = (state.riftOpenedUntil.get(Number(boss.id)) || 0) > now;
            const active = riftOpened || (boss.pre_spawned && (!Number.isFinite(expiry) || expiry === 0 || expiry > now));
            for (const row of bossRows(boss)) {
                row.classList.toggle('realtime-pre-spawn-flash', active);
                applyRowBossColor(row, boss);
                // Rift bosses: attribute only (styled by rift-panel.js); never text or row order.
                if (boss.kind === 'rift') row.setAttribute('data-rift-phase', boss.rift_phase || 'UNSET');
                else if (row.hasAttribute('data-rift-phase')) row.removeAttribute('data-rift-phase');
            }
        }
        reconcileEventRows();
    }

    function consumeLiveEvent(event, initial, fromFullSnapshot = false) {
        if (!event || !event.id) return;
        // Game servers (owner 2026-12-14): this page shows one server (server-switcher.js). Live
        // events of another server's bosses or events never change this page or play a sound here.
        const isOtherServer = (item) => {
            if (!item) return false;
            const current = (typeof window !== 'undefined' && window.__trackerServer) || 'main';
            const id = item.server_id && item.server_id !== 'main' ? String(item.server_id) : 'main';
            return id !== current;
        };
        if (isOtherServer(event.boss) || isOtherServer(event.event) || (event.server_id && isOtherServer(event))) {
            state.seenEventIds.add(event.id);
            return;
        }
        // /poll already contains the authoritative boss and event arrays. An
        // older notification must not replace a newer row (including its color).
        // A handled event is never applied again: the background fallback re-reads the last 20, and
        // an old one would bring back a boss that was deleted since.
        const alreadySeen = state.seenEventIds.has(event.id);
        if (!fromFullSnapshot && !alreadySeen && event.boss) {
            const id = Number(event.boss.id);
            const current = state.bosses.get(id);
            const incomingTime = Date.parse(event.boss.updated_at || '');
            const currentTime = Date.parse(current?.updated_at || '');
            if (!current || (Number.isFinite(incomingTime) && (!Number.isFinite(currentTime) || incomingTime > currentTime))) {
                const incomingColor = (event.boss.color && String(event.boss.color).trim() && String(event.boss.color).trim() !== '#ffffff')
                    ? String(event.boss.color).trim()
                    : (current?.color || (typeof getCachedBossColor === 'function' ? getCachedBossColor(id) : null) || null);
                if (incomingColor && typeof cacheBossColor === 'function') cacheBossColor(id, incomingColor);
                // Live events carry the stored boss; a rift is projected like /poll does.
                const rifts = typeof window !== 'undefined' ? window.RiftSchedule : null;
                const liveBoss = rifts ? rifts.projectRift(event.boss, Date.now() + state.serverOffset) : event.boss;
                const incomingBoss = {
                    ...liveBoss,
                    color: incomingColor
                };
                state.bosses.set(id, incomingBoss);
            }
        }
        if (!fromFullSnapshot && !alreadySeen && event.event) {
            const id = Number(event.event.id);
            const current = state.events.get(id);
            const incomingTime = Date.parse(event.event.updated_at || '');
            const currentTime = Date.parse(current?.updated_at || '');
            if (!current || (Number.isFinite(incomingTime) && (!Number.isFinite(currentTime) || incomingTime > currentTime))) {
                const incomingEvent = {
                    ...event.event,
                    color: (event.event.color !== undefined)
                        ? event.event.color
                        : (current?.color || null)
                };
                state.events.set(id, incomingEvent);
            }
        }
        if (alreadySeen) return;
        // Server clock, like every other timer here: a device clock that is wrong must not drop alerts.
        const fresh = Math.abs(Date.now() + state.serverOffset - Number(event.createdAt || 0)) < 45000;
        state.lastEventId = event.id;
        state.seenEventIds.add(event.id);
        if (state.seenEventIds.size > 100) state.seenEventIds.delete(state.seenEventIds.values().next().value);
        sessionStorage.setItem('bossTracker.lastLiveEvent', event.id);
        if (event.type === 'boss_pre_spawn_started') {
            reconcileBossRows();
            const boss = state.bosses.get(Number(event.bossId));
            if (boss?.is_invasion && isInvasionHidden()) {
                return; // FORBID alert when invasion visibility is off
            }
            if (!initial && fresh && !isMuted(event.bossId, 'boss')) {
                // Single owner of the double-click sound. The React dashboard's own
                // pre-spawn sound is disabled (scripts/patch-dashboard-alert-audio.js)
                // because both used to play on a visible-but-unfocused page and in the
                // desktop app, and React replayed it whenever a poll briefly dropped
                // pre_spawned. This path plays once per live event id.
                if (setting('muted', false) !== true) {
                    playSound(soundPath(sharedSoundKey('double_click') || preSpawnSoundKey(), '/ultraman.mp3'));
                }
                const boss = state.bosses.get(Number(event.bossId));
                const alertInfo = getItemAlertDisplay(boss || { name: event.bossName, id: event.bossId }, 'boss');
                showNotice(
                    t('pre_spawn_toast', { name: alertInfo.plainName }),
                    true,
                    `boss_${event.bossId}`,
                    'pre_spawn',
                    {
                        color: alertInfo.color,
                        isInvasion: alertInfo.isInvasion,
                        invColor: alertInfo.invColor,
                        rawName: alertInfo.shownName,
                        prefixTag: alertInfo.prefixTag,
                        location: alertInfo.locationText
                    }
                );
            }
        } else if (event.type === 'rift_opened') {
            // PURPLE said the rift opened (POST /api/rift/opened): flash the row for five minutes
            // on every screen, even after a reload, and play the double-click alert sound once.
            const id = Number(event.bossId);
            const until = Number(event.createdAt || 0) + RIFT_OPENED_FLASH_MS;
            state.riftOpenedUntil.set(id, until);
            const boss = state.bosses.get(id);
            // The lobby was set a minute back: do not play the scheduled spawn sound on top of this one.
            if (boss && boss.next_spawn) {
                state.alerted.add(`pre:boss:${id}:${boss.next_spawn}`);
                state.alerted.add(`spawn:boss:${id}:${boss.next_spawn}`);
            }
            reconcileBossRows();
            setTimeout(reconcileBossRows, Math.max(0, until - (Date.now() + state.serverOffset)) + 500);
            if (!initial && fresh && !isMuted(id, 'boss') && setting('muted', false) !== true) {
                // Owner's choice: the same sound as the Admin double-click alert.
                playSound(soundPath(sharedSoundKey('double_click') || preSpawnSoundKey(), '/ultraman.mp3'));
                const alertInfo = getItemAlertDisplay(boss || { name: event.bossName, id }, 'boss');
                showNotice(
                    t('rift_opened_toast', { name: alertInfo.plainName }),
                    true,
                    `boss_${id}`,
                    'rift_opened',
                    {
                        color: alertInfo.color,
                        isInvasion: false,
                        rawName: alertInfo.shownName,
                        prefixTag: '',
                        location: alertInfo.locationText
                    }
                );
            }
        } else if (event.type === 'announcement') {
            // Only a tab in the background plays it here: it does not poll. An open tab leaves it to
            // the dashboard, which also skips the one already heard (alreadyHeard above).
            if (!initial && fresh && document.visibilityState === 'hidden') {
                state.heardAnnouncementAt = String(event.resent_at || '');
                if (setting('muted', false) !== true) {
                    playSound(window.BossTrackerSharedSounds.announcement(event.urgent) || (event.urgent ? '/call.mp3' : '/notification.mp3'));
                }
            }
        } else if (event.type === 'data_changed') {
            if (!initial && !fromFullSnapshot) refreshHiddenPage(event.id);
        } else if (event.type === 'boss_pre_spawn_cleared') {
            removeTargetNotice(`boss_${event.bossId}`);
            reconcileBossRows();
        } else if (event.type === 'boss_time_unset' || event.type === 'boss_updated') {
            if (event.type === 'boss_time_unset') {
                removeTargetNotice(`boss_${event.bossId}`);
            }
            reconcileBossRows();
        }
    }

    // Deleted or skipped items, resets and the invasion switch carry no boss or event, and a tab in
    // the background does not poll, so it would keep alerting at the old times. It reads /poll once
    // per such Admin action (never on a timer), after a short random wait so that many tabs do not
    // hit the server together. Another server instance may not have the change yet: one retry.
    function refreshHiddenPage(eventId, retry = true) {
        clearTimeout(state.hiddenRefreshTimer);
        state.hiddenRefreshTimer = setTimeout(async () => {
            if (document.visibilityState !== 'hidden') return;
            let done = false;
            try {
                pollSaver?.invalidate();
                const response = await window.fetch('/poll');
                const data = response.ok ? await response.json() : null;
                done = (data?.recentLiveEvents || []).some(event => event.id === eventId);
            } catch (_) {}
            if (!done && retry) refreshHiddenPage(eventId, false);
        }, (retry ? 1000 : 5000) + Math.random() * 2000);
    }

    // The snapshot is the whole list: a boss or event missing from it was deleted, or the event was
    // done or skipped today. Forget it, or its alert would still fire at the old time.
    function forgetMissing(map, list, kind) {
        if (!Array.isArray(list)) return;
        const ids = new Set(list.map(item => Number(item.id)));
        for (const id of map.keys()) {
            if (ids.has(id)) continue;
            map.delete(id);
            removeTargetNotice(`${kind}_${id}`);
        }
    }

    function processPollData(data) {
        if (Number.isFinite(Number(data.serverTime))) state.serverOffset = Number(data.serverTime) - Date.now();
        if (data.sharedSounds !== undefined) state.sharedSounds = data.sharedSounds;

        // Auto-update check: detect when a new version is deployed or force reload is triggered
        if (data.appVersion) {
            state.appVersion = data.appVersion;
            updateDownloadAppButton();
            const currentVer = sessionStorage.getItem('bossTracker.appVersion');
            if (!currentVer) {
                sessionStorage.setItem('bossTracker.appVersion', data.appVersion);
            } else if (currentVer !== data.appVersion) {
                sessionStorage.setItem('bossTracker.appVersion', data.appVersion);
                showNotice('🔄 พบเวอร์ชันใหม่ (' + data.appVersion + ') กำลังอัปเดตอัตโนมัติ...', true);
                setTimeout(() => window.location.reload(true), 1200);
                return;
            }
        }
        if (data.forceReloadAt) {
            const currentForce = sessionStorage.getItem('bossTracker.forceReloadAt');
            if (!currentForce) {
                sessionStorage.setItem('bossTracker.forceReloadAt', data.forceReloadAt);
            } else if (currentForce !== data.forceReloadAt) {
                sessionStorage.setItem('bossTracker.forceReloadAt', data.forceReloadAt);
                window.location.reload(true);
                return;
            }
        }
        forgetMissing(state.bosses, data.bosses, 'boss');
        forgetMissing(state.events, data.events, 'event');
        for (const boss of data.bosses || []) {
            const id = Number(boss.id);
            const current = state.bosses.get(id);
            const resolvedColor = (boss.color && String(boss.color).trim() && String(boss.color).trim() !== '#ffffff')
                ? String(boss.color).trim()
                : (current?.color || (typeof getCachedBossColor === 'function' ? getCachedBossColor(id) : null) || null);
            if (resolvedColor && typeof cacheBossColor === 'function') cacheBossColor(id, resolvedColor);
            const cleanBoss = {
                ...boss,
                color: resolvedColor
            };
            state.bosses.set(id, cleanBoss);
            const pendingKey = `pending_new_boss_color_${(boss.name || '').toLowerCase()}`;
            const pendingColor = sessionStorage.getItem(pendingKey);
            if (pendingColor !== null) {
                sessionStorage.removeItem(pendingKey);
                if (pendingColor && cleanBoss.color !== pendingColor) {
                    cleanBoss.color = pendingColor;
                    fetch(`/bosses/${boss.id}/color`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ color: pendingColor })
                    }).catch(() => {});
                }
            }
        }
        // A color picked in Settings → Events "Add New Event" is saved once the new event appears.
        if (state.isAdmin) {
            for (const event of data.allEvents || data.events || []) {
                const pendingKey = 'pending_new_event_color_' + (event.name || '').toLowerCase();
                const pendingColor = sessionStorage.getItem(pendingKey);
                if (pendingColor === null) continue;
                sessionStorage.removeItem(pendingKey);
                if (pendingColor && event.color !== pendingColor) {
                    fetch('/events/' + event.id + '/color', {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify({ color: pendingColor })
                    }).catch(() => {});
                }
            }
        }
        for (const event of data.events || []) {
            const id = Number(event.id);
            const current = state.events.get(id);
            const cleanEvent = {
                ...event,
                color: (event.color !== undefined)
                    ? event.color
                    : (current?.color || null)
            };
            state.events.set(id, cleanEvent);
        }
        if (data.hideInvasionBosses !== undefined) {
            if (!state.settings) state.settings = {};
            state.settings.hideInvasionBosses = Boolean(data.hideInvasionBosses);
            try {
                localStorage.setItem('dashboard.hideInvasionBosses', String(Boolean(data.hideInvasionBosses)));
            } catch (_) {}
        }
        if (data.invasionLabel) {
            // Admin can change the label (A9 → L5) while screens stay open; popups must follow it.
            if (!state.settings) state.settings = {};
            const cleanInvLabel = String(data.invasionLabel).trim();
            if (cleanInvLabel && state.settings.invasionLabel !== cleanInvLabel) {
                state.settings.invasionLabel = cleanInvLabel;
                try {
                    localStorage.setItem('dashboard.invasionLabel', cleanInvLabel);
                } catch (_) {}
            }
        }
        if (data.invasionColor) {
            if (!state.settings) state.settings = {};
            const cleanInvColor = String(data.invasionColor).trim();
            if (cleanInvColor && state.settings.invasionColor !== cleanInvColor) {
                state.settings.invasionColor = cleanInvColor;
                try {
                    localStorage.setItem('dashboard.invasionColor', cleanInvColor);
                } catch (_) {}
            }
        }
        const initial = !state.initialEventsLoaded;
        for (const event of data.recentLiveEvents || []) consumeLiveEvent(event, initial, true);
        consumeLiveEvent(data.liveEvent, initial, true);
        state.initialEventsLoaded = true;
        reconcileBossRows();
        updateStatus();
    }

    // Reuse the dashboard's existing /poll response as a no-extra-request fallback.
    // This keeps working even when anonymous RTDB streaming is disabled by rules.
    const nativeFetch = window.fetch.bind(window);
    const pollSaver = window.BossTrackerPollSaver?.createPollSaver({ fetchImpl: nativeFetch });
    const isReadMethod = method => ['GET', 'HEAD'].includes(String(method || 'GET').toUpperCase());
    // Any change sent from this page (fetch or Inertia/axios XHR) makes the next poll read the server.
    const nativeXhrOpen = window.XMLHttpRequest?.prototype.open;
    if (pollSaver && nativeXhrOpen) {
        window.XMLHttpRequest.prototype.open = function (method, ...rest) {
            if (!isReadMethod(method)) {
                pollSaver.invalidate();
                this.addEventListener('loadend', () => pollSaver.invalidate());
            }
            return nativeXhrOpen.call(this, method, ...rest);
        };
    }
    // Several buttons send a change without looking at the reply: say so when it was not saved.
    function noticeNotSaved(response) {
        response.json().then(body => {
            if (!body?.notSaved) return;
            const [th, en] = String(body.message).split(' / ');
            showNotice(getLanguage() === 'th' ? th : en || th, true);
        }).catch(() => {});
    }

    window.fetch = async function (...args) {
        const requestUrl = String(args[0]?.url || args[0] || '');
        const isRead = isReadMethod(args[1]?.method || args[0]?.method);
        // Background heartbeats change no boss data.
        const isChange = !isRead && !requestUrl.includes('/analytics/');
        if (isChange) pollSaver?.invalidate();
        let response;
        try {
            response = isRead && pollSaver?.isPoll(requestUrl)
                ? await pollSaver.poll(requestUrl, args[1])
                : await nativeFetch(...args);
        } finally {
            if (isChange) pollSaver?.invalidate();
        }
        if (response.status === 401 && typeof window !== 'undefined' && !window.location.pathname.startsWith('/login')) {
            window.location.href = '/login';
            return response;
        }
        if (isChange && response.status === 503) noticeNotSaved(response.clone());
        if (requestUrl.includes('/settings/invasion-visibility') && response.ok) {
            try {
                const bodyStr = args[1]?.body;
                if (bodyStr) {
                    const parsed = JSON.parse(bodyStr);
                    const val = parsed.hide_invasion_bosses !== undefined ? parsed.hide_invasion_bosses : parsed.hideInvasionBosses;
                    if (val !== undefined) {
                        if (!state.settings) state.settings = {};
                        state.settings.hideInvasionBosses = Boolean(val);
                        try {
                            localStorage.setItem('dashboard.hideInvasionBosses', String(Boolean(val)));
                        } catch (_) {}
                    }
                }
            } catch (_) {}
        }
        if (requestUrl.endsWith('/poll') || requestUrl.includes('/poll?')) {
            if (!response.ok) return response;
            try {
                const data = await response.clone().json();
                const revision = Number(data.dataRevision);
                const isOlder = Number.isFinite(revision) && revision < state.highestDataRevision;
                if (data.stale || isOlder) {
                    if (state.lastGoodPollData) {
                        return new Response(JSON.stringify(state.lastGoodPollData), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
                        });
                    }
                    return new Response(JSON.stringify({ notReady: true, stale: true }), {
                        status: 503,
                        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '2' }
                    });
                }
                if (!data.stale) {
                    if (Number.isFinite(revision)) state.highestDataRevision = Math.max(state.highestDataRevision, revision);
                    state.lastGoodPollData = data;
                    processPollData(data);
                }
            } catch (_) {}
        }
        return response;
    };

    function connectStream() {
        if (!window.EventSource) return;
        const source = new EventSource(LIVE_URL);
        let first = true;
        source.addEventListener('put', (message) => {
            try {
                const packet = JSON.parse(message.data);
                if (packet.data) pollSaver?.invalidate();
                consumeLiveEvent(packet.data, first);
                first = false;
                state.streamConnected = true;
                updateStatus();
            } catch (_) {}
        });
        source.addEventListener('patch', (message) => {
            try {
                const packet = JSON.parse(message.data);
                if (packet.data) pollSaver?.invalidate();
                consumeLiveEvent(packet.data, false);
            } catch (_) {}
        });
        source.onopen = () => { state.streamConnected = true; updateStatus(); };
        source.onerror = () => {
            state.streamConnected = false;
            state.streamFailed = true;
            source.close();
            updateStatus();
        };
    }

    async function pollLiveEventFallback() {
        if (!state.streamFailed || document.visibilityState === 'visible') return;
        try {
            const response = await nativeFetch('/live-event', { cache: 'no-store' });
            if (!response.ok) return;
            const data = await response.json();
            if (Number.isFinite(Number(data.serverTime))) state.serverOffset = Number(data.serverTime) - Date.now();
            const initial = !state.initialEventsLoaded;
            for (const event of data.recentLiveEvents || []) consumeLiveEvent(event, initial);
            consumeLiveEvent(data.liveEvent, initial);
            state.initialEventsLoaded = true;
        } catch (_) {}
    }

    function readInitialData() {
        const root = document.getElementById('app');
        if (!root) return;
        try {
            const page = JSON.parse(root.getAttribute('data-page') || '{}');
            state.isAdmin = page.props?.auth?.user?.role === 'admin';
            if (page.props && page.props.sharedSounds !== undefined) state.sharedSounds = page.props.sharedSounds;
            state.highestDataRevision = Number(page.props?.dataRevision) || 0;
            if (Number.isFinite(Number(page.props?.serverTime))) {
                state.serverOffset = Number(page.props.serverTime) - Date.now();
            }
            if (!state.settings) state.settings = {};
            if (page.props?.hideInvasionBosses !== undefined) {
                state.settings.hideInvasionBosses = Boolean(page.props.hideInvasionBosses);
                try {
                    localStorage.setItem('dashboard.hideInvasionBosses', String(Boolean(page.props.hideInvasionBosses)));
                } catch (_) {}
            }
            if (page.props?.invasionLabel) state.settings.invasionLabel = String(page.props.invasionLabel).trim();
            if (page.props?.invasionColor) {
                state.settings.invasionColor = String(page.props.invasionColor).trim();
                try {
                    localStorage.setItem('dashboard.invasionColor', state.settings.invasionColor);
                } catch (_) {}
            }
            for (const boss of page.props?.bosses || []) {
                const id = Number(boss.id);
                if (boss.color && String(boss.color).trim() && String(boss.color).trim() !== '#ffffff') {
                    if (typeof cacheBossColor === 'function') cacheBossColor(id, String(boss.color).trim());
                } else if (typeof getCachedBossColor === 'function') {
                    const cached = getCachedBossColor(id);
                    if (cached) boss.color = cached;
                }
                state.bosses.set(id, boss);
            }
            for (const event of page.props?.events || []) state.events.set(Number(event.id), event);
        } catch (_) {}
    }

    const TOOLTIP_KEYS = {
        'Search': 'search_placeholder',
        'Search...': 'search_placeholder',
        'ค้นหา...': 'search_placeholder',
        'Kill now (click 2x)': 'tooltip_kill_now',
        'Click again to confirm kill now': 'tooltip_confirm_kill',
        'Still alive (click 2x)': 'tooltip_still_alive_2x',
        'Spawn in 5 min (click 2x)': 'tooltip_spawn_5m',
        'Spawn in 1 min (click 2x)': 'tooltip_spawn_1m',
        'Not spawned (click 2x)': 'tooltip_not_spawned',
        'Mark event done (click 2x)': 'tooltip_event_done',
        'Skip today (click 2x)': 'tooltip_skip_today',
        'Pin still alive (click 2x)': 'tooltip_pin_still_alive',
        'Click again to confirm': 'tooltip_confirm_2nd',
        'Applied': 'tooltip_action_applied',
        'Double-click to mark as pre-spawned': 'tooltip_pre_spawn_notify',
        'Double-click to clear pre-spawned': 'tooltip_pre_spawn_clear',
        'Show muted': 'show_muted',
        'Hide muted': 'hide_muted',
        'Settings': 'settings',
        'Edit Boss': 'tooltip_edit_boss',
        'Delete Boss': 'tooltip_delete_boss',
        'Delete': 'tooltip_delete',
        'Still alive': 'tooltip_still_alive_once',
        'Spawn in 5 min': 'tooltip_spawn_5m_once',
        'Spawn in 1 min': 'tooltip_spawn_1m_once',
        'Not spawned': 'tooltip_not_spawned_once',
        'Rift spawned': 'tooltip_rift_spawned',
        'Rift not spawned': 'tooltip_rift_not_spawned',
        'Rift adjust time': 'tooltip_rift_adjust',
        'Pre-spawning': 'tooltip_pre_spawn_notify',
        'Update spawn': 'tooltip_update_spawn',
        'Reset Boss Time': 'tooltip_reset_time',
        'Reset Time': 'tooltip_reset_time',
        'Undo': 'tooltip_undo',
        'Close': 'tooltip_close',
        'Save': 'tooltip_save',
        'Cancel': 'tooltip_cancel',
        'Manage Passwords': 'tooltip_passwords'
    };

    const TOOLTIP_PATTERNS = [
        [/search|ค้นหา/i, 'search_placeholder'],
        [/show muted|แสดงรายการปิดเสียง/i, 'show_muted'],
        [/hide muted|ซ่อนรายการปิดเสียง/i, 'hide_muted'],
        [/still alive|ยังไม่ตาย/i, 'tooltip_still_alive_2x'],
        [/unset/i, 'tooltip_reset_time'],
        [/edit|แก้ไข/i, 'tooltip_edit_boss'],
        [/delete|ลบ/i, 'tooltip_delete'],
        [/unmute|เปิดเสียง/i, 'tooltip_unmute'],
        [/mute|ปิดเสียง/i, 'tooltip_mute'],
        [/settings|ตั้งค่า/i, 'settings'],
        [/reset/i, 'tooltip_reset_time'],
        [/notify|pre-spawn|แจ้งเตือน/i, 'tooltip_pre_spawn_notify'],
        [/more|menu|ตัวเลือก/i, 'tooltip_more_options'],
        [/unpin|ยกเลิกปักหมุด/i, 'tooltip_unpin'],
        [/pin|ปักหมุด/i, 'tooltip_pin'],
        [/close|ปิด/i, 'tooltip_close'],
        [/save|บันทึก/i, 'tooltip_save'],
        [/cancel|ยกเลิก/i, 'tooltip_cancel'],
        [/password|รหัสผ่าน/i, 'tooltip_passwords'],
        [/advance cycle|ข้ามรอบ/i, 'tooltip_advance_cycle']
    ];

    const ICON_TOOLTIP_PATTERNS = [
        [/lucide-zap\b/, 'tooltip_kill_now'],
        [/lucide-skull\b/, 'tooltip_custom_kill'],
        [/lucide-ellipsis(?:-vertical)?\b|lucide-more-vertical\b/, 'tooltip_more_options'],
        [/lucide-search\b/, 'search_placeholder'],
        [/lucide-settings\b|lucide-cog\b/, 'settings'],
        [/lucide-pencil\b|lucide-edit\b/, 'tooltip_edit_boss'],
        [/lucide-trash(?:-2)?\b/, 'tooltip_delete_boss'],
        [/lucide-pin-off\b/, 'tooltip_unpin'],
        [/lucide-pin\b/, 'tooltip_pin'],
        [/lucide-bell-off\b|lucide-volume-x\b/, 'tooltip_unmute'],
        [/lucide-bell\b|lucide-volume-2\b/, 'tooltip_mute'],
        [/lucide-clock\b/, 'tooltip_update_spawn'],
        [/lucide-rotate-ccw\b|lucide-refresh-ccw\b/, 'tooltip_reset_time'],
        [/lucide-chevrons-right\b|lucide-skip-forward\b/, 'tooltip_advance_cycle'],
        [/lucide-check\b/, 'tooltip_confirm_2nd'],
        [/lucide-x\b/, 'tooltip_close'],
        [/lucide-key-round\b|lucide-key\b/, 'tooltip_passwords']
    ];

    function bilingualTooltip(source) {
        const clean = String(source || '').trim();
        if (!clean) return '';
        const directKey = TOOLTIP_KEYS[clean];
        if (directKey) return t(directKey);
        const match = TOOLTIP_PATTERNS.find(([pattern]) => pattern.test(clean));
        if (match) return t(match[1]);
        return '';
    }

    function tooltipFromIcon(element) {
        const svg = element.querySelector('svg');
        if (!svg) return '';
        const className = typeof svg.className === 'string' ? svg.className : (svg.className?.baseVal || '');
        const match = ICON_TOOLTIP_PATTERNS.find(([pattern]) => pattern.test(className));
        return match ? t(match[1]) : '';
    }

    function translateVisibleTooltips() {
        for (const element of document.querySelectorAll('[role="tooltip"], [role="tooltip"] *')) {
            if (element.children.length > 0) continue;
            const original = (element.textContent || '').trim();
            const translated = bilingualTooltip(original);
            if (translated && original !== translated) element.textContent = translated;
        }
    }

    let customTooltipActiveEl = null;

    function getTooltipText(interactive) {
        if (!interactive) return '';
        let text = interactive.getAttribute('data-unified-tooltip');
        if (!text && interactive.getAttribute('data-i18n-title')) {
            text = t(interactive.getAttribute('data-i18n-title'));
        }
        if (!text && interactive.getAttribute('title')) {
            text = interactive.getAttribute('title');
        }
        if (!text) {
            const aria = interactive.getAttribute('aria-label');
            const tr = bilingualTooltip(aria || interactive.textContent) || tooltipFromIcon(interactive);
            text = tr || aria || '';
        }
        return (text || '').trim();
    }

    function showCustomTooltip(target) {
        ensureUnifiedTooltip();
        const tooltipEl = document.getElementById('custom-unified-tooltip');
        if (!tooltipEl || !target) return;

        // Strip native title immediately so browser never shows the native OS white box
        if (target.hasAttribute && target.hasAttribute('title')) {
            const val = target.getAttribute('title');
            if (val && !target.getAttribute('data-unified-tooltip')) {
                target.setAttribute('data-unified-tooltip', val);
            }
            target.removeAttribute('title');
        }

        // If target is inside a Radix Tooltip trigger, Radix renders its own balloon
        if (target.closest('[data-slot="tooltip-trigger"]')) {
            hideCustomTooltip();
            return;
        }

        const text = getTooltipText(target);
        if (!text) {
            hideCustomTooltip();
            return;
        }

        customTooltipActiveEl = target;
        const textEl = tooltipEl.querySelector('.custom-unified-tooltip-text');
        if (textEl) textEl.textContent = text;

        tooltipEl.style.display = 'block';
        tooltipEl.classList.add('active');

        const rect = target.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
            hideCustomTooltip();
            return;
        }

        const tipRect = tooltipEl.getBoundingClientRect();
        let left = rect.left + (rect.width / 2) - (tipRect.width / 2);
        const padding = 8;
        const maxLeft = window.innerWidth - tipRect.width - padding;
        left = Math.max(padding, Math.min(maxLeft, left));

        const arrowEl = tooltipEl.querySelector('.custom-unified-tooltip-arrow');
        if (arrowEl) {
            const targetCenterX = rect.left + (rect.width / 2);
            const arrowX = Math.max(8, Math.min(tipRect.width - 16, targetCenterX - left - 4));
            arrowEl.style.left = arrowX + 'px';
        }

        let top;
        if (rect.top >= tipRect.height + 8) {
            top = rect.top - tipRect.height - 6;
            tooltipEl.setAttribute('data-side', 'top');
        } else {
            top = rect.bottom + 6;
            tooltipEl.setAttribute('data-side', 'bottom');
        }

        tooltipEl.style.left = Math.round(left) + 'px';
        tooltipEl.style.top = Math.round(top) + 'px';
    }

    function hideCustomTooltip() {
        customTooltipActiveEl = null;
        const tooltipEl = document.getElementById('custom-unified-tooltip');
        if (tooltipEl) {
            tooltipEl.classList.remove('active');
            tooltipEl.style.display = 'none';
        }
    }

    // Global capturing listeners to strip native title and show Style #1 custom tooltip
    document.addEventListener('mouseover', (e) => {
        const el = e.target;
        if (!el || el.nodeType !== 1) return;
        if (el.hasAttribute && el.hasAttribute('title')) {
            const tVal = el.getAttribute('title');
            if (tVal && !el.getAttribute('data-unified-tooltip')) el.setAttribute('data-unified-tooltip', tVal);
            el.removeAttribute('title');
        }
    }, true);

    document.addEventListener('pointerenter', (e) => {
        const target = e.target;
        if (!target || target.nodeType !== 1) return;
        if (target.hasAttribute && target.hasAttribute('title')) {
            const tVal = target.getAttribute('title');
            if (tVal && !target.getAttribute('data-unified-tooltip')) target.setAttribute('data-unified-tooltip', tVal);
            target.removeAttribute('title');
        }
        const interactive = target.closest('button, a, [role="button"], [data-unified-tooltip], [data-i18n-title], .compact-system-control, .app-version-badge, .firebase-mini-badge');
        if (interactive) {
            showCustomTooltip(interactive);
        } else if (customTooltipActiveEl && !customTooltipActiveEl.contains(target)) {
            hideCustomTooltip();
        }
    }, true);

    document.addEventListener('pointerleave', (e) => {
        if (customTooltipActiveEl && (!e.relatedTarget || !customTooltipActiveEl.contains(e.relatedTarget))) {
            hideCustomTooltip();
        }
    }, true);

    document.addEventListener('pointerdown', hideCustomTooltip, true);
    window.addEventListener('scroll', hideCustomTooltip, true);

    function translateVisibleUi() {
        // 1. Search inputs
        for (const input of document.querySelectorAll('input[type="search"], input[frimousse-search]')) {
            const ph = t('search_placeholder');
            if (input.placeholder !== ph) input.placeholder = ph;
        }

        // 2. Main section headers & tabs (Bosses, Invasion, Events, Muted filters)
        // IMPORTANT: Never mutate boss names! Boss names stay strictly in original English.
        for (const el of document.querySelectorAll('button, [role="tab"], span')) {
            if (el.children.length > 0) continue;
            const text = (el.textContent || '').trim();
            if (text === 'Bosses' || text === 'บอส') {
                const next = t('bosses_tab');
                if (el.textContent !== next) el.textContent = next;
            } else if (text === 'Invasion' || text === 'สงครามบุกรุก') {
                const next = t('invasion_tab');
                if (el.textContent !== next) el.textContent = next;
            } else if (text === 'Events' || text === 'กิจกรรม') {
                const next = t('events_tab');
                if (el.textContent !== next) el.textContent = next;
            } else if (text === 'Show Muted' || text === 'แสดงรายการปิดเสียง' || text === 'Show muted') {
                const next = t('show_muted');
                if (el.textContent !== next) el.textContent = next;
            } else if (text === 'Hide Muted' || text === 'ซ่อนรายการปิดเสียง' || text === 'Hide muted') {
                const next = t('hide_muted');
                if (el.textContent !== next) el.textContent = next;
            }
        }

        // 3. Settings modal tabs (Display, Audio, Invasion, Events, Admin)
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog) {
            const nativeTabs = dialog.querySelectorAll('.flex.gap-1.overflow-x-auto > button, .overflow-x-auto > button');
            const tabMap = {
                'Display': 'tab_display',
                'การแสดงผล': 'tab_display',
                'Audio': 'tab_audio',
                'เสียงแจ้งเตือน': 'tab_audio',
                'Invasion': 'tab_invasion',
                'สงครามบุกรุก': 'tab_invasion',
                'Events': 'tab_events',
                'กิจกรรม': 'tab_events',
                'Admin': 'tab_admin',
                'ผู้ดูแลระบบ': 'tab_admin'
            };
            nativeTabs.forEach(btn => {
                const span = btn.querySelector('span');
                if (span) {
                    const current = (span.textContent || '').trim();
                    if (tabMap[current]) {
                        const next = t(tabMap[current]);
                        if (span.textContent !== next) span.textContent = next;
                    }
                }
            });
        }

        // 4. Custom Sub-Bar in Settings Dialog
        const subbar = document.getElementById('custom-admin-tabs-subbar');
        if (subbar) {
            const sysLabel = subbar.querySelector('.select-none span:last-child');
            const nextSys = t('system_label');
            if (sysLabel && sysLabel.textContent !== nextSys) sysLabel.textContent = nextSys;

            const updateTab = (tabId, key) => {
                const btn = subbar.querySelector(`[data-tab-id="${tabId}"]`);
                if (!btn) return;
                const txt = t(key);
                if (btn.getAttribute('data-unified-tooltip') !== txt) {
                    btn.setAttribute('data-unified-tooltip', txt);
                    btn.setAttribute('aria-label', txt);
                    btn.removeAttribute('title');
                }
                const span = btn.querySelector('span:last-child');
                if (span && span.textContent !== txt) span.textContent = txt;
            };

            updateTab('passwords', 'tab_passwords');
            updateTab('guest', 'tab_guest');
            updateTab('sheets', 'tab_sheets');
        }

        // 5. Embedded Admin Panel
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.getAttribute('data-i18n');
            if (key) {
                const val = t(key);
                if (/<[a-z][\s\S]*>/i.test(val)) {
                    if (el.innerHTML !== val) el.innerHTML = val;
                } else {
                    if (el.textContent !== val) el.textContent = val;
                }
            }
        });
        document.querySelectorAll('[data-i18n-ph]').forEach(el => {
            const key = el.getAttribute('data-i18n-ph');
            if (key) {
                const val = t(key);
                if (el.placeholder !== val) el.placeholder = val;
            }
        });
        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            const key = el.getAttribute('data-i18n-title');
            if (key) {
                const val = t(key);
                if (el.getAttribute('data-unified-tooltip') !== val) {
                    el.setAttribute('data-unified-tooltip', val);
                    el.setAttribute('aria-label', val);
                    el.removeAttribute('title');
                }
            }
        });

        // 6. Header Badges: Version and Guest
        const verBadge = document.getElementById('header-version-control');
        if (verBadge) {
            const vText = verBadge.querySelector('.system-badge-label')?.textContent || '';
            const vTitle = getLanguage() === 'th' ? `เวอร์ชัน ${vText}` : `Version ${vText}`;
            if (verBadge.getAttribute('data-unified-tooltip') !== vTitle) {
                verBadge.setAttribute('data-unified-tooltip', vTitle);
                verBadge.setAttribute('aria-label', vTitle);
                verBadge.removeAttribute('title');
            }
        }
        const guestBadge = document.getElementById('header-guest-badge');
        if (guestBadge) {
            const gTitle = t('guest_badge_title');
            if (guestBadge.getAttribute('data-unified-tooltip') !== gTitle) {
                guestBadge.setAttribute('data-unified-tooltip', gTitle);
                guestBadge.setAttribute('aria-label', gTitle);
                guestBadge.removeAttribute('title');
            }
        }
        translateSystemText();
    }

    const PRESET_BOSS_COLORS = [
        { key: 'default', color: '', label_en: 'Default', label_th: 'ค่าเริ่มต้น', bg: '#27272a', border: '#71717a', dot: '#ffffff' },
        { key: 'white', color: '#ffffff', label_en: 'Bright White', label_th: 'ขาวสว่าง', bg: '#3f3f46', border: '#ffffff', dot: '#ffffff' },
        { key: 'silver', color: '#94a3b8', label_en: 'Silver Slate', label_th: 'เงินสว่าง', bg: '#1e293b', border: '#94a3b8', dot: '#94a3b8' },
        { key: 'gold', color: '#f59e0b', label_en: 'Gold', label_th: 'ทองคำ', bg: '#78350f', border: '#f59e0b', dot: '#f59e0b' },
        { key: 'yellow', color: '#eab308', label_en: 'Neon Yellow', label_th: 'เหลืองนีออน', bg: '#713f12', border: '#eab308', dot: '#eab308' },
        { key: 'amber', color: '#d97706', label_en: 'Amber', label_th: 'ส้มอำพัน', bg: '#451a03', border: '#d97706', dot: '#d97706' },
        { key: 'orange', color: '#f97316', label_en: 'Orange', label_th: 'ส้มสด', bg: '#7c2d12', border: '#f97316', dot: '#f97316' },
        { key: 'coral', color: '#fb7185', label_en: 'Coral Rose', label_th: 'ส้มปะการัง', bg: '#881337', border: '#fb7185', dot: '#fb7185' },
        { key: 'red', color: '#ef4444', label_en: 'Flame Red', label_th: 'แดงเพลิง', bg: '#7f1d1d', border: '#ef4444', dot: '#ef4444' },
        { key: 'crimson', color: '#dc2626', label_en: 'Crimson', label_th: 'แดงเข้ม', bg: '#450a0a', border: '#dc2626', dot: '#dc2626' },
        { key: 'rose', color: '#f43f5e', label_en: 'Ruby Rose', label_th: 'กุหลาบแดง', bg: '#4c0519', border: '#f43f5e', dot: '#f43f5e' },
        { key: 'pink', color: '#ec4899', label_en: 'Neon Pink', label_th: 'ชมพูนีออน', bg: '#831843', border: '#ec4899', dot: '#ec4899' },
        { key: 'fuchsia', color: '#d946ef', label_en: 'Fuchsia Magenta', label_th: 'ชมพูมาเจนต้า', bg: '#701a75', border: '#d946ef', dot: '#d946ef' },
        { key: 'purple', color: '#a855f7', label_en: 'Purple Neon', label_th: 'ม่วงนีออน', bg: '#581c87', border: '#a855f7', dot: '#a855f7' },
        { key: 'violet', color: '#8b5cf6', label_en: 'Electric Violet', label_th: 'ม่วงไวโอเล็ต', bg: '#3b0764', border: '#8b5cf6', dot: '#8b5cf6' },
        { key: 'indigo', color: '#6366f1', label_en: 'Indigo', label_th: 'น้ำเงินคราม', bg: '#312e81', border: '#6366f1', dot: '#6366f1' },
        { key: 'blue', color: '#3b82f6', label_en: 'Royal Blue', label_th: 'น้ำเงินรอยัล', bg: '#1e3a8a', border: '#3b82f6', dot: '#3b82f6' },
        { key: 'skyblue', color: '#38bdf8', label_en: 'Sky Blue', label_th: 'ฟ้าสว่าง', bg: '#0c4a6e', border: '#38bdf8', dot: '#38bdf8' },
        { key: 'cyan', color: '#06b6d4', label_en: 'Cyan Neon', label_th: 'ฟ้าไซแอน', bg: '#164e63', border: '#06b6d4', dot: '#06b6d4' },
        { key: 'teal', color: '#14b8a6', label_en: 'Teal Aqua', label_th: 'เขียวน้ำทะเล', bg: '#134e4a', border: '#14b8a6', dot: '#14b8a6' },
        { key: 'emerald', color: '#10b981', label_en: 'Emerald Green', label_th: 'เขียวมรกต', bg: '#064e3b', border: '#10b981', dot: '#10b981' },
        { key: 'lime', color: '#84cc16', label_en: 'Neon Lime', label_th: 'เขียวมะนาว', bg: '#365314', border: '#84cc16', dot: '#84cc16' }
    ];
    window.BossTrackerColorPresets = PRESET_BOSS_COLORS; // shared with rift-panel.js

    // Thai name field under the boss name (Add and Edit). Empty = the built-in name shown as the hint.
    // The React form reads it by id when it saves (scripts/patch-dashboard-boss-names.js).
    function attachBossThaiNameToDialog() {
        const nameInput = document.querySelector('[role="dialog"] #shared-edit-name, [role="dialog"] #b-name');
        if (!nameInput || !nameInput.parentElement || !window.BossTrackerNames) return;
        const holder = nameInput.parentElement;
        if (holder.querySelector('#custom-boss-thai-name')) return;
        const isEdit = nameInput.id === 'shared-edit-name';
        const boss = isEdit ? state.bosses.get(Number(nameInput.closest('form')?.getAttribute('data-boss-id'))) : null;
        if (isEdit && !boss) return;

        const isTh = getLanguage() === 'th';
        const label = document.createElement('label');
        label.htmlFor = 'custom-boss-thai-name';
        label.textContent = isTh ? 'ชื่อไทย (ไม่บังคับ)' : 'Thai name (optional)';
        label.style.cssText = 'font-size:12px;font-weight:500;margin-top:6px;';
        const input = document.createElement('input');
        input.id = 'custom-boss-thai-name';
        input.type = 'text';
        input.maxLength = 100;
        input.autocomplete = 'off';
        input.className = nameInput.className;
        input.value = boss?.name_th || '';
        const note = document.createElement('p');
        note.style.cssText = 'font-size:10px;line-height:1.4;opacity:.65;margin:0;';
        const hint = () => {
            const auto = window.BossTrackerNames.suggest(nameInput.value);
            input.placeholder = auto || nameInput.value;
            note.textContent = auto
                ? (isTh ? `เว้นว่างไว้จะใช้ "${auto}" บอสชื่อเดียวกันจะเปลี่ยนด้วยกัน` : `Leave empty to use "${auto}". Bosses with the same name change together.`)
                : (isTh ? 'ไม่มีในรายชื่อ เว้นว่างไว้จะแสดงชื่ออังกฤษ บอสชื่อเดียวกันจะเปลี่ยนด้วยกัน' : 'Not in the list: leave empty to show the English name. Bosses with the same name change together.');
        };
        nameInput.addEventListener('input', hint);
        hint();
        holder.append(label, input, note);
    }

    function attachBossColorPickerToDialog() {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return;

        const editNameInput = dialog.querySelector('#shared-edit-name');
        const addNameInput = dialog.querySelector('#b-name');
        const nameInput = editNameInput || addNameInput;
        if (!nameInput) return;

        const form = nameInput.closest('form');
        if (!form) return;

        const isEdit = Boolean(editNameInput);
        const bossName = nameInput.value.trim();
        const formBossId = form.getAttribute('data-boss-id');
        const isInv = form.querySelector('#shared-edit-inv')?.checked;
        const currentBoss = isEdit
            ? ((formBossId && state.bosses.get(Number(formBossId))) ||
               Array.from(state.bosses.values()).find(b =>
                   b.name.toLowerCase() === bossName.toLowerCase() &&
                   (isInv === undefined || Boolean(b.is_invasion) === Boolean(isInv))
               ) || null)
            : null;

        const bossKeyId = currentBoss?.id ? String(currentBoss.id) : (bossName || 'new');
        let picker = form.querySelector('#custom-boss-color-picker-container');
        if (picker) {
            if (picker.getAttribute('data-for-boss-id') !== bossKeyId) {
                picker.remove();
                picker = null;
            } else {
                const preview = picker.querySelector('#custom-boss-color-preview');
                if (preview && nameInput.value && preview.textContent !== nameInput.value) {
                    preview.textContent = nameInput.value;
                }
                return;
            }
        }

        let activeColor = (currentBoss?.color ? String(currentBoss.color).trim() : '');

        picker = document.createElement('div');
        picker.id = 'custom-boss-color-picker-container';
        picker.setAttribute('data-for-boss-id', bossKeyId);
        picker.style.cssText = 'margin-top: 6px; margin-bottom: 4px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.12);';

        const isTh = getLanguage() === 'th';
        const titleText = isTh ? 'สีตัวอักษรบอส (Boss Font Color)' : 'Boss Font Color';
        const previewText = isTh ? 'ตัวอย่าง:' : 'Preview:';

        picker.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <label style="font-size:12px;font-weight:600;color:rgba(255,255,255,0.9);display:flex;align-items:center;gap:5px;">
                    <span>🎨</span>
                    <span>${titleText}</span>
                </label>
                <div style="font-size:11px;color:rgba(255,255,255,0.55);display:flex;align-items:center;gap:5px;">
                    <span>${previewText}</span>
                    <span id="custom-boss-color-preview" style="display:inline-block;font-size:12px;font-weight:700;padding:2px 8px;border-radius:4px;background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.15);transition:all 0.15s ease;color:${activeColor || '#ffffff'};${activeColor ? `text-shadow:0 0 10px ${activeColor}99;` : ''}">${nameInput.value || (isTh ? 'ชื่อบอส' : 'Boss Name')}</span>
                </div>
            </div>
            <div id="custom-boss-swatches-row" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
            </div>
            <input type="hidden" id="custom-boss-selected-color-val" value="${activeColor}">
        `;

        const swatchesRow = picker.querySelector('#custom-boss-swatches-row');
        const previewEl = picker.querySelector('#custom-boss-color-preview');
        const hiddenVal = picker.querySelector('#custom-boss-selected-color-val');

        function updateSelectedColor(hex) {
            activeColor = hex ? hex.trim() : '';
            hiddenVal.value = activeColor;
            previewEl.style.color = activeColor || '#ffffff';
            previewEl.style.textShadow = activeColor ? `0 0 10px ${activeColor}aa` : '';

            swatchesRow.querySelectorAll('.boss-color-swatch').forEach(btn => {
                const btnColor = btn.getAttribute('data-color') || '';
                const isMatch = btnColor.toLowerCase() === activeColor.toLowerCase();
                btn.style.boxShadow = isMatch ? `0 0 10px ${btnColor || '#ffffff'}, 0 0 0 2px #ffffff` : 'none';
                btn.style.transform = isMatch ? 'scale(1.15)' : 'scale(1)';
                btn.style.zIndex = isMatch ? '2' : '1';
            });

            if (currentBoss) {
                currentBoss.color = activeColor || null;
                reconcileBossRows();
            }
        }

        for (const item of PRESET_BOSS_COLORS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'boss-color-swatch';
            btn.setAttribute('data-color', item.color);
            const label = isTh ? item.label_th : item.label_en;
            btn.setAttribute('data-unified-tooltip', label);
            btn.setAttribute('aria-label', label);
            const isMatch = item.color.toLowerCase() === activeColor.toLowerCase();

            btn.style.cssText = `
                width: 24px;
                height: 24px;
                border-radius: 5px;
                border: 2px solid ${item.border};
                background: ${item.bg};
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                transition: all 0.15s ease;
                box-shadow: ${isMatch ? `0 0 10px ${item.border}, 0 0 0 2px #ffffff` : 'none'};
                transform: ${isMatch ? 'scale(1.15)' : 'scale(1)'};
                position: relative;
            `;

            if (item.color === '') {
                btn.innerHTML = `<span style="font-size:10px;color:#ffffff;font-weight:700;">⚪</span>`;
            } else {
                btn.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${item.dot};"></span>`;
            }

            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                updateSelectedColor(item.color);
            });

            swatchesRow.appendChild(btn);
        }

        const customPickerLabel = document.createElement('label');
        customPickerLabel.className = 'boss-color-swatch-custom';
        customPickerLabel.setAttribute('data-unified-tooltip', isTh ? 'เลือกสีกำหนดเอง' : 'Custom Color');
        customPickerLabel.setAttribute('aria-label', isTh ? 'เลือกสีกำหนดเอง' : 'Custom Color');
        customPickerLabel.style.cssText = `
            position: relative;
            width: 24px;
            height: 24px;
            border-radius: 5px;
            border: 2px dashed rgba(255,255,255,0.4);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            background: rgba(255,255,255,0.08);
            font-size: 11px;
            transition: all 0.15s ease;
        `;
        customPickerLabel.innerHTML = `
            <span>🌈</span>
            <input type="color" id="custom-boss-color-input-field" value="${activeColor || '#ffffff'}" style="position:absolute;opacity:0;inset:0;width:100%;height:100%;cursor:pointer;">
        `;
        const colorInput = customPickerLabel.querySelector('input');
        colorInput.addEventListener('input', (e) => {
            updateSelectedColor(e.target.value);
        });
        swatchesRow.appendChild(customPickerLabel);

        nameInput.addEventListener('input', () => {
            if (previewEl) previewEl.textContent = nameInput.value.trim() || (isTh ? 'ชื่อบอส' : 'Boss Name');
        });

        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn && submitBtn.parentElement) {
            submitBtn.parentElement.parentElement.insertBefore(picker, submitBtn.parentElement);
        } else {
            form.appendChild(picker);
        }

        const triggerSaveColor = async () => {
            const finalColor = hiddenVal.value ? hiddenVal.value.trim() : null;
            if (isEdit) {
                const targetName = nameInput.value.trim();
                const formBossId = form.getAttribute('data-boss-id');
                const isInv = form.querySelector('#shared-edit-inv')?.checked;
                const targetBoss = (formBossId && state.bosses.get(Number(formBossId))) ||
                    Array.from(state.bosses.values()).find(b =>
                        b.name.toLowerCase() === targetName.toLowerCase() &&
                        (isInv === undefined || Boolean(b.is_invasion) === Boolean(isInv))
                    ) || currentBoss;
                if (targetBoss && targetBoss.id) {
                    targetBoss.color = finalColor;
                    if (finalColor && typeof cacheBossColor === 'function') cacheBossColor(targetBoss.id, finalColor);
                    else {
                        try { localStorage.removeItem(`boss_color_${targetBoss.id}`); } catch (_) {}
                    }
                    reconcileBossRows();
                    try {
                        await fetch(`/bosses/${targetBoss.id}/color`, {
                            method: 'PUT',
                            headers: {
                                'Content-Type': 'application/json',
                                'Accept': 'application/json'
                            },
                            body: JSON.stringify({ color: finalColor })
                        });
                    } catch (err) {
                        console.error('Failed to update boss color:', err);
                    }
                }
            } else {
                const newName = nameInput.value.trim();
                if (newName) {
                    sessionStorage.setItem(`pending_new_boss_color_${newName.toLowerCase()}`, finalColor || '');
                }
            }
        };

        if (submitBtn) {
            submitBtn.addEventListener('click', triggerSaveColor, { capture: true });
        }
        form.addEventListener('submit', triggerSaveColor, { capture: true });
    }

    // Sound names for the Admin pickers (rift dialog and shared sounds in rift-panel.js); the same
    // labels as the dashboard Audio panel.
    const ALERT_SOUND_LABELS = {
        alert: 'Alert', bell: 'Bell', flute: 'Flute', warHorn: 'War Horn', levelUp: 'Level Up',
        ratedRSuperstar: 'Rated R Superstar', jokowi: 'Jokowi', virus: 'Virus', walls: 'Walls', shaq: 'Shaq', hey: 'Hey',
        kaget: 'Kaget', kontlo: 'Kontlo', kukuku: 'Kukuku', lawan: 'Lawan', ultraman: 'Ultraman', kuntilanak: 'Kuntilanak',
        pop2: 'Pop', justSpawned: 'Just spawned', call: 'Call', notification: 'Notification'
    };
    window.BossTrackerAlertSounds = { keys: ALERT_BEFORE_SOUNDS.slice(), sharedKeys: SHARED_SOUND_KEYS.slice(), labels: ALERT_SOUND_LABELS, preview: (key) => playSound(soundPath(key, '/alert.mp3')) };

    function attachEventColorPickerToDialog() {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return;

        const dialogTitle = dialog.querySelector('h2, [data-slot="dialog-title"]')?.textContent || '';
        const isEventDialog = dialogTitle.includes('Edit Event') || dialogTitle.includes('Event Series') || dialogTitle.includes('Occurrence') || dialogTitle.includes('กิจกรรม');
        if (!isEventDialog) return;

        const form = dialog.querySelector('form');
        if (!form) return;

        const nameInput = form.querySelector('input[type="text"]');
        if (!nameInput) return;

        const eventName = nameInput.value.trim();
        const currentEvent = Array.from(state.events.values()).find(e =>
            (e.name || '').toLowerCase() === eventName.toLowerCase()
        ) || null;

        const eventKeyId = currentEvent?.id ? String(currentEvent.id) : (eventName || 'event_edit');
        let picker = form.querySelector('#custom-event-color-picker-container');
        if (picker) {
            if (picker.getAttribute('data-for-event-id') !== eventKeyId) {
                picker.remove();
                picker = null;
            } else {
                const preview = picker.querySelector('#custom-event-color-preview');
                if (preview && nameInput.value && preview.textContent !== nameInput.value) {
                    preview.textContent = nameInput.value;
                }
                return;
            }
        }

        let activeColor = (currentEvent?.color ? String(currentEvent.color).trim() : '');

        picker = document.createElement('div');
        picker.id = 'custom-event-color-picker-container';
        picker.setAttribute('data-for-event-id', eventKeyId);
        picker.style.cssText = 'margin-top: 6px; margin-bottom: 4px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.12);';

        const isTh = getLanguage() === 'th';
        const titleText = isTh ? 'สีตัวอักษรกิจกรรม (Event Font Color)' : 'Event Font Color';
        const previewText = isTh ? 'ตัวอย่าง:' : 'Preview:';

        picker.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
                <label style="font-size:12px;font-weight:600;color:rgba(255,255,255,0.9);display:flex;align-items:center;gap:5px;">
                    <span>🎨</span>
                    <span>${titleText}</span>
                </label>
                <div style="font-size:11px;color:rgba(255,255,255,0.55);display:flex;align-items:center;gap:5px;">
                    <span>${previewText}</span>
                    <span id="custom-event-color-preview" style="display:inline-block;font-size:12px;font-weight:700;padding:2px 8px;border-radius:4px;background:rgba(0,0,0,0.5);border:1px solid rgba(255,255,255,0.15);transition:all 0.15s ease;color:${activeColor || '#38bdf8'};${activeColor ? `text-shadow:0 0 10px ${activeColor}99;` : ''}">${nameInput.value || (isTh ? 'ชื่อกิจกรรม' : 'Event Name')}</span>
                </div>
            </div>
            <div id="custom-event-swatches-row" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
            </div>
            <input type="hidden" id="custom-event-selected-color-val" value="${activeColor}">
        `;

        const swatchesRow = picker.querySelector('#custom-event-swatches-row');
        const previewEl = picker.querySelector('#custom-event-color-preview');
        const hiddenVal = picker.querySelector('#custom-event-selected-color-val');

        function updateSelectedColor(hex) {
            activeColor = hex ? hex.trim() : '';
            hiddenVal.value = activeColor;
            previewEl.style.color = activeColor || '#38bdf8';
            previewEl.style.textShadow = activeColor ? `0 0 10px ${activeColor}aa` : '';

            swatchesRow.querySelectorAll('.event-color-swatch').forEach(btn => {
                const btnColor = btn.getAttribute('data-color') || '';
                const isMatch = btnColor.toLowerCase() === activeColor.toLowerCase();
                btn.style.boxShadow = isMatch ? `0 0 10px ${btnColor || '#ffffff'}, 0 0 0 2px #ffffff` : 'none';
                btn.style.transform = isMatch ? 'scale(1.15)' : 'scale(1)';
                btn.style.zIndex = isMatch ? '2' : '1';
            });

            if (currentEvent) {
                currentEvent.color = activeColor || null;
                reconcileEventRows();
            }
        }

        for (const item of PRESET_BOSS_COLORS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'event-color-swatch';
            btn.setAttribute('data-color', item.color);
            const label = isTh ? item.label_th : item.label_en;
            btn.setAttribute('data-unified-tooltip', label);
            btn.setAttribute('aria-label', label);
            const isMatch = item.color.toLowerCase() === activeColor.toLowerCase();

            btn.style.cssText = `
                width: 24px;
                height: 24px;
                border-radius: 5px;
                border: 2px solid ${item.border};
                background: ${item.bg};
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                transition: all 0.15s ease;
                box-shadow: ${isMatch ? `0 0 10px ${item.border}, 0 0 0 2px #ffffff` : 'none'};
                transform: ${isMatch ? 'scale(1.15)' : 'scale(1)'};
                position: relative;
            `;

            if (item.color === '') {
                btn.innerHTML = `<span style="font-size:10px;color:#ffffff;font-weight:700;">⚪</span>`;
            } else {
                btn.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${item.dot};"></span>`;
            }

            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                updateSelectedColor(item.color);
            });

            swatchesRow.appendChild(btn);
        }

        const customPickerLabel = document.createElement('label');
        customPickerLabel.className = 'event-color-swatch-custom';
        customPickerLabel.setAttribute('data-unified-tooltip', isTh ? 'เลือกสีกำหนดเอง' : 'Custom Color');
        customPickerLabel.setAttribute('aria-label', isTh ? 'เลือกสีกำหนดเอง' : 'Custom Color');
        customPickerLabel.style.cssText = `
            position: relative;
            width: 24px;
            height: 24px;
            border-radius: 5px;
            border: 2px dashed rgba(255,255,255,0.4);
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            background: rgba(255,255,255,0.08);
            font-size: 11px;
            transition: all 0.15s ease;
        `;
        customPickerLabel.innerHTML = `
            <span>🌈</span>
            <input type="color" id="custom-event-color-input-field" value="${activeColor || '#38bdf8'}" style="position:absolute;opacity:0;inset:0;width:100%;height:100%;cursor:pointer;">
        `;
        const colorInput = customPickerLabel.querySelector('input');
        colorInput.addEventListener('input', (e) => {
            updateSelectedColor(e.target.value);
        });
        swatchesRow.appendChild(customPickerLabel);

        nameInput.addEventListener('input', () => {
            if (previewEl) previewEl.textContent = nameInput.value.trim() || (isTh ? 'ชื่อกิจกรรม' : 'Event Name');
        });

        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn && submitBtn.parentElement) {
            submitBtn.parentElement.parentElement.insertBefore(picker, submitBtn.parentElement);
        } else {
            form.appendChild(picker);
        }

        const triggerSaveColor = async () => {
            const finalColor = hiddenVal.value ? hiddenVal.value.trim() : null;
            if (currentEvent && currentEvent.id) {
                currentEvent.color = finalColor;
                reconcileEventRows();
                try {
                    await fetch(`/events/${currentEvent.id}/color`, {
                        method: 'PUT',
                        headers: {
                            'Content-Type': 'application/json',
                            'Accept': 'application/json'
                        },
                        body: JSON.stringify({ color: finalColor })
                    });
                } catch (err) {
                    console.error('Failed to update event color:', err);
                }
            }
        };

        if (submitBtn) {
            submitBtn.addEventListener('click', triggerSaveColor, { capture: true });
        }
        form.addEventListener('submit', triggerSaveColor, { capture: true });
    }

    // Settings → Events tab: the inline "Add New Event" / "Editing Event" form (inputs #event-name,
    // no <form>, plain "Add/Update Event" button). Adds the same presets + custom picker. An edit
    // saves through PUT /events/:id/color; a new event's color waits in sessionStorage until the
    // next poll shows the event (same as new bosses). Admin only; only adds a node, never moves rows.
    function attachEventColorPickerToSettingsEvents() {
        if (!state.isAdmin) return;
        const nameInput = document.getElementById('event-name');
        if (!nameInput) return;
        const nameRow = nameInput.closest('div')?.parentElement;
        const block = nameRow?.parentElement;
        if (!block) return;
        const cancelBtn = Array.from(block.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === 'Cancel' || /^(Cancel|ยกเลิก)$/.test(b.textContent.trim()));
        const saveBtn = cancelBtn?.parentElement?.querySelector('button:not([aria-label="Cancel"])');
        const actionRow = Array.from(block.children).find(child => child.contains(saveBtn || cancelBtn));
        if (!saveBtn || !actionRow) return;

        const isTh = getLanguage() === 'th';
        const placeholder = isTh ? 'ชื่อกิจกรรม' : 'Event Name';
        const editing = /update|บันทึก|แก้ไข/i.test(saveBtn.textContent || '');
        let picker = block.querySelector(':scope > .settings-event-color-picker');
        const originalName = picker ? picker.dataset.originalName : nameInput.value.trim();
        const currentEvent = editing
            ? Array.from(state.events.values()).find(e => (e.name || '').toLowerCase() === originalName.toLowerCase()) || null
            : null;
        const key = editing ? 'edit:' + (currentEvent?.id ?? originalName) : 'new';
        if (picker && picker.dataset.key === key) {
            const preview = picker.querySelector('.sec-preview');
            const text = nameInput.value.trim() || placeholder;
            if (preview && preview.textContent !== text) preview.textContent = text;
            return;
        }
        if (picker) picker.remove();

        const startColor = (currentEvent?.color && /^#[0-9a-f]{6}$/i.test(currentEvent.color)) ? currentEvent.color.toLowerCase() : '';
        let chosen = startColor;
        picker = document.createElement('div');
        picker.className = 'settings-event-color-picker';
        picker.dataset.key = key;
        picker.dataset.originalName = editing ? originalName : '';
        picker.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:6px 0';
        const head = document.createElement('div');
        head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;font-size:11px;color:rgba(255,255,255,.55)';
        const title = document.createElement('span');
        title.textContent = isTh ? '🎨 สีตัวอักษรกิจกรรม' : '🎨 Event font color';
        const preview = document.createElement('span');
        preview.className = 'sec-preview';
        preview.textContent = nameInput.value.trim() || placeholder;
        head.append(title, preview);
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;align-items:center';
        const swatches = [];
        const custom = document.createElement('input');
        custom.type = 'color';
        custom.setAttribute('aria-label', isTh ? 'เลือกสีเอง' : 'Custom color');
        custom.style.cssText = 'width:26px;height:20px;padding:0;border:1px solid #3f3f46;border-radius:5px;background:none;cursor:pointer';
        const paint = () => {
            preview.style.cssText = 'font-weight:700;font-size:12px;color:' + (chosen || '#38bdf8') + ';' + (chosen ? 'text-shadow:0 0 10px ' + chosen + '99' : '');
            for (const s of swatches) s.style.outline = (s.dataset.color || '') === chosen ? '2px solid #fff' : 'none';
            custom.value = chosen || '#38bdf8';
        };
        for (const p of PRESET_BOSS_COLORS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.color = p.color || '';
            const label = isTh ? p.label_th : p.label_en;
            b.setAttribute('aria-label', label);
            b.setAttribute('data-unified-tooltip', label);
            b.style.cssText = 'width:18px;height:18px;border-radius:50%;padding:0;cursor:pointer;outline-offset:1px;border:1px ' + (p.color ? 'solid' : 'dashed') + ' rgba(255,255,255,.4);background:' + (p.color || '#27272a');
            b.addEventListener('click', () => { chosen = p.color || ''; paint(); });
            swatches.push(b);
            row.appendChild(b);
        }
        custom.addEventListener('input', () => { chosen = custom.value.toLowerCase(); paint(); });
        row.appendChild(custom);
        picker.append(head, row);
        paint();
        block.insertBefore(picker, actionRow);

        saveBtn.addEventListener('click', () => {
            if (!picker.isConnected) return;
            if (editing && currentEvent?.id) {
                if ((currentEvent.color || '') === chosen) return;
                currentEvent.color = chosen || null;
                reconcileEventRows();
                fetch('/events/' + currentEvent.id + '/color', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify({ color: chosen || null })
                }).catch(() => {});
            } else if (!editing && chosen) {
                const newName = nameInput.value.trim();
                if (newName) sessionStorage.setItem('pending_new_event_color_' + newName.toLowerCase(), chosen);
            }
        }, { capture: true });
    }

    let invasionColorSyncTimeout = null;
    function syncInvasionSettingsAdminLock() {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return;

        const dialogText = dialog.textContent || '';
        const isInvTab = dialogText.includes('Invasion') || dialogText.includes('สงครามบุกรุก') || dialogText.includes('Inv.');
        if (!isInvTab) return;

        const colorInputs = dialog.querySelectorAll('input[type="color"]');
        for (const input of colorInputs) {
            if (input.id === 'custom-boss-color-input-field') continue;
            // Font color pickers (events, rift bosses) are not the shared invasion color.
            if (input.id === 'custom-event-color-input-field' || input.closest('.settings-event-color-picker, #rift-panel, #custom-event-color-picker-container')) continue;

            const container = input.closest('div') || input.parentElement;
            if (!container) continue;

            let syncBadge = container.parentElement ? container.parentElement.querySelector('.invasion-sync-badge') : null;

            if (!state.isAdmin) {
                input.disabled = true;
                input.style.pointerEvents = 'none';
                input.style.cursor = 'not-allowed';
                input.title = t('invasion_sync_admin_only');

                if (!syncBadge && container.parentElement) {
                    syncBadge = document.createElement('div');
                    syncBadge.className = 'invasion-sync-badge';
                    syncBadge.style.cssText = 'font-size: 10px; font-weight: 600; color: #a1a1aa; margin-top: 4px; display: flex; align-items: center; gap: 4px;';
                    container.parentElement.appendChild(syncBadge);
                }
                if (syncBadge) {
                    syncBadge.textContent = t('invasion_sync_admin_only');
                }
            } else {
                input.disabled = false;
                input.style.pointerEvents = 'auto';
                input.style.cursor = 'pointer';

                if (!input.hasAttribute('data-admin-synced')) {
                    input.setAttribute('data-admin-synced', 'true');
                    input.addEventListener('input', (e) => {
                        const newColor = e.target.value;
                        if (!newColor) return;
                        try {
                            localStorage.setItem('dashboard.invasionColor', newColor);
                        } catch (_) {}
                        if (!state.settings) state.settings = {};
                        state.settings.invasionColor = newColor;
                        reconcileBossRows();

                        clearTimeout(invasionColorSyncTimeout);
                        invasionColorSyncTimeout = setTimeout(() => {
                            fetch('/settings/invasion-color', {
                                method: 'PUT',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'Accept': 'application/json'
                                },
                                body: JSON.stringify({ invasionColor: newColor })
                            }).catch(() => {});
                        }, 250);
                    });
                }

                if (!syncBadge && container.parentElement) {
                    syncBadge = document.createElement('div');
                    syncBadge.className = 'invasion-sync-badge';
                    syncBadge.style.cssText = 'font-size: 10px; font-weight: 600; color: #38bdf8; margin-top: 4px; display: flex; align-items: center; gap: 4px;';
                    container.parentElement.appendChild(syncBadge);
                }
                if (syncBadge) {
                    syncBadge.textContent = t('invasion_sync_all');
                }
            }
        }
    }

    function attachCustomTimeFormatToDialog() {
        const dialogs = document.querySelectorAll('[role="dialog"]');
        if (!dialogs.length) return;

        const pad2 = (n) => String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0');
        const setReactInputValue = (el, val) => {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) {
                setter.call(el, val);
            } else {
                el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const formatToIsoLocal = (d) => {
            return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
        };

        for (const dialog of dialogs) {
            // Remove any legacy custom widgets if present
            for (const oldWidget of dialog.querySelectorAll('.custom-dmy-24h-widget')) {
                oldWidget.remove();
            }

            const dtInputs = dialog.querySelectorAll('input[type="datetime-local"]');
            for (const input of dtInputs) {
                // Keep the original native <input type="datetime-local"> UI intact and force dd/mm/yyyy + 24-hour clock via en-GB locale
                if (input.getAttribute('lang') !== 'en-GB') {
                    input.setAttribute('lang', 'en-GB');
                }
                if (input.parentElement && input.parentElement.getAttribute('lang') !== 'en-GB') {
                    input.parentElement.setAttribute('lang', 'en-GB');
                }
                if (!input.getAttribute('step')) {
                    input.setAttribute('step', '1');
                }

                // Sync initial default time to server clock once when Update Spawn modal opens
                if ((input.id === 'shared-kt' || input.id === 'shared-st') && !input.dataset.serverTimeSynced) {
                    input.dataset.serverTimeSynced = 'true';
                    const serverNow = typeof window.getTrackerServerNow === 'function'
                        ? window.getTrackerServerNow()
                        : new Date(Date.now() + state.serverOffset);
                    setReactInputValue(input, formatToIsoLocal(serverNow));
                }
            }
        }
    }

    function enhanceUi() {
        if (!document.getElementById('action-toast-position')) {
            const s = document.createElement('style');
            s.id = 'action-toast-position';
            s.textContent = `
                .fixed.bottom-4.left-4 {
                    left: 12px !important;
                    bottom: calc(16px + var(--realtime-toast-offset, 0px)) !important;
                    right: auto !important;
                    transition: bottom 0.22s cubic-bezier(0.16, 1, 0.3, 1) !important;
                }
                .fixed.bottom-4.left-4 + .fixed.bottom-4.left-4 {
                    bottom: calc(64px + var(--realtime-toast-offset, 0px)) !important;
                }
                @keyframes webMarqueeBounce {
                    0%, 15% { transform: translateX(0); }
                    85%, 100% { transform: translateX(calc(-1 * var(--web-marquee-overflow, 50px))); }
                }
                .web-announcement-marquee {
                    display: inline-block !important;
                    white-space: nowrap !important;
                    animation: webMarqueeBounce var(--web-marquee-duration, 8s) ease-in-out infinite alternate !important;
                    will-change: transform;
                }
                .web-announcement-marquee:hover {
                    animation-play-state: paused !important;
                }
            `.trim();
            document.head.appendChild(s);
        }
        for (const link of document.querySelectorAll('a[href="/download"]')) link.style.display = 'none';
        for (const element of document.querySelectorAll('button, [role="button"], a, [title], [data-unified-tooltip], [data-i18n-title]')) {
            const existingTitle = element.getAttribute('title');
            if (existingTitle) {
                element.setAttribute('data-unified-tooltip', existingTitle);
                element.removeAttribute('title');
            }
            const source = element.getAttribute('data-unified-tooltip') || element.getAttribute('aria-label') || element.textContent || '';
            const translated = bilingualTooltip(source) || tooltipFromIcon(element);
            if (translated) {
                if (element.getAttribute('data-unified-tooltip') !== translated) {
                    element.setAttribute('data-unified-tooltip', translated);
                }
                if (element.getAttribute('aria-label') !== translated) {
                    element.setAttribute('aria-label', translated);
                }
            }
            if (element.hasAttribute('title')) {
                element.removeAttribute('title');
            }
        }
        if (window.attachAdminSettingsToReactDialog && document.querySelector('[role="dialog"]')) {
            window.attachAdminSettingsToReactDialog();
        }
        attachBossThaiNameToDialog();
        attachBossColorPickerToDialog();
        attachEventColorPickerToDialog();
        attachEventColorPickerToSettingsEvents();
        attachCustomTimeFormatToDialog();
        syncInvasionSettingsAdminLock();
        translateVisibleTooltips();
        translateVisibleUi();

        // Ensure web announcement banner smoothly scrolls horizontally if window is resized narrow
        const annP = document.querySelector('div[class*="border-violet-400"] p');
        if (annP) {
            const annParent = annP.parentElement;
            if (annParent) annParent.style.overflow = 'hidden';
            annP.classList.remove('web-announcement-marquee');
            annP.style.removeProperty('--web-marquee-overflow');
            annP.style.removeProperty('--web-marquee-duration');
            if (annP.scrollWidth > annP.clientWidth + 4 && annP.clientWidth > 0) {
                const overflow = annP.scrollWidth - annP.clientWidth + 16;
                const duration = Math.max(6, Math.min(30, Math.round(overflow / 30) + 4));
                annP.style.setProperty('--web-marquee-overflow', `${overflow}px`);
                annP.style.setProperty('--web-marquee-duration', `${duration}s`);
                annP.classList.add('web-announcement-marquee');
            }
        }
    }

    // Owner's rule 2026-12-16: bosses and events that spawn within 1 minute of each other sound
    // once. "soon" and "spawned" are separate rounds, and so is a special boss's own sound. Spawn
    // times are compared, not play times, so every screen groups the same way.
    const SOUND_GROUP_MS = 60 * 1000;
    function playSpawnSound(stage, path, spawnAt) {
        const key = `${stage}|${path}`;
        if (Math.abs(spawnAt - state.soundGroups.get(key)) <= SOUND_GROUP_MS) return;
        state.soundGroups.set(key, spawnAt);
        playSound(path);
    }

    function checkScheduledAlerts() {
        const now = Date.now() + state.serverOffset;
        const threshold = Number(setting('alertBeforeMinutes', 1)) * 60000;
        const globallyMuted = setting('muted', false) === true;
        if (globallyMuted) return;

        const items = [
            ...Array.from(state.bosses.values()).map(item => ({ item, kind: 'boss' })),
            ...Array.from(state.events.values()).map(item => ({ item, kind: 'event' }))
        ];
        const isFirstScan = !state.initialAlertScanDone;
        for (const { item, kind } of items) {
            if (!item.next_spawn || item.post_maintenance || isMuted(item.id, kind)) continue;

            // CRITICAL RULE: ถ้าบอสอินเว ปิดการมองเห็นห้ามแจ้งเตือน เปิดการมองเห็นเท่านั้นถึงแจ้งเตือนได้
            if (kind === 'boss' && item.is_invasion) {
                if (isInvasionHidden()) {
                    continue; // FORBID alert completely when invasion visibility is turned off
                }
            }

            const spawnAt = new Date(item.next_spawn).getTime();
            const diff = spawnAt - now;
            const preKey = `pre:${kind}:${item.id}:${item.next_spawn}`;
            const spawnKey = `spawn:${kind}:${item.id}:${item.next_spawn}`;

            // On initial page load, do not blast stale alerts for bosses that already spawned
            if (isFirstScan) {
                if (diff <= 0) state.alerted.add(spawnKey);
                if (diff <= threshold) state.alerted.add(preKey);
                continue;
            }

            // This bridge is the only player of boss/event alert sounds on every
            // page state (focused, unfocused, hidden, desktop app). The React
            // dashboard's copies are disabled by scripts/patch-dashboard-alert-audio.js.
            if (diff > 0 && diff <= threshold && !state.alerted.has(preKey)) {
                state.alerted.add(preKey);
                playSpawnSound('soon', soundPath(alertBeforeSoundKey(item, kind), '/alert.mp3'), spawnAt);
                const minLeft = Math.max(1, Math.ceil(diff / 60000));
                const alertInfo = getItemAlertDisplay(item, kind);
                showNotice(
                    t('spawn_soon_notice', { name: alertInfo.plainName, min: minLeft }),
                    false,
                    `${kind}_${item.id}`,
                    'spawn_soon',
                    {
                        color: alertInfo.color,
                        isInvasion: alertInfo.isInvasion,
                        invColor: alertInfo.invColor,
                        rawName: alertInfo.shownName,
                        prefixTag: alertInfo.prefixTag,
                        location: alertInfo.locationText,
                        minLeft: minLeft
                    }
                );
            }
            if (diff <= 0 && diff > -90000 && !state.alerted.has(spawnKey)) {
                state.alerted.add(spawnKey);
                // Rift (owner 2026-12-08): a lobby nobody marked did not spawn, so no spawned sound
                // or notice. PURPLE plays its own 'rift_opened' sound; ✅ pins the row as NOW.
                if (kind === 'boss' && item.kind === 'rift' && !item.pinned_alive) continue;
                const selected = justSpawnedSoundKey();
                if (selected !== 'off') {
                    playSpawnSound('spawned', selected === 'default' ? '/just-spawned.mp3' : soundPath(selected, '/just-spawned.mp3'), spawnAt);
                }
                const alertInfo = getItemAlertDisplay(item, kind);
                showNotice(
                    t('spawned_notice', { name: alertInfo.plainName }),
                    true,
                    `${kind}_${item.id}`,
                    'spawned',
                    {
                        color: alertInfo.color,
                        isInvasion: alertInfo.isInvasion,
                        invColor: alertInfo.invColor,
                        rawName: alertInfo.shownName,
                        prefixTag: alertInfo.prefixTag,
                        location: alertInfo.locationText
                    }
                );
            }
        }
        state.initialAlertScanDone = true;
    }

    let wakeLockSentinel = null;
    let wakeLockFallbackVideo = null;

    async function requestScreenWakeLock() {
        if (document.visibilityState !== 'visible') return;

        // 1. Standard W3C Screen Wake Lock API (Android Chrome, iOS/iPadOS Safari 16.4+, Edge)
        if ('wakeLock' in navigator && navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
            try {
                if (!wakeLockSentinel || wakeLockSentinel.released) {
                    wakeLockSentinel = await navigator.wakeLock.request('screen');
                    wakeLockSentinel.addEventListener('release', () => {
                        wakeLockSentinel = null;
                    });
                }
                return;
            } catch (_) {}
        }

        // 2. Fallback for older iOS/Android WebViews using a tiny silent looping playsinline video
        try {
            if (!wakeLockFallbackVideo) {
                const v = document.createElement('video');
                v.setAttribute('playsinline', '');
                v.setAttribute('webkit-playsinline', '');
                v.setAttribute('muted', '');
                v.setAttribute('loop', '');
                v.muted = true;
                v.loop = true;
                v.style.cssText = 'position:fixed;top:-10px;left:-10px;width:1px;height:1px;opacity:0.001;pointer-events:none;z-index:-1;';
                // Minimal valid MP4 base64 stream to keep mobile display awake
                v.src = 'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE0OCByMjc5NSA2YThhOWI2IC0gSC4yNjQvTVBFRy00 AVCIGNvZGVjIC0gQ29weXJpZ2h0IDIwMDMtMjAxNyAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTEgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBtZT1oZXggc3VibWU9MiBwcyk9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0wIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0wIHRocmVhZHM9NiBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVSYXl9Y29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTAgcmM9Y3JmIG1idHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCB2YnZfbWF4cmF0ZT0wIHZidl9idWZzaXplPTAgY3JmX21heD0wLjAgbmFsX2hyZD1ub25lIGZpbGxlcj0wIGlwX3JhdGlvPTEuNDAgYXE9MToxLjAw ';
                document.body.appendChild(v);
                wakeLockFallbackVideo = v;
            }
            if (wakeLockFallbackVideo.paused) {
                wakeLockFallbackVideo.play().catch(() => {});
            }
        } catch (_) {}
    }

    function initScreenWakeLock() {
        requestScreenWakeLock();
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                requestScreenWakeLock();
            }
        });
        const onUserGesture = () => {
            requestScreenWakeLock();
        };
        document.addEventListener('touchstart', onUserGesture, { passive: true });
        document.addEventListener('pointerdown', onUserGesture, { passive: true });
        document.addEventListener('click', onUserGesture, { passive: true });
        setInterval(() => {
            if (document.visibilityState === 'visible' && (!wakeLockSentinel || wakeLockSentinel.released)) {
                requestScreenWakeLock();
            }
        }, 20000);
    }

    document.addEventListener('DOMContentLoaded', () => {
        readInitialData();
        ensureStatusButton();
        ensureLanguageButton();
        mountCompactHeaderControls();
        translateVisibleUi();
        enhanceUi();
        reconcileBossRows();
        applyTimezoneDisplay(false);
        state.audioUnlocked = localStorage.getItem('dashboard.audioUnlocked') === 'true';
        updateStatus();
        initScreenWakeLock();
        const unlockOnFirstInteraction = () => unlockAudio();
        document.addEventListener('pointerdown', unlockOnFirstInteraction, { once: true, passive: true });
        document.addEventListener('keydown', unlockOnFirstInteraction, { once: true });
        connectStream();
        checkScheduledAlerts();
        setInterval(checkScheduledAlerts, 1000);
        setInterval(pollLiveEventFallback, 5000);
        setInterval(reconcileBossRows, 1000);
        window.addEventListener('offline', () => updateStatus(t('offline_notice')));
        window.addEventListener('online', () => updateStatus());
        window.addEventListener('resize', () => enhanceUi());
        window.addEventListener('storage', (e) => {
            if (e.key === 'dashboard.invasionColor') reconcileBossRows();
        });
        document.addEventListener('input', (e) => {
            if (e.target && (e.target.type === 'color' || e.target.id === 'setting-invasion-color')) {
                reconcileBossRows();
            }
        });
        let uiRefreshPending = false;
        new MutationObserver(() => {
            if (uiRefreshPending) return;
            uiRefreshPending = true;
            requestAnimationFrame(() => {
                uiRefreshPending = false;
                enhanceUi();
                mountCompactHeaderControls();
                reconcileBossRows();
                applyTimezoneDisplay(false);
            });
        }).observe(document.body, { childList: true, characterData: true, subtree: true });
    });
})();
