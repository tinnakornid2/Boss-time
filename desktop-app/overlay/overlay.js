const POLL_URL = 'https://boss-time-eloni.vercel.app/poll';

// Exact Lucide SVG icons matching the web dashboard
const ICONS = {
    zap: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-zap"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"></path></svg>`,
    check: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-check"><path d="M20 6 9 17l-5-5"></path></svg>`,
    clock: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-clock"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>`,
    lock: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-lock"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>`,
    unlock: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-unlock"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path></svg>`,
    appWindow: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-app-window"><rect x="2" y="4" width="20" height="16" rx="2"></rect><path d="M10 4v4"></path><path d="M2 8h20"></path></svg>`,
    bell: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-bell"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"></path><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"></path></svg>`,
    flame: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-flame"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"></path></svg>`,
    type: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-type"><polyline points="4 7 4 4 20 4 20 7"></polyline><line x1="9" y1="20" x2="15" y2="20"></line><line x1="12" y1="4" x2="12" y2="20"></line></svg>`
};

// Available 7 Fonts matching Web Dashboard
const AVAILABLE_FONTS = [
    { value: 'Google Sans Flex', label: 'Aa' },
    { value: 'Open Sans', label: 'Aa' },
    { value: 'New Rocker', label: 'Aa' },
    { value: 'Google Sans Code', label: 'Aa' },
    { value: 'PT Serif', label: 'Aa' },
    { value: 'Sancreek', label: 'Aa' },
    { value: 'Arbutus', label: 'Aa' }
];

const state = {
    serverOffset: 0,
    bosses: [],
    events: [],
    settings: {},
    alerted: new Set(),
    isClickThrough: false,
    isHoveringInteractive: false,
    fontSize: 11,
    font: 'Google Sans Flex',
    opacity: 65,
    clickThroughHotkey: 'Alt+F12',
    panelWidth: 36,
    isAdmin: false,
    appVersion: null,
    isFontPanelOpen: false,
    showLocation: false,
    announcement: null,
    lang: 'th',
    focusMode: false,
    lastFreshSnapshotAt: 0,
    serverSnapshotStale: false
};

// Boss Color Cache to ensure custom font colors never revert to white
const bossColorCache = new Map();

function cacheBossColor(id, color) {
    if (!id) return;
    const numId = Number(id);
    const clean = color && String(color).trim();
    if (clean && clean !== '#ffffff') {
        bossColorCache.set(numId, clean);
        try { localStorage.setItem(`boss_color_${numId}`, clean); } catch (_) {}
    }
}

function getCachedBossColor(id) {
    if (!id) return null;
    const numId = Number(id);
    if (bossColorCache.has(numId)) return bossColorCache.get(numId);
    try {
        const stored = localStorage.getItem(`boss_color_${numId}`);
        if (stored && stored !== '#ffffff') {
            bossColorCache.set(numId, stored);
            return stored;
        }
    } catch (_) {}
    return null;
}

const I18N_HUD = {
    th: {
        boss_hud: 'BOSS HUD',
        group_spawned: '🔥 เกิดแล้ว (Spawned)',
        group_alert: '🔔 แจ้งเตือน (Alert)',
        group_upcoming: '⏳ กำลังจะเกิด (Upcoming)',
        group_unset: '💤 ยังไม่ตั้งเวลา (Unset)',
        focus_empty: 'ไม่มีบอสที่กำลังเกิดหรือใกล้เกิด',
        focus_on: 'แสดง NOW และ 5 รายการใกล้เกิด · คลิกเพื่อแสดงทั้งหมด',
        focus_off: 'แสดงทั้งหมด · คลิกเพื่อดู NOW และ 5 รายการใกล้เกิด',
        clickthrough_hint: 'กด {key} เพื่อกลับ',
        main_window_section: 'หน้าต่างหลัก (ไม่ใช่ HUD)',
        main_window_width: 'ความกว้าง:',
        empty: 'ไม่มีข้อมูลบอสและกิจกรรม',
        connecting: 'กำลังเชื่อมต่อข้อมูลบอส...',
        connection_live: 'เชื่อมต่อแล้ว',
        connection_connecting: 'กำลังเชื่อมต่อ...',
        connection_stale: 'กำลังเชื่อมต่อใหม่ · ข้อมูลล่าสุด {time}',
        connection_stale_no_time: 'กำลังเชื่อมต่อใหม่ · ข้อมูลอาจไม่สด',
        label_font_size: 'ขนาดตัวอักษร:',
        label_font_family: 'แบบอักษร:',
        label_show_location: 'แสดงสถานที่:',
        label_show_invasion: 'บอสอินเวชั่น:',
        label_panel_width: 'ความกว้างโปรแกรมหลัก:',
        label_opacity: 'ความโปร่งแสง:',
        label_text_opacity: 'ความใสตัวอักษร:',
        label_hotkey: 'ปุ่มลัดโปร่งแสง:',
        label_custom_key: 'กดคีย์บนคีย์บอร์ด:',
        loc_show: 'แสดง',
        loc_hide: 'ซ่อน',
        tooltip_settings: 'เมนู HUD: โฟกัส, หน้าต่างหลัก, ตัวอักษร, ความโปร่งแสง',
        menu_focus: 'โหมดโฟกัส',
        menu_open_main: 'หน้าต่างหลัก',
        tooltip_clickthrough: 'สลับโหมดคลิกทะลุโปร่งแสง',
        tooltip_openmain: 'เปิดหน้าต่างหลัก (Full Dashboard)',
        tooltip_killnow: 'Kill now (คลิก 2 ครั้ง)',
        tooltip_killnow_confirm: 'คลิกอีกครั้งเพื่อยืนยัน Kill Now',
        tooltip_manual_time: 'กำหนดเวลาตายเอง (Admin)',
        tooltip_alert: 'คลิกเพื่อแจ้งเตือนสมาชิก (Admin Alert)',
        time_drawer_title: '🕒 ใส่เวลาตายเอง: ',
        time_preset_now: 'ตอนนี้',
        time_preset_save: '✓ บันทึก',
        toast_alert_sent: '🔔 แจ้งเตือนบอส [{name}] ให้สมาชิกเรียบร้อย!',
        toast_alert_cleared: '🔕 ยกเลิกการแจ้งเตือนบอส [{name}] แล้ว',
        toast_alert_fail: '⚠️ ไม่สามารถส่งแจ้งเตือนได้ ({error})',
        toast_kill_confirm: '⚡ คลิก Kill Now อีกครั้งเพื่อยืนยัน [{name}]',
        toast_kill_success: '⚔️ บันทึกการฆ่า [{name}] สำเร็จ!',
        toast_kill_fail: '⚠️ Kill Now ไม่สำเร็จ: {error}',
        toast_time_success: '🕒 บันทึกเวลา {time} ของ [{name}] สำเร็จ!',
        toast_time_fail: '⚠️ บันทึกเวลาไม่สำเร็จ: {error}',
        toast_hotkey_success: '✨ ตั้งปุ่มลัดโปร่งแสงเป็น [{key}] สำเร็จ!',
        toast_hotkey_fail: '⚠️ ไม่สามารถตั้งปุ่ม {key} ได้ ({error})',
        tooltip_font_minus: 'ลดขนาด (ต่ำสุด 7px)',
        tooltip_font_plus: 'เพิ่มขนาด (สูงสุด 18px)',
        tooltip_width_minus: 'ลดความกว้างหน้าต่างหลัก',
        tooltip_width_toggle: 'คลิกเพื่อสลับ 36rem / 100%',
        tooltip_width_plus: 'เพิ่มความกว้างหน้าต่างหลัก',
        hotkey_default: 'Alt + F12 (ค่าเริ่มต้น)',
        hotkey_ctrl_f10: 'Ctrl + F10',
        hotkey_ctrl_f11: 'Ctrl + F11',
        hotkey_alt_f10: 'Alt + F10',
        hotkey_alt_f11: 'Alt + F11',
        hotkey_ctrl_shift_z: 'Ctrl + Shift + Z',
        hotkey_f11: 'F11 (ปุ่มเดียว)',
        hotkey_f12: 'F12 (ปุ่มเดียว)',
        hotkey_custom: 'กดปุ่มกำหนดเอง...',
        ph_press_key: 'กดปุ่มที่ต้องการ...',
        tooltip_save_hotkey: 'บันทึกปุ่มนี้',
        toast_update_available: '🚀 New update available: v{version} [Click to update]',
        toast_reloading: '🔄 System update found ({version}) reloading automatically...',
        toast_server_reload: '🔄 รีโหลดข้อมูลล่าสุดจากเซิร์ฟเวอร์...',
        status_connecting_hint: 'กำลังเชื่อมต่อข้อมูลบอส...<br><span style="font-size: 10px; color: #64748b;">(หากยังไม่ได้เข้าสู่ระบบ กรุณาเข้าสู่ระบบที่หน้าต่างหลัก)</span>',
        btn_open_main: '🪟 เปิดหน้าต่างหลัก',
        time_in_1min: 'อีก 1 นาที',
        time_spawned: 'เกิดแล้ว!'
    },
    en: {
        boss_hud: 'BOSS HUD',
        group_spawned: '🔥 SPAWNED',
        group_alert: '🔔 ALERT',
        group_upcoming: '⏳ UPCOMING',
        group_unset: '💤 UNSET',
        focus_empty: 'No spawned or upcoming bosses',
        focus_on: 'Showing NOW and next 5 · Click to show all',
        focus_off: 'Showing all · Click for NOW and next 5',
        clickthrough_hint: '{key} to return',
        main_window_section: 'Main window (not HUD)',
        main_window_width: 'Width:',
        empty: 'No boss data available',
        connecting: 'Connecting boss data...',
        connection_live: 'Connected',
        connection_connecting: 'Connecting...',
        connection_stale: 'Reconnecting · Last fresh data {time}',
        connection_stale_no_time: 'Reconnecting · Data may be stale',
        label_font_size: 'Font Size:',
        label_font_family: 'Font Family:',
        label_show_location: 'Show Location:',
        label_show_invasion: 'Invasion Bosses:',
        label_panel_width: 'Main Window Width:',
        label_opacity: 'HUD Opacity:',
        label_text_opacity: 'Text Opacity:',
        label_hotkey: 'Click-Thru Hotkey:',
        label_custom_key: 'Press Keyboard Keys:',
        loc_show: 'Show',
        loc_hide: 'Hide',
        tooltip_settings: 'HUD menu: focus, main window, font, opacity',
        menu_focus: 'Focus mode',
        menu_open_main: 'Main window',
        tooltip_clickthrough: 'Toggle Click-Through Mode',
        tooltip_openmain: 'Open Main Dashboard',
        tooltip_killnow: 'Kill Now (Click 2x)',
        tooltip_killnow_confirm: 'Click again to confirm Kill Now',
        tooltip_manual_time: 'Set Custom Kill Time (Admin)',
        tooltip_alert: 'Click to alert members (Admin Alert)',
        time_drawer_title: '🕒 Custom kill time: ',
        time_preset_now: 'Now',
        time_preset_save: '✓ Save',
        toast_alert_sent: '🔔 Boss alert sent for [{name}]!',
        toast_alert_cleared: '🔕 Cleared alert for [{name}]',
        toast_alert_fail: '⚠️ Failed to send alert ({error})',
        toast_kill_confirm: '⚡ Click Kill Now again to confirm [{name}]',
        toast_kill_success: '⚔️ Recorded kill for [{name}]!',
        toast_kill_fail: '⚠️ Failed to Kill Now: {error}',
        toast_time_success: '🕒 Saved time {time} for [{name}]!',
        toast_time_fail: '⚠️ Failed to save time: {error}',
        toast_hotkey_success: '✨ Click-through hotkey set to [{key}]!',
        toast_hotkey_fail: '⚠️ Failed to set hotkey {key} ({error})',
        tooltip_font_minus: 'Decrease font size (min 7px)',
        tooltip_font_plus: 'Increase font size (max 18px)',
        tooltip_width_minus: 'Decrease main window width',
        tooltip_width_toggle: 'Click to toggle 36rem / 100%',
        tooltip_width_plus: 'Increase main window width',
        hotkey_default: 'Alt + F12 (Default)',
        hotkey_ctrl_f10: 'Ctrl + F10',
        hotkey_ctrl_f11: 'Ctrl + F11',
        hotkey_alt_f10: 'Alt + F10',
        hotkey_alt_f11: 'Alt + F11',
        hotkey_ctrl_shift_z: 'Ctrl + Shift + Z',
        hotkey_f11: 'F11 (Single Key)',
        hotkey_f12: 'F12 (Single Key)',
        hotkey_custom: 'Custom hotkey...',
        ph_press_key: 'Press desired key...',
        tooltip_save_hotkey: 'Save hotkey',
        toast_update_available: '🚀 New update available: v{version} [Click to update]',
        toast_reloading: '🔄 System update found ({version}) reloading automatically...',
        toast_server_reload: '🔄 Reloading latest data from server...',
        status_connecting_hint: 'Connecting to boss tracker...<br><span style="font-size: 10px; color: #64748b;">(Please make sure you are logged in on the main window)</span>',
        btn_open_main: '🪟 Open Main Window',
        time_in_1min: 'in 1 min',
        time_spawned: 'Spawned!'
    }
};

function t(key, params = {}) {
    const lang = state.lang === 'th' ? 'th' : 'en';
    let text = (I18N_HUD[lang] && I18N_HUD[lang][key]) || (I18N_HUD.en && I18N_HUD.en[key]) || key;
    for (const [k, v] of Object.entries(params)) {
        text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), v);
    }
    return text;
}

function formatHotkeyForDisplay(accelerator) {
    if (!accelerator) return 'Alt+F12';
    return accelerator
        .replace('CommandOrControl', 'Ctrl')
        .replace('Control', 'Ctrl');
}

const dom = {
    hudPanel: document.getElementById('hudPanel'),
    btnHudFocus: document.getElementById('btnHudFocus'),
    hudClickThroughHint: document.getElementById('hudClickThroughHint'),
    hudConnection: document.getElementById('hudConnection'),
    hudConnectionText: document.getElementById('hudConnectionText'),
    hudStatusDot: document.getElementById('hudStatusDot'),
    bossListContainer: document.getElementById('bossListContainer'),
    toastContainer: document.getElementById('toastContainer'),
    hudAnnouncement: document.getElementById('hudAnnouncement'),
    hudAnnouncementTrack: document.getElementById('hudAnnouncementTrack'),
    hudAnnouncementText: document.getElementById('hudAnnouncementText'),
    btnClickThrough: document.getElementById('btnClickThrough'),
    clickThroughIcon: document.getElementById('clickThroughIcon'),
    clickThroughLabel: document.getElementById('clickThroughLabel'),
    btnOpenMain: document.getElementById('btnOpenMain'),
    btnFontSettings: document.getElementById('btnFontSettings'),
    fontSizeDisplay: document.getElementById('fontSizeDisplay'),
    hudFontPanel: document.getElementById('hudFontPanel'),
    btnFontSizeMinus: document.getElementById('btnFontSizeMinus'),
    btnFontSizePlus: document.getElementById('btnFontSizePlus'),
    stepperValue: document.getElementById('stepperValue'),
    fontPillsContainer: document.getElementById('fontPillsContainer'),
    btnPanelWidthMinus: document.getElementById('btnPanelWidthMinus'),
    btnPanelWidthPlus: document.getElementById('btnPanelWidthPlus'),
    panelWidthDisplay: document.getElementById('panelWidthDisplay'),
    opacitySlider: document.getElementById('opacitySlider'),
    opacityDisplay: document.getElementById('opacityDisplay'),
    textOpacitySlider: document.getElementById('textOpacitySlider'),
    textOpacityDisplay: document.getElementById('textOpacityDisplay'),
    labelTextOpacity: document.getElementById('labelTextOpacity'),
    hotkeySelect: document.getElementById('hotkeySelect'),
    customHotkeyRow: document.getElementById('customHotkeyRow'),
    customHotkeyInput: document.getElementById('customHotkeyInput'),
    btnSaveCustomHotkey: document.getElementById('btnSaveCustomHotkey'),
    chkShowLocation: document.getElementById('chkShowLocation'),
    locationStatusText: document.getElementById('locationStatusText'),
    rowShowInvasion: document.getElementById('rowShowInvasion'),
    chkShowInvasion: document.getElementById('chkShowInvasion'),
    invasionStatusText: document.getElementById('invasionStatusText'),
    labelFontSize: document.getElementById('labelFontSize'),
    labelFontFamily: document.getElementById('labelFontFamily'),
    labelShowLocation: document.getElementById('labelShowLocation'),
    labelShowInvasion: document.getElementById('labelShowInvasion'),
    labelPanelWidth: document.getElementById('labelPanelWidth'),
    labelMainWindowSection: document.getElementById('labelMainWindowSection'),
    labelOpacity: document.getElementById('labelOpacity'),
    labelHotkey: document.getElementById('labelHotkey'),
    labelCustomKey: document.getElementById('labelCustomKey')
};

// Electron Bridge Integration
if (window.electronAPI) {
    window.electronAPI.getClickThrough().then(updateClickThroughUI);
    window.electronAPI.onClickThroughChanged(updateClickThroughUI);

    dom.btnClickThrough.addEventListener('click', () => {
        window.electronAPI.toggleClickThrough();
    });

    dom.btnOpenMain.addEventListener('click', () => {
        window.electronAPI.showMainWindow();
    });

    if (typeof window.electronAPI.onFontSettingsChanged === 'function') {
        window.electronAPI.onFontSettingsChanged((s) => {
            if (s && (s.fontSize || s.font)) {
                applyFontSettings(s.fontSize || state.fontSize, s.font || state.font, false);
            }
        });
    }

    if (typeof window.electronAPI.onPanelWidthChanged === 'function') {
        window.electronAPI.onPanelWidthChanged((rem) => {
            applyPanelWidth(rem, false);
        });
    }

    if (typeof window.electronAPI.onTrackerDataUpdated === 'function') {
        window.electronAPI.onTrackerDataUpdated((res) => {
            if (res && res.ok && res.unchanged) {
                if (Number.isFinite(res.serverTime)) state.serverOffset = res.serverTime - Date.now();
                // "Unchanged" is a fresh answer too; without this the HUD would look disconnected.
                if (!state.serverSnapshotStale) state.lastFreshSnapshotAt = Date.now();
                renderConnectionStatus();
                return;
            }
            if (res && res.ok && res.data) {
                if (typeof res.isAdmin === 'boolean') {
                    state.isAdmin = res.isAdmin;
                    updateAdminVisibility();
                }
                if (res.lang && (res.lang === 'en' || res.lang === 'th') && res.lang !== state.lang) {
                    setHudLanguage(res.lang);
                }
                if (typeof res.showLocation === 'boolean' && res.showLocation !== state.showLocation) {
                    applyShowLocation(res.showLocation, false);
                }
                if (typeof res.timeZoneOffset === 'number') {
                    state.timeZoneOffset = res.timeZoneOffset;
                }
                if (typeof res.hideInvasionBosses === 'boolean') {
                    state.settings.hideInvasionBosses = res.hideInvasionBosses;
                    if (dom.chkShowInvasion) dom.chkShowInvasion.checked = !res.hideInvasionBosses;
                    if (dom.invasionStatusText) dom.invasionStatusText.textContent = !res.hideInvasionBosses ? t('loc_show') : t('loc_hide');
                }
                applyTrackerSnapshot(res.data);
            } else if (res?.notAuthenticated || res?.status === 401 || res?.status === 403) {
                state.bosses = [];
                state.events = [];
                state.lastFreshSnapshotAt = 0;
                state.serverSnapshotStale = false;
                if (dom.bossListContainer) {
                    dom.bossListContainer.innerHTML = '';
                }
                renderConnectionStatus();
            }
            // Temporary network/server failure: keep the last snapshot and local countdown.
        });
    }

    if (typeof window.electronAPI.onLanguageChanged === 'function') {
        window.electronAPI.onLanguageChanged((lang) => {
            if (lang && (lang === 'en' || lang === 'th')) {
                setHudLanguage(lang);
            }
        });
    }

    if (typeof window.electronAPI.getHudSettings === 'function') {
        window.electronAPI.getHudSettings().then(settings => {
            if (settings) {
                if (settings.opacity) applyOpacity(Math.round(settings.opacity * 100), false);
                if (settings.clickThroughHotkey) applyHotkey(settings.clickThroughHotkey, false);
            }
        });
    }
}

function updateClickThroughUI(active) {
    state.isClickThrough = Boolean(active);
    if (state.isClickThrough) {
        dom.btnClickThrough.classList.add('active');
        dom.hudPanel.classList.add('click-through-active');
        document.body.classList.add('click-through-active');
        dom.clickThroughIcon.innerHTML = ICONS.lock;
        dom.clickThroughLabel.textContent = 'Click-Thru';
    } else {
        dom.btnClickThrough.classList.remove('active');
        dom.hudPanel.classList.remove('click-through-active');
        document.body.classList.remove('click-through-active');
        dom.clickThroughIcon.innerHTML = ICONS.unlock;
        dom.clickThroughLabel.textContent = formatHotkeyForDisplay(state.clickThroughHotkey);
    }
    updateClickThroughHint();
}

// The hotkey hint shows for a few seconds when click-through starts, then fades; the header
// button keeps showing the hotkey, so nothing stays over the game.
const CLICK_THROUGH_HINT_MS = 3000;
let clickThroughHintTimer = null;

function hideClickThroughHint() {
    if (dom.hudConnection) dom.hudConnection.classList.remove('show-hint');
    if (dom.hudClickThroughHint) dom.hudClickThroughHint.style.display = 'none';
}

function updateClickThroughHint() {
    if (!dom.hudClickThroughHint) return;
    clearTimeout(clickThroughHintTimer);
    if (!state.isClickThrough) {
        hideClickThroughHint();
        return;
    }
    dom.hudClickThroughHint.textContent = t('clickthrough_hint', {
        key: formatHotkeyForDisplay(state.clickThroughHotkey)
    });
    dom.hudClickThroughHint.style.display = 'inline';
    if (dom.hudConnection) dom.hudConnection.classList.add('show-hint');
    clickThroughHintTimer = setTimeout(hideClickThroughHint, CLICK_THROUGH_HINT_MS);
}

function updateFocusModeUI() {
    if (!dom.btnHudFocus) return;
    dom.btnHudFocus.classList.toggle('active', state.focusMode);
    dom.btnHudFocus.setAttribute('aria-pressed', String(state.focusMode));
    dom.btnHudFocus.title = t(state.focusMode ? 'focus_on' : 'focus_off');
}

// Smart Hit-Testing:
// In Click-Through mode, mouse clicks pass through to Lineage 2.
// Controls in the top bar and settings panel remain interactive.
document.addEventListener('mousemove', (e) => {
    if (!state.isClickThrough || !window.electronAPI) return;
    const target = e.target.closest('.hud-header, .hud-font-panel, .btn-icon, .btn-stepper, .btn-font-pill, .hud-slider, .hud-switch, .opacity-slider, .hotkey-select, .custom-hotkey-input');
    if (target) {
        if (!state.isHoveringInteractive) {
            state.isHoveringInteractive = true;
            window.electronAPI.setIgnoreMouseEvents(false);
        }
    } else {
        if (state.isHoveringInteractive) {
            state.isHoveringInteractive = false;
            window.electronAPI.setIgnoreMouseEvents(true, { forward: true });
        }
    }
});

function applyShowLocation(val, save = true) {
    state.showLocation = Boolean(val);
    if (dom.chkShowLocation) dom.chkShowLocation.checked = state.showLocation;
    if (dom.locationStatusText) {
        dom.locationStatusText.textContent = state.showLocation ? t('loc_show') : t('loc_hide');
    }
    if (save) {
        try {
            localStorage.setItem('dashboard.showLocation_hud_local', 'true');
            localStorage.setItem('dashboard.showLocation', state.showLocation ? 'true' : 'false');
        } catch (_) {}
    }
    renderBossList();
}

function applyShowInvasion(val, save = true) {
    const show = Boolean(val);
    state.settings.hideInvasionBosses = !show;
    if (dom.chkShowInvasion) dom.chkShowInvasion.checked = show;
    if (dom.invasionStatusText) {
        dom.invasionStatusText.textContent = show ? t('loc_show') : t('loc_hide');
    }
    if (save) {
        try {
            localStorage.setItem('dashboard.hideInvasionBosses', !show ? 'true' : 'false');
        } catch (_) {}
        if (window.electronAPI && typeof window.electronAPI.syncInvasionVisibility === 'function') {
            window.electronAPI.syncInvasionVisibility(!show).catch(() => {});
        }
    }
    renderBossList();
}

function setHudLanguage(lang) {
    if (lang !== 'th' && lang !== 'en') lang = 'en';
    state.lang = lang;
    try {
        localStorage.setItem('tracker_lang', lang);
    } catch (_) {}
    updateHudLanguageUI();
    updateAdminVisibility();
    renderBossList();
}

function updateHudLanguageUI() {
    const l = state.lang === 'en' ? 'en' : 'th';
    document.documentElement.lang = l;
    if (dom.labelFontSize) dom.labelFontSize.textContent = t('label_font_size');
    if (dom.labelFontFamily) dom.labelFontFamily.textContent = t('label_font_family');
    if (dom.labelShowLocation) dom.labelShowLocation.textContent = t('label_show_location');
    if (dom.labelShowInvasion) dom.labelShowInvasion.textContent = t('label_show_invasion');
    if (dom.labelMainWindowSection) dom.labelMainWindowSection.textContent = t('main_window_section');
    if (dom.labelPanelWidth) dom.labelPanelWidth.textContent = t('main_window_width');
    if (dom.labelOpacity) dom.labelOpacity.textContent = t('label_opacity');
    if (dom.labelTextOpacity) dom.labelTextOpacity.textContent = t('label_text_opacity');
    if (dom.labelHotkey) dom.labelHotkey.textContent = t('label_hotkey');
    if (dom.labelCustomKey) dom.labelCustomKey.textContent = t('label_custom_key');
    if (dom.locationStatusText) dom.locationStatusText.textContent = state.showLocation ? t('loc_show') : t('loc_hide');
    if (dom.invasionStatusText) dom.invasionStatusText.textContent = !state.settings.hideInvasionBosses ? t('loc_show') : t('loc_hide');
    if (dom.btnFontSettings) dom.btnFontSettings.title = t('tooltip_settings');
    if (dom.btnClickThrough) dom.btnClickThrough.title = t('tooltip_clickthrough');
    if (dom.btnOpenMain) dom.btnOpenMain.title = t('tooltip_openmain');
    const menuFocusText = document.getElementById('menuFocusText');
    if (menuFocusText) menuFocusText.textContent = t('menu_focus');
    const menuOpenMainText = document.getElementById('menuOpenMainText');
    if (menuOpenMainText) menuOpenMainText.textContent = t('menu_open_main');
    updateClickThroughHint();
    updateFocusModeUI();
    renderConnectionStatus();

    // Controls & Tooltips inside font panel
    if (dom.btnFontSizeMinus) dom.btnFontSizeMinus.title = t('tooltip_font_minus');
    if (dom.btnFontSizePlus) dom.btnFontSizePlus.title = t('tooltip_font_plus');
    if (dom.btnPanelWidthMinus) dom.btnPanelWidthMinus.title = t('tooltip_width_minus');
    if (dom.panelWidthDisplay) dom.panelWidthDisplay.title = t('tooltip_width_toggle');
    if (dom.btnPanelWidthPlus) dom.btnPanelWidthPlus.title = t('tooltip_width_plus');
    if (dom.customHotkeyInput) dom.customHotkeyInput.placeholder = t('ph_press_key');
    if (dom.btnSaveCustomHotkey) dom.btnSaveCustomHotkey.title = t('tooltip_save_hotkey');

    // Select options in Hotkey select
    if (dom.hotkeySelect) {
        const optDefault = dom.hotkeySelect.querySelector('option[value="Alt+F12"]');
        if (optDefault) optDefault.textContent = t('hotkey_default');
        const optF11 = dom.hotkeySelect.querySelector('option[value="F11"]');
        if (optF11) optF11.textContent = t('hotkey_f11');
        const optF12 = dom.hotkeySelect.querySelector('option[value="F12"]');
        if (optF12) optF12.textContent = t('hotkey_f12');
        const optCustom = dom.hotkeySelect.querySelector('option[value="custom"]');
        if (optCustom) optCustom.textContent = t('hotkey_custom');
    }

    // Refresh empty state if visible
    const emptyEl = dom.bossListContainer?.querySelector('.hud-empty');
    if (emptyEl && (!state.bosses || state.bosses.length === 0)) {
        renderBossList();
    }
    updateAdminVisibility();
}

function updateAdminVisibility() {
    if (dom.rowShowInvasion) {
        dom.rowShowInvasion.style.display = state.isAdmin ? 'flex' : 'none';
    }
}

// -------------------------------------------------------------
// Font & Display Settings System
// -------------------------------------------------------------
function initFontSettings() {
    renderFontPills();

    dom.btnFontSettings.addEventListener('click', (e) => {
        e.stopPropagation();
        state.isFontPanelOpen = !state.isFontPanelOpen;
        dom.hudFontPanel.classList.toggle('active', state.isFontPanelOpen);
        dom.btnFontSettings.classList.toggle('active', state.isFontPanelOpen);
    });

    document.addEventListener('click', (e) => {
        if (state.isFontPanelOpen && !dom.hudFontPanel.contains(e.target) && !dom.btnFontSettings.contains(e.target)) {
            state.isFontPanelOpen = false;
            dom.hudFontPanel.classList.remove('active');
            dom.btnFontSettings.classList.remove('active');
        }
    });

    dom.btnFontSizeMinus.addEventListener('click', (e) => {
        e.stopPropagation();
        applyFontSettings(state.fontSize - 1, state.font, true);
    });

    dom.btnFontSizePlus.addEventListener('click', (e) => {
        e.stopPropagation();
        applyFontSettings(state.fontSize + 1, state.font, true);
    });

    // Location toggle listener
    if (dom.chkShowLocation) {
        dom.chkShowLocation.addEventListener('change', () => {
            applyShowLocation(dom.chkShowLocation.checked, true);
        });
    }

    // Invasion toggle listener
    if (dom.chkShowInvasion) {
        dom.chkShowInvasion.addEventListener('change', () => {
            applyShowInvasion(dom.chkShowInvasion.checked, true);
        });
    }

    // Load initial showLocation
    try {
        const savedLoc = localStorage.getItem('dashboard.showLocation');
        if (savedLoc !== null) {
            applyShowLocation(savedLoc === 'true', false);
        } else {
            applyShowLocation(false, false);
        }
    } catch (_) {
        applyShowLocation(false, false);
    }

    // Load initial language
    try {
        const savedLang = localStorage.getItem('tracker_lang');
        if (savedLang === 'en' || savedLang === 'th') {
            state.lang = savedLang;
        } else {
            state.lang = 'en';
        }
    } catch (_) {
        state.lang = 'en';
    }
    updateHudLanguageUI();

    // Load initial showInvasion
    try {
        const savedHideInv = localStorage.getItem('dashboard.hideInvasionBosses');
        if (savedHideInv !== null) {
            applyShowInvasion(savedHideInv !== 'true', false);
        } else {
            applyShowInvasion(true, false);
        }
    } catch (_) {
        applyShowInvasion(true, false);
    }

    // Load initial font settings
    try {
        const savedSize = Number(localStorage.getItem('dashboard.fontSize'));
        const savedFont = localStorage.getItem('dashboard.appFont');
        applyFontSettings(
            Number.isFinite(savedSize) ? savedSize : 11,
            savedFont || 'Google Sans Flex',
            false
        );
    } catch (_) {
        applyFontSettings(11, 'Google Sans Flex', false);
    }

    // Load initial language
    try {
        const savedLang = localStorage.getItem('tracker_lang');
        if (savedLang === 'en' || savedLang === 'th') {
            setHudLanguage(savedLang);
        } else {
            setHudLanguage('en');
        }
    } catch (_) {
        setHudLanguage('en');
    }

    // Opacity slider listener
    if (dom.opacitySlider) {
        dom.opacitySlider.addEventListener('input', (e) => {
            applyOpacity(e.target.value, true);
        });
    }
    if (dom.textOpacitySlider) {
        dom.textOpacitySlider.addEventListener('input', (e) => {
            applyTextOpacity(e.target.value, true);
        });
    }

    // Hotkey selector listeners
    if (dom.hotkeySelect) {
        dom.hotkeySelect.addEventListener('change', (e) => {
            const val = e.target.value;
            if (val === 'custom') {
                if (dom.customHotkeyRow) dom.customHotkeyRow.style.display = 'flex';
                if (dom.customHotkeyInput) dom.customHotkeyInput.focus();
            } else {
                if (dom.customHotkeyRow) dom.customHotkeyRow.style.display = 'none';
                applyHotkey(val, true);
            }
        });
    }

    if (dom.customHotkeyInput) {
        dom.customHotkeyInput.addEventListener('keydown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const parts = [];
            if (e.ctrlKey) parts.push('CommandOrControl');
            if (e.altKey) parts.push('Alt');
            if (e.shiftKey) parts.push('Shift');

            let keyName = e.key;
            if (['Control', 'Alt', 'Shift', 'Meta'].includes(keyName)) return;
            if (keyName.startsWith('Key')) keyName = keyName.slice(3);
            if (keyName.length === 1) keyName = keyName.toUpperCase();
            parts.push(keyName);

            dom.customHotkeyInput.value = parts.join('+');
        });
    }

    if (dom.btnSaveCustomHotkey) {
        dom.btnSaveCustomHotkey.addEventListener('click', (e) => {
            e.stopPropagation();
            const customKey = dom.customHotkeyInput?.value?.trim();
            if (customKey) {
                applyHotkey(customKey, true);
            }
        });
    }

    // Panel width stepper listeners
    if (dom.btnPanelWidthMinus) {
        dom.btnPanelWidthMinus.addEventListener('click', (e) => {
            e.stopPropagation();
            let cur = state.panelWidth === 0 ? 100 : state.panelWidth;
            let next = Math.max(28, cur - 2);
            applyPanelWidth(next, true);
        });
    }

    if (dom.btnPanelWidthPlus) {
        dom.btnPanelWidthPlus.addEventListener('click', (e) => {
            e.stopPropagation();
            let cur = state.panelWidth;
            let next = (cur === 100 || cur === 0) ? 0 : cur + 2;
            applyPanelWidth(next, true);
        });
    }

    if (dom.panelWidthDisplay) {
        dom.panelWidthDisplay.addEventListener('click', (e) => {
            e.stopPropagation();
            applyPanelWidth(state.panelWidth === 0 ? 36 : 0, true);
        });
    }

    // Load initial panel width
    try {
        const savedRem = Number(localStorage.getItem('dashboard.webMaxWidthRem'));
        if (Number.isFinite(savedRem)) {
            applyPanelWidth(savedRem, false);
        } else {
            applyPanelWidth(36, false);
        }
    } catch (_) {
        applyPanelWidth(36, false);
    }

    // Load initial opacity
    try {
        const savedOp = Number(localStorage.getItem('dashboard.wrapperOpacity'));
        if (Number.isFinite(savedOp) && savedOp > 0) {
            applyOpacity(Math.round(savedOp * 100), false);
        } else {
            applyOpacity(65, false);
        }
    } catch (_) {
        applyOpacity(65, false);
    }

    let savedTextOpacity = 100;
    try {
        savedTextOpacity = Number(localStorage.getItem('hud.textOpacity')) || 100;
    } catch (_) {}
    applyTextOpacity(savedTextOpacity, false);
}

function applyPanelWidth(val, syncIPC = true) {
    let num = Number(val);
    if (!Number.isFinite(num)) num = 36;
    state.panelWidth = num;

    if (dom.panelWidthDisplay) {
        dom.panelWidthDisplay.textContent = num === 0 ? '100%' : `${num}rem`;
    }

    try {
        localStorage.setItem('dashboard.webMaxWidthRem', String(num));
    } catch (_) {}

    if (syncIPC && window.electronAPI && typeof window.electronAPI.setPanelWidth === 'function') {
        window.electronAPI.setPanelWidth(num);
    }
}

function applyOpacity(val, save = true) {
    state.opacity = Math.max(20, Math.min(100, Number(val) || 65));
    const normalAlpha = (state.opacity / 100).toFixed(2);
    const clickThroughAlpha = Math.max(0.15, (state.opacity / 100) * 0.75).toFixed(2);

    dom.hudPanel.style.setProperty('--hud-opacity', normalAlpha);
    dom.hudPanel.style.setProperty('--hud-clickthrough-opacity', clickThroughAlpha);

    if (dom.opacitySlider) dom.opacitySlider.value = state.opacity;
    if (dom.opacityDisplay) dom.opacityDisplay.textContent = `${state.opacity}%`;

    if (save) {
        try {
            localStorage.setItem('dashboard.wrapperOpacity', String(normalAlpha));
        } catch (_) {}
        if (window.electronAPI && typeof window.electronAPI.saveHudSettings === 'function') {
            window.electronAPI.saveHudSettings({ opacity: state.opacity / 100 });
        }
    }
}

// Text opacity is a per-device HUD preference (localStorage only, never Firebase).
function applyTextOpacity(val, save = true) {
    state.textOpacity = Math.max(25, Math.min(100, Math.round(Number(val) || 100)));
    dom.hudPanel.style.setProperty('--hud-text-opacity', (state.textOpacity / 100).toFixed(2));
    if (dom.textOpacitySlider) dom.textOpacitySlider.value = state.textOpacity;
    if (dom.textOpacityDisplay) dom.textOpacityDisplay.textContent = `${state.textOpacity}%`;
    if (save) {
        try {
            localStorage.setItem('hud.textOpacity', String(state.textOpacity));
        } catch (_) {}
    }
}

function applyHotkey(accelerator, save = true) {
    if (!accelerator) return;
    state.clickThroughHotkey = accelerator;
    const displayLabel = formatHotkeyForDisplay(accelerator);
    if (dom.clickThroughLabel && !state.isClickThrough) {
        dom.clickThroughLabel.textContent = displayLabel;
    }
    updateClickThroughHint();

    if (dom.hotkeySelect) {
        const found = Array.from(dom.hotkeySelect.options).some(o => o.value === accelerator);
        if (found) {
            dom.hotkeySelect.value = accelerator;
            if (dom.customHotkeyRow) dom.customHotkeyRow.style.display = 'none';
        } else {
            dom.hotkeySelect.value = 'custom';
            if (dom.customHotkeyRow) dom.customHotkeyRow.style.display = 'flex';
            if (dom.customHotkeyInput) dom.customHotkeyInput.value = accelerator;
        }
    }

    if (save && window.electronAPI && typeof window.electronAPI.setHudHotkey === 'function') {
        window.electronAPI.setHudHotkey({ type: 'clickThrough', hotkey: accelerator }).then((res) => {
            if (res && res.ok) {
                showHudToast(t('toast_hotkey_success', { key: displayLabel }), '#38bdf8');
            } else {
                showHudToast(t('toast_hotkey_fail', { key: displayLabel, error: res?.error || 'Already in use' }), '#f59e0b');
            }
        });
    }
}

function renderFontPills() {
    if (!dom.fontPillsContainer) return;
    let html = '';
    for (const f of AVAILABLE_FONTS) {
        html += `<button type="button" class="btn-font-pill interactive-element" 
                         data-font="${f.value}" 
                         title="${f.value}" 
                         style="font-family: '${f.value}', serif;">
                     ${f.label}
                 </button>`;
    }
    dom.fontPillsContainer.innerHTML = html;

    dom.fontPillsContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-font-pill');
        if (!btn) return;
        e.stopPropagation();
        const selectedFont = btn.getAttribute('data-font');
        if (selectedFont) {
            applyFontSettings(state.fontSize, selectedFont, true);
        }
    });
}

function applyFontSettings(fontSize, font, syncIPC = true) {
    state.fontSize = Math.max(7, Math.min(18, Math.round(fontSize)));
    if (font && AVAILABLE_FONTS.some(x => x.value === font)) {
        state.font = font;
    }

    try {
        localStorage.setItem('dashboard.fontSize', String(state.fontSize));
        localStorage.setItem('dashboard.appFont', state.font);
    } catch (_) {}

    dom.hudPanel.style.setProperty('--hud-font', `'${state.font}', ui-sans-serif, system-ui, sans-serif`);
    dom.hudPanel.style.setProperty('--hud-font-size', `${state.fontSize}px`);

    if (dom.stepperValue) dom.stepperValue.textContent = `${state.fontSize}px`;
    if (dom.fontSizeDisplay) dom.fontSizeDisplay.textContent = `${state.fontSize}px`;

    // Highlight active font pill
    document.querySelectorAll('.btn-font-pill').forEach(btn => {
        if (btn.getAttribute('data-font') === state.font) {
            btn.classList.add('active');
        } else {
            btn.classList.remove('active');
        }
    });

    if (syncIPC && window.electronAPI && typeof window.electronAPI.syncFontSettings === 'function') {
        // The dashboard accepts 10-18px only, so a smaller HUD size is kept in the HUD.
        window.electronAPI.syncFontSettings({ fontSize: state.fontSize >= 10 ? state.fontSize : undefined, font: state.font });
    }
    updateAnnouncementMarquee();
}

const MARQUEE_GAP_PX = 48;
const MARQUEE_SPEED_PX_PER_SEC = 40;

// Shows the announcement as one segment, or as a seamless "train" loop when it is
// wider than the banner: two copies scroll left continuously, and when the first copy
// has fully passed, the loop restarts at a position that looks identical.
function setAnnouncementText(annText) {
    const text = dom.hudAnnouncementText;
    text.dataset.annText = annText;
    text.dataset.marqueeKey = '';
    text.classList.remove('marquee-active');
    text.textContent = '';
    const seg = document.createElement('span');
    seg.className = 'ann-seg';
    seg.textContent = annText;
    text.appendChild(seg);
}

function updateAnnouncementMarquee() {
    if (!dom.hudAnnouncement || !dom.hudAnnouncementText) return;
    const text = dom.hudAnnouncementText;
    if (dom.hudAnnouncement.style.display === 'none') {
        text.classList.remove('marquee-active');
        text.dataset.marqueeKey = '';
        return;
    }
    const firstSeg = text.querySelector('.ann-seg');
    if (!firstSeg) return;

    // Measuring does not toggle the animation, so repeated polls never restart it.
    const track = dom.hudAnnouncementTrack || dom.hudAnnouncement;
    const trackWidth = track.clientWidth;
    const segWidth = Math.ceil(firstSeg.getBoundingClientRect().width);

    let key = 'static';
    let distance = 0;
    let duration = 0;
    if (segWidth > trackWidth + 4 && trackWidth > 0) {
        distance = segWidth + MARQUEE_GAP_PX;
        duration = Math.max(4, Math.round((distance / MARQUEE_SPEED_PX_PER_SEC) * 10) / 10);
        key = `${distance}:${duration}`;
    }
    if (text.dataset.marqueeKey === key) return;
    text.dataset.marqueeKey = key;

    text.classList.remove('marquee-active');
    text.querySelectorAll('.ann-seg-copy').forEach(el => el.remove());
    text.style.removeProperty('--marquee-distance');
    text.style.removeProperty('--marquee-duration');
    if (key !== 'static') {
        const copy = firstSeg.cloneNode(true);
        copy.classList.add('ann-seg-copy');
        copy.setAttribute('aria-hidden', 'true');
        text.appendChild(copy);
        text.style.setProperty('--marquee-distance', `${distance}px`);
        text.style.setProperty('--marquee-duration', `${duration}s`);
        void text.offsetWidth;
        text.classList.add('marquee-active');
    }
}

// -------------------------------------------------------------
// Real-Time Polling & Zero-Interruption Auto-Update
// -------------------------------------------------------------
function renderConnectionStatus() {
    if (!dom.hudConnection || !dom.hudConnectionText || !window.HudConnection) return;
    const connection = window.HudConnection.getStatus(
        state.lastFreshSnapshotAt,
        state.serverSnapshotStale,
        Date.now()
    );
    let text;
    let title = '';
    if (connection === 'stale') {
        if (state.lastFreshSnapshotAt > 0) {
            const lastFresh = new Date(state.lastFreshSnapshotAt);
            const locale = state.lang === 'th' ? 'th-TH' : 'en-US';
            const time = lastFresh.toLocaleTimeString(locale, { hour12: false });
            text = t('connection_stale', { time });
            title = lastFresh.toLocaleString(locale);
        } else {
            text = t('connection_stale_no_time');
        }
    } else {
        text = t(connection === 'live' ? 'connection_live' : 'connection_connecting');
    }
    // Runs every second: write only real changes so screen readers are not triggered again.
    if (dom.hudConnection.dataset.state !== connection) dom.hudConnection.dataset.state = connection;
    if (dom.hudConnectionText.textContent !== text) dom.hudConnectionText.textContent = text;
    if (dom.hudConnection.title !== title) dom.hudConnection.title = title;
    if (dom.hudStatusDot) {
        if (dom.hudStatusDot.dataset.state !== connection) dom.hudStatusDot.dataset.state = connection;
        const label = title ? `${text} (${title})` : text;
        if (dom.hudStatusDot.getAttribute('aria-label') !== label) {
            dom.hudStatusDot.setAttribute('aria-label', label);
            dom.hudStatusDot.title = label;
        }
    }
}

function applyTrackerSnapshot(data) {
    if (!data) return;

    state.serverSnapshotStale = Boolean(data.stale || data.notReady);
    if (!state.serverSnapshotStale) state.lastFreshSnapshotAt = Date.now();
    renderConnectionStatus();

    if (Number.isFinite(data.serverTime)) {
        state.serverOffset = Number(data.serverTime) - Date.now();
    }

    // Auto-update check: detect when a new version is deployed
    if (data.appVersion) {
        const currentVer = localStorage.getItem('bossTracker.overlayAppVersion');
        if (!currentVer) {
            localStorage.setItem('bossTracker.overlayAppVersion', data.appVersion);
            state.appVersion = data.appVersion;
        } else if (currentVer !== data.appVersion) {
            localStorage.setItem('bossTracker.overlayAppVersion', data.appVersion);
            state.appVersion = data.appVersion;
            showHudToast(t('toast_reloading', { version: data.appVersion }), '#38bdf8');
            setTimeout(() => {
                if (window.electronAPI && typeof window.electronAPI.reloadApp === 'function') {
                    window.electronAPI.reloadApp();
                } else {
                    window.location.reload();
                }
            }, 1500);
            return;
        }

        // Option B: In-Game HUD Toast for new desktop version
        const dismissedVer = localStorage.getItem('bossTracker.dismissedAppUpdate');
        if (dismissedVer !== data.appVersion && !state.hasShownUpdateToast) {
            state.hasShownUpdateToast = true;
            const updateMsg = t('toast_update_available', { version: data.appVersion });
            showHudToast(`
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;cursor:pointer;" onclick="if(window.electronAPI){window.electronAPI.showMainWindow();}try{localStorage.setItem('bossTracker.dismissedAppUpdate','${data.appVersion}');}catch(_){}">
                    <span style="font-weight:600;">${updateMsg}</span>
                    <span style="background:rgba(56,189,248,0.25);border:1px solid #38bdf8;padding:1px 6px;border-radius:4px;font-size:9.5px;font-weight:700;color:#38bdf8;white-space:nowrap;">⬇️</span>
                </div>
            `, '#38bdf8');
        }
    }

    // Force-reload check
    if (data.forceReloadAt) {
        const lastForce = localStorage.getItem('bossTracker.forceReloadAt');
        if (!lastForce) {
            localStorage.setItem('bossTracker.forceReloadAt', String(data.forceReloadAt));
        } else if (Number(lastForce) < Number(data.forceReloadAt)) {
            localStorage.setItem('bossTracker.forceReloadAt', String(data.forceReloadAt));
            showHudToast(t('toast_server_reload'), '#38bdf8');
            setTimeout(() => {
                if (window.electronAPI && typeof window.electronAPI.reloadApp === 'function') {
                    window.electronAPI.reloadApp();
                } else {
                    window.location.reload();
                }
            }, 1200);
            return;
        }
    }

    // Server Announcement Banner
    let annText = '';
    let isUrgent = false;
    if (data.announcement) {
        if (typeof data.announcement === 'string') {
            annText = data.announcement.trim();
        } else if (typeof data.announcement === 'object' && data.announcement !== null) {
            annText = (data.announcement.message || data.announcement.text || '').trim();
            isUrgent = Boolean(data.announcement.urgent);
        }
    }

    if (annText && annText !== '[object Object]') {
        state.announcement = annText;
        if (dom.hudAnnouncement && dom.hudAnnouncementText) {
            dom.hudAnnouncement.classList.toggle('urgent', isUrgent);
            // Polls repeat the same announcement every few seconds; only touch the
            // text and marquee when it actually changes so scrolling is not restarted.
            const wasHidden = dom.hudAnnouncement.style.display === 'none';
            if (wasHidden || dom.hudAnnouncementText.dataset.annText !== annText) {
                setAnnouncementText(annText);
                dom.hudAnnouncement.style.display = 'flex';
                requestAnimationFrame(() => updateAnnouncementMarquee());
            }
        }
    } else {
        state.announcement = null;
        if (dom.hudAnnouncement) {
            dom.hudAnnouncement.style.display = 'none';
        }
        if (dom.hudAnnouncementText) {
            dom.hudAnnouncementText.classList.remove('marquee-active');
            dom.hudAnnouncementText.dataset.marqueeKey = '';
        }
    }

    // Follow authoritative main dashboard invasion visibility
    const hideInv = Boolean(data.hideInvasionBosses);
    state.settings = {
        hideInvasionBosses: hideInv,
        invasionLabel: data.invasionLabel || 'INV',
        invasionColor: data.invasionColor || '#facc15'
    };
    if (dom.chkShowInvasion) dom.chkShowInvasion.checked = !hideInv;
    if (dom.invasionStatusText) dom.invasionStatusText.textContent = !hideInv ? t('loc_show') : t('loc_hide');

    if (Array.isArray(data.bosses)) {
        for (const b of data.bosses) {
            if (b.color && b.color !== '#ffffff') {
                cacheBossColor(b.id, b.color);
            } else {
                const cached = getCachedBossColor(b.id);
                if (cached) b.color = cached;
            }
        }
    }

    state.bosses = data.bosses || [];
    state.events = data.events || [];

    renderBossList();
    checkAlerts();
}

// One request when the HUD page loads. After that the main process pushes every update,
// so the HUD must never poll on a timer (that tripled the app's traffic).
async function fetchPollData() {
    try {
        if (window.electronAPI && typeof window.electronAPI.getTrackerData === 'function') {
            await window.electronAPI.getTrackerData();
            return;
        }

        // Fallback for standalone preview (running in browser directly without Electron)
        const res = await fetch(POLL_URL, { cache: 'no-store' });
        if (res.ok) {
            const data = await res.json();
            applyTrackerSnapshot(data);
        }
    } catch (_) {}
}

function getEffectiveColor(item, isInv) {
    // Same rule as the dashboard (getEffectiveBossColor): the shared Invasion colour wins for
    // every Invasion boss, so the HUD and the dashboard never show one boss in two colours.
    if (isInv) {
        const shared = state.settings && state.settings.invasionColor ? String(state.settings.invasionColor).trim() : '';
        if (shared) return shared;
        const own = item.color ? String(item.color).trim() : '';
        return own || '#facc15';
    }
    if (item.color) {
        const clean = String(item.color).trim();
        if (clean && clean !== '#ffffff') {
            cacheBossColor(item.id, clean);
            return clean;
        }
    }
    const cached = getCachedBossColor(item.id);
    if (cached) return cached;
    return '#ffffff';
}

// Rift at NOW: each game phase counts on its own, in the language picked (same labels as the
// dashboard, scripts/patch-dashboard-rift-phase.js). Thai uses the game's words. Null when the
// item is not a rift with phase times, or every phase has passed (plain NOW until the next poll).
function riftPhaseLabel(item, now, lang) {
    if (!item || item.kind !== 'rift' || !item.rift_start_at || !item.rift_end_at || !item.rift_close_at) return null;
    const start = Date.parse(item.rift_start_at);
    const end = Date.parse(item.rift_end_at);
    const close = Date.parse(item.rift_close_at);
    if (![start, end, close].every(Number.isFinite)) return null;
    const th = lang === 'th';
    const p = n => String(n).padStart(2, '0');
    const ms = q => `${p(Math.floor(q / 60000))}:${p(Math.floor(q % 60000 / 1000))}`;
    const hms = q => `${p(Math.floor(q / 3600000))}:${p(Math.floor(q % 3600000 / 60000))}:${p(Math.floor(q % 60000 / 1000))}`;
    if (start > now) return th ? `ล็อบบี้ ${ms(start - now)}` : `LOBBY · ${ms(start - now)}`;
    if (end > now) return th ? `เวลาที่เหลือ ${hms(end - now)}` : `NOW · ${hms(end - now)}`;
    if (close > now) return th ? `เวลารอสิ้นสุด ${ms(close - now)}` : `CLOSING · ${ms(close - now)}`;
    return null;
}

function formatCountdown(ms) {
    if (ms <= 0) return 'NOW';
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const parts = [];
    if (h > 0) parts.push(`${h}h`);
    parts.push(`${String(m).padStart(2, '0')}m`);
    parts.push(`${String(s).padStart(2, '0')}s`);
    return parts.join(' ');
}

function formatSpawnClockTime(targetTs) {
    if (!Number.isFinite(targetTs)) return '';
    const tzOffsetHours = Number(state.timeZoneOffset) === 8 ? 8 : 7;
    const d = new Date(targetTs + tzOffsetHours * 3600000);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
}

// Admin double-click alert (pre_spawned), same rule as the dashboard flash: active until it expires.
function hudAlertActive(item, now) {
    if (!item || !item.pre_spawned) return false;
    const expiry = new Date(item.pre_spawn_expires_at || 0).getTime();
    return !Number.isFinite(expiry) || expiry <= 0 || expiry > now;
}

function renderBossList() {
    const totalCount = (state.bosses?.length || 0) + (state.events?.length || 0);
    if (totalCount === 0) {
        dom.bossListContainer.innerHTML = `
            <div class="hud-empty" style="padding: 24px 12px; text-align: center; color: #949ba4;">
                <div style="font-size: 20px; margin-bottom: 8px;">⏳</div>
                <div style="font-size: 11px; margin-bottom: 12px; line-height: 1.4;">${t('status_connecting_hint')}</div>
                <button type="button" class="btn-time-save interactive-element" onclick="if(window.electronAPI) window.electronAPI.showMainWindow()" style="font-size: 10px; padding: 4px 10px;">${t('btn_open_main')}</button>
            </div>
        `;
        return;
    }

    const now = Date.now() + state.serverOffset;

    const nowBosses = [];
    // Bosses an Admin double-clicked: always at the top, even while Unset or in focus mode.
    const alertBosses = [];
    const upcomingBosses = [];
    const unsetBosses = [];

    // 1. Process Bosses
    for (const b of (state.bosses || [])) {
        if (b.is_invasion && state.settings.hideInvasionBosses) continue;

        const isInv = Boolean(b.is_invasion);
        const targetTs = b.next_spawn ? new Date(b.next_spawn).getTime() : null;
        const diff = targetTs === null ? Infinity : targetTs - now;
        const isNow = targetTs !== null && Boolean(b.pinned_alive || (diff <= 0 && diff > -300000));
        const entry = { item: b, targetTs, diff, isNow, isInv, isEvent: false };

        if (isNow) {
            nowBosses.push(entry);
        } else if (hudAlertActive(b, now)) {
            alertBosses.push(entry);
        } else if (targetTs !== null) {
            // Upcoming, or passed over 5 mins
            upcomingBosses.push(entry);
        } else {
            unsetBosses.push(entry);
        }
    }

    // 2. Process Events
    for (const e of (state.events || [])) {
        if (e.next_spawn) {
            const targetTs = new Date(e.next_spawn).getTime();
            const diff = targetTs - now;
            const autoDoneMs = (e.auto_done_minutes || 10) * 60000;
            const isNow = e.pinned_alive || (diff <= 0 && diff > -autoDoneMs);

            if (isNow) {
                nowBosses.push({ item: e, targetTs, diff, isNow: true, isInv: false, isEvent: true });
            } else if (diff > 0) {
                upcomingBosses.push({ item: e, targetTs, diff, isNow: false, isInv: false, isEvent: true });
            } else {
                upcomingBosses.push({ item: e, targetTs, diff, isNow: false, isInv: false, isEvent: true });
            }
        } else {
            unsetBosses.push({ item: e, targetTs: null, diff: Infinity, isNow: false, isInv: false, isEvent: true });
        }
    }

    // Sort upcoming by diff ascending (nearest spawn first)
    upcomingBosses.sort((a, b) => a.diff - b.diff);

    // Sort unset by name
    unsetBosses.sort((a, b) => a.item.name.localeCompare(b.item.name, state.lang === 'th' ? 'th' : 'en'));

    let html = '';

    function renderItemCard({ item, targetTs, isNow, diff, isInv, isEvent }) {
        const isEventItem = Boolean(isEvent || item.is_event);
        let fontColor = '#ffffff';
        if (isEventItem) {
            fontColor = item.color ? String(item.color).trim() : '#38bdf8';
        } else {
            fontColor = getEffectiveColor(item, isInv);
        }
        const glow = (fontColor && fontColor !== '#ffffff') ? `text-shadow: 0 0 8px ${fontColor}80;` : '';
        const tag = isInv ? `[${state.settings.invasionLabel || 'L3'}] ` : (isEventItem ? `<span class="badge-event" style="background:rgba(56,189,248,0.2);color:#38bdf8;font-size:9px;padding:1px 4px;border-radius:4px;margin-right:4px;font-weight:700;">EVENT</span>` : '');
        const loc = (state.showLocation && item.location) ? `<div class="boss-loc">(${item.location})</div>` : '';

        let timerClass = 'timer-normal';
        let timerText = 'Unset';
        // A rift at NOW counts each game phase on its own, like the dashboard (riftPhaseLabel).
        // Rift labels are English only (owner's rule 2026-12-06), whatever the HUD language.
        const riftPhase = isNow ? riftPhaseLabel(item, now, 'en') : null;
        const riftCloseTs = riftPhase ? Date.parse(item.rift_close_at) : NaN;
        const riftLeft = Number.isFinite(riftCloseTs) ? riftCloseTs - now : 0;
        if (isNow) {
            timerClass = 'timer-now';
            timerText = riftPhase || 'NOW';
        } else if (Number.isFinite(diff) && diff !== Infinity) {
            if (diff <= 120000) timerClass = 'timer-soon';
            timerText = formatCountdown(diff);
        } else {
            timerClass = 'timer-unset';
        }

        const spawnClockText = riftLeft > 0 ? formatSpawnClockTime(riftCloseTs) : (Number.isFinite(targetTs) ? formatSpawnClockTime(targetTs) : '');
        const spawnClockHtml = spawnClockText ? `<div class="boss-spawn-clock">${spawnClockText}</div>` : '';

        const isPreSpawned = hudAlertActive(item, now);
        const alertBadge = isPreSpawned ? `<span class="badge-alert">🔔 ALERT</span>` : '';
        const maintBadge = item.post_maintenance ? `<span class="badge-alert" style="background:#475569;color:#e2e8f0;">MAINT</span>` : '';
        const statusIcon = item.post_maintenance
            ? `<span class="hud-maint-icon" aria-hidden="true">🔧</span>`
            : (item.auto_advanced ? `<span class="hud-auto-icon" aria-hidden="true">⚠️</span>` : '');
        const cardClass = `boss-card ${isNow ? 'now' : ''} ${isPreSpawned ? 'pre-spawned' : ''} ${isEventItem ? 'event-card' : ''}`;

        return `
            <div class="boss-card-wrapper" data-wrapper-boss-id="${item.id}">
                <div class="${cardClass}" data-boss-id="${item.id}">
                    <div class="boss-info">
                        <div class="boss-name" 
                             data-boss-id="${item.id}" 
                             data-boss-name="${item.name}" 
                             style="color: ${fontColor}; ${glow}">
                            ${tag}${isEventItem || typeof BossTrackerNames === 'undefined' ? item.name : BossTrackerNames.display(item, state.lang)}${maintBadge}${alertBadge}
                        </div>
                        ${loc}
                    </div>
                    <div class="boss-actions">
                        ${statusIcon}
                        <div class="boss-timer-stack">
                            <div class="boss-timer ${timerClass}">${timerText}</div>
                            ${spawnClockHtml}
                        </div>
                    </div>
                </div>
            </div>
        `;
    }

    // Items overdue by more than 5 minutes also show as NOW; they must not use up the five places.
    const visibleUpcoming = state.focusMode
        ? [...upcomingBosses.filter(b => b.diff <= 0), ...upcomingBosses.filter(b => b.diff > 0).slice(0, 5)]
        : upcomingBosses;
    const visibleUnset = state.focusMode ? [] : unsetBosses;

    if (nowBosses.length > 0) {
        html += `<div class="hud-group-header" style="color: #f87171;">${t('group_spawned')} (${nowBosses.length})</div>`;
        for (const b of nowBosses) html += renderItemCard(b);
    }

    if (alertBosses.length > 0) {
        html += `<div class="hud-group-header" style="color: #f0b232;">${t('group_alert')} (${alertBosses.length})</div>`;
        for (const b of alertBosses) html += renderItemCard(b);
    }

    if (visibleUpcoming.length > 0) {
        for (const b of visibleUpcoming) html += renderItemCard(b);
    }

    if (visibleUnset.length > 0) {
        html += `<div class="hud-group-header" style="color: #64748b;">${t('group_unset')} (${visibleUnset.length})</div>`;
        for (const b of visibleUnset) html += renderItemCard(b);
    }

    if (nowBosses.length === 0 && alertBosses.length === 0 && visibleUpcoming.length === 0 && visibleUnset.length === 0) {
        html = `<div class="hud-empty">${t(state.focusMode ? 'focus_empty' : 'empty')}</div>`;
    }

    dom.bossListContainer.innerHTML = html;
}

function checkAlerts() {
    const now = Date.now() + state.serverOffset;

    const allItems = [
        ...(state.bosses || []).map(b => ({ item: b, kind: 'boss' })),
        ...(state.events || []).map(e => ({ item: e, kind: 'event' }))
    ];

    for (const { item: b, kind } of allItems) {
        if (!b.next_spawn || b.post_maintenance) continue;
        if (kind === 'boss' && b.is_invasion && state.settings.hideInvasionBosses) continue;

        const targetTs = new Date(b.next_spawn).getTime();
        const diff = targetTs - now;
        const preKey = `pre:${kind}:${b.id}:${b.next_spawn}`;
        const spawnKey = `spawn:${kind}:${b.id}:${b.next_spawn}`;

        const isInv = Boolean(b.is_invasion);
        const isEvent = kind === 'event';
        let fontColor = '#ffffff';
        if (isEvent) {
            fontColor = b.color ? String(b.color).trim() : '#38bdf8';
        } else {
            fontColor = getEffectiveColor(b, isInv);
        }
        const tag = isInv ? `[${state.settings.invasionLabel || 'L3'}] ` : (isEvent ? `[EVENT] ` : '');
        const loc = b.location ? ` (${b.location})` : '';

        // 1-minute alert: Handled by desktop corner toast overlay (toastOverlayWindow)
        if (diff > 0 && diff <= 60000 && !state.alerted.has(preKey)) {
            state.alerted.add(preKey);
        }

        // Spawned alert: Handled by desktop corner toast overlay (toastOverlayWindow)
        if (diff <= 0 && diff > -60000 && !state.alerted.has(spawnKey)) {
            state.alerted.add(spawnKey);
        }
    }
}

function showHudToast(htmlMessage, borderColor) {
    if (!dom.toastContainer) return;
    // Keep max 3 active toasts stacked cleanly in Discord HUD overlay without wiping each other out
    while (dom.toastContainer.children.length >= 3) {
        dom.toastContainer.firstElementChild.remove();
    }
    const toast = document.createElement('div');
    toast.className = 'toast-item';
    if (borderColor) toast.style.borderLeft = `3px solid ${borderColor}`;
    toast.innerHTML = htmlMessage;

    dom.toastContainer.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(4px)';
        toast.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
        setTimeout(() => toast.remove(), 250);
    }, 4500);
}

function playAlertSound(path) {
    // When running in Electron desktop app, mainWindow acts as the single audio master
    // to prevent echo, duplicate audio, or clashing between HUD and main window!
    if (window.electronAPI) return;
    try {
        const audio = new Audio(path);
        audio.volume = 0.85;
        audio.play().catch(() => {});
    } catch (_) {}
}

// Initialize font system
try { state.focusMode = localStorage.getItem('bossTracker.hudFocusMode') === 'true'; } catch (_) {}
updateFocusModeUI();
if (dom.btnHudFocus) {
    dom.btnHudFocus.addEventListener('click', () => {
        state.focusMode = !state.focusMode;
        try { localStorage.setItem('bossTracker.hudFocusMode', String(state.focusMode)); } catch (_) {}
        updateFocusModeUI();
        renderBossList();
    });
}
initFontSettings();

// Tick the local countdown on every server-clock second boundary, the same moment the
// dashboard changes its seconds (both use Date.now() + server offset), so the HUD and
// every other screen always show the same second. Local only: no extra requests.
function scheduleHudTick() {
    const serverNow = Date.now() + state.serverOffset;
    const wait = 1000 - (((serverNow % 1000) + 1000) % 1000) + 5;
    setTimeout(() => {
        renderBossList();
        renderConnectionStatus();
        scheduleHudTick();
    }, wait);
}
scheduleHudTick();

fetchPollData();

// Auto-Update integration for Mini HUD
function initHudAutoUpdate() {
    const btnUpdate = document.getElementById('btnHudUpdate');
    const updateText = document.getElementById('hudUpdateBadgeText');
    const versionDisplay = document.getElementById('hudAppVersionDisplay');
    const btnCheckUpdate = document.getElementById('btnCheckAppUpdate');

    if (window.electronAPI && typeof window.electronAPI.getCurrentAppVersion === 'function') {
        window.electronAPI.getCurrentAppVersion().then(v => {
            if (v && versionDisplay) versionDisplay.textContent = `v${v}`;
        }).catch(() => {});
    }

    if (btnCheckUpdate) {
        btnCheckUpdate.addEventListener('click', async () => {
            btnCheckUpdate.disabled = true;
            btnCheckUpdate.textContent = '⏳ Checking...';
            try {
                if (window.electronAPI && typeof window.electronAPI.checkForUpdates === 'function') {
                    const res = await window.electronAPI.checkForUpdates();
                    if (!res || !res.hasUpdate) {
                        showHudToast('✅ You are on the latest version', '#22c55e');
                    }
                }
            } catch (_) {}
            setTimeout(() => {
                btnCheckUpdate.disabled = false;
                btnCheckUpdate.textContent = '🔄 Check for updates';
            }, 3000);
        });
    }

    if (!btnUpdate) return;

    btnUpdate.addEventListener('click', async () => {
        btnUpdate.disabled = true;
        btnUpdate.style.opacity = '0.7';
        if (updateText) updateText.textContent = 'Loading...';
        showHudToast('⏳ Downloading update...', '#38bdf8');
        try {
            if (window.electronAPI && typeof window.electronAPI.startDesktopUpdate === 'function') {
                await window.electronAPI.startDesktopUpdate();
            }
        } catch (err) {
            btnUpdate.disabled = false;
            btnUpdate.style.opacity = '1';
            showHudToast('⚠️ Download failed', '#ef4444');
        }
    });

    if (window.electronAPI && typeof window.electronAPI.onUpdateAvailable === 'function') {
        window.electronAPI.onUpdateAvailable((info) => {
            btnUpdate.style.display = 'inline-flex';
            if (updateText) updateText.textContent = `v${info.version}`;
            showHudToast(`🚀 Update v${info.version} available! (click 🚀 to update)`, '#f59e0b');
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onUpdateProgress === 'function') {
        window.electronAPI.onUpdateProgress((p) => {
            btnUpdate.style.display = 'inline-flex';
            const pct = p.percent || 0;
            if (updateText) updateText.textContent = `${pct}%`;
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onUpdateComplete === 'function') {
        window.electronAPI.onUpdateComplete(() => {
            if (updateText) updateText.textContent = 'Installing...';
            showHudToast('✅ Download complete. Installing and restarting...', '#22c55e');
        });
    }

    if (window.electronAPI && typeof window.electronAPI.onUpdateError === 'function') {
        window.electronAPI.onUpdateError((err) => {
            btnUpdate.disabled = false;
            btnUpdate.style.opacity = '1';
            if (updateText) updateText.textContent = 'Retry';
            showHudToast(`⚠️ Update failed: ${err || 'Unknown error'}`, '#ef4444');
        });
    }
}

initHudAutoUpdate();

// Announcement banner marquee responsiveness on resize
window.addEventListener('resize', () => {
    updateAnnouncementMarquee();
});
if (typeof ResizeObserver !== 'undefined') {
    const annRo = new ResizeObserver(() => {
        updateAnnouncementMarquee();
    });
    if (dom.hudAnnouncementTrack) annRo.observe(dom.hudAnnouncementTrack);
    else if (dom.hudAnnouncement) annRo.observe(dom.hudAnnouncement);
}


