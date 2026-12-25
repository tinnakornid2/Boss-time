const fs = require('fs');
const path = require('path');
const dns = require('dns');
const { withoutSecrets, sessionChecks } = require('./private-settings');

try {
    dns.setDefaultResultOrder('ipv4first');
} catch (_) {}

let status = {
    configured: false,
    enabled: false,
    autoFailover: false,
    webAppUrl: '',
    state: 'idle', // idle, synced, syncing, error, disabled
    lastSyncAt: null,
    lastError: null,
    lastErrorCode: null,
    totalMutationsMirrored: 0,
    consecutiveFailures: 0
};

const configFile = process.env.BOSS_TRACKER_SHEETS_CONFIG_FILE || path.join(__dirname, 'google-sheets-config.json');

function loadLocalConfig() {
    if (fs.existsSync(configFile)) {
        try {
            return JSON.parse(fs.readFileSync(configFile, 'utf8'));
        } catch (_) {}
    }
    return null;
}

function saveLocalConfig(cfg) {
    try {
        fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2), 'utf8');
    } catch (_) {}
}

function getConfig(settings = {}) {
    const local = loadLocalConfig() || {};
    const fromSettings = settings.googleSheets || {};
    const envUrl = process.env.GOOGLE_SCRIPT_WEBAPP_URL || '';
    const envToken = process.env.GOOGLE_SCRIPT_SECRET_TOKEN || '';

    const webAppUrl = fromSettings.webAppUrl || local.webAppUrl || envUrl || '';
    // No built-in token: the repository is public. It must match SHEETS_SECRET_TOKEN in Apps Script.
    const secretToken = fromSettings.secretToken || local.secretToken || envToken || '';
    const enabled = fromSettings.enabled !== undefined ? Boolean(fromSettings.enabled) : (local.enabled !== undefined ? Boolean(local.enabled) : Boolean(webAppUrl));
    const autoFailover = fromSettings.autoFailover !== undefined ? Boolean(fromSettings.autoFailover)
        // The settings live in Firebase: an instance that starts while it is down knows the sheet
        // only from the two environment variables, and setting them means "use it then".
        : (local.autoFailover !== undefined ? Boolean(local.autoFailover) : Boolean(envUrl));

    status.configured = Boolean(webAppUrl);
    status.enabled = enabled;
    status.autoFailover = autoFailover;
    status.webAppUrl = webAppUrl ? `${webAppUrl.substring(0, 35)}...` : '';

    return { webAppUrl, secretToken, enabled, autoFailover };
}

async function requestGas(url, method = 'GET', body = null, timeoutMs = 25000) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const options = {
            method,
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            },
            redirect: 'follow',
            signal: controller.signal
        };
        if (body && method === 'POST') {
            options.body = JSON.stringify(body);
        }

        const response = await fetch(url, options);
        clearTimeout(timeout);

        if (!response.ok && response.status !== 302) {
            throw new Error(`Google Apps Script responded with HTTP ${response.status}`);
        }

        const data = await response.json();
        return data;
    } catch (err) {
        clearTimeout(timeout);
        throw err;
    }
}

async function testConnection(urlParam, tokenParam, settings = {}) {
    const url = urlParam || getConfig(settings).webAppUrl;
    const token = tokenParam || getConfig(settings).secretToken;

    if (!url) {
        return { success: false, message: 'กรุณากรอก Web App URL ก่อนทดสอบ' };
    }

    try {
        const pingUrl = `${url}${url.includes('?') ? '&' : '?'}action=ping&token=${encodeURIComponent(token)}`;
        const res = await requestGas(pingUrl, 'GET', null, 15000);
        // ping answers without a token, so success alone proves nothing: the token must be verified.
        if (res && res.success && res.tokenVerified !== true) {
            return {
                success: false,
                message: res.tokenConfigured === false
                    ? 'ยังไม่ได้ตั้ง SHEETS_SECRET_TOKEN ใน Apps Script (Project Settings → Script Properties)'
                    : 'รหัสลับ (Secret Token) ไม่ตรงกับ SHEETS_SECRET_TOKEN ใน Apps Script',
                details: { tokenVerified: false, tokenConfigured: res.tokenConfigured }
            };
        }
        if (res && res.success) {
            status.lastError = null;
            status.consecutiveFailures = 0;
            return {
                success: true,
                message: 'เชื่อมต่อ Google Apps Script สำเร็จ!',
                details: res
            };
        }
        return { success: false, message: res.message || 'การตอบกลับไม่ถูกต้อง', details: res };
    } catch (err) {
        return { success: false, message: `เชื่อมต่อล้มเหลว: ${err.message}` };
    }
}

// What the Settings tab may hold. Anyone the sheet is shared with can read it, so no password
// hash, token or webhook. The delays travel inside the settings because the script replaces the
// whole tab on every settings change.
function settingsForSheet(settings = {}, resetTimeConfigs) {
    return {
        ...withoutSecrets(settings),
        sessionChecks: sessionChecks(settings),
        ...(resetTimeConfigs ? { resetTimeConfigs } : {})
    };
}

function payloadForSheet(payload = {}) {
    const clean = { ...payload };
    if (clean.settings) clean.settings = settingsForSheet(clean.settings, clean.resetTimeConfigs);
    if (clean.store) clean.store = storeForSheet(clean.store);
    return clean;
}

function storeForSheet(store) {
    return {
        bosses: store.bosses || [],
        allEvents: store.allEvents || store.events || [],
        settings: settingsForSheet(store.settings),
        resetTimeConfigs: store.resetTimeConfigs || {}
    };
}

// The sheet turns "21:00" and "2026-12-16" into time and date cells, which come back as
// "Sat Dec 30 1899 21:00:00 GMT+0700 (...)". Read the clock or the day back out of that text.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function sheetTime(value) {
    const m = /(?:^|\s|T)(\d{1,2}):(\d{2})/.exec(String(value ?? ''));
    return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}
function sheetDate(value) {
    const text = String(value ?? '');
    const m = /^\w{3} (\w{3}) (\d{2}) (\d{4})/.exec(text);
    if (m && MONTHS.includes(m[1])) return `${m[3]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}-${m[2]}`;
    return text || null;
}
function sheetSetting(value) {
    if (typeof value !== 'string') return value;
    if (value === 'true' || value === 'TRUE') return true;
    if (value === 'false' || value === 'FALSE') return false;
    if (value === 'null' || /^[[{]/.test(value)) {
        try { return JSON.parse(value); } catch (_) {}
    }
    return value;
}

// A get_store reply as the dashboard needs it.
function storeFromSheet(store) {
    const settings = {};
    for (const [key, value] of Object.entries(store.settings || {})) settings[key] = sheetSetting(value);
    const checks = settings.sessionChecks;
    return {
        ...store,
        settings: { ...withoutSecrets(settings), ...(checks && typeof checks === 'object' ? { sessionChecks: checks } : {}) },
        // A double-click alert lasts five minutes; the sheet does not say when it ends.
        bosses: (store.bosses || []).map(boss => ({ ...boss, pre_spawned: false })),
        allEvents: (store.allEvents || store.events || []).map(event => ({
            ...event,
            event_time: sheetTime(event.event_time),
            done_on: sheetDate(event.done_on)
        }))
    };
}

let syncQueue = [];
let isProcessingQueue = false;

async function processQueue() {
    if (isProcessingQueue || syncQueue.length === 0) return;
    isProcessingQueue = true;

    while (syncQueue.length > 0) {
        const item = syncQueue.shift();
        const cfg = getConfig(item.settings);
        if (!cfg.enabled || !cfg.webAppUrl) continue;

        try {
            status.state = 'syncing';
            const payload = {
                action: item.action,
                token: cfg.secretToken,
                dataRevision: item.dataRevision,
                ...item.payload
            };
            const res = await requestGas(cfg.webAppUrl, 'POST', payload, 20000);
            if (res && res.success) {
                status.state = 'synced';
                status.lastSyncAt = Date.now();
                status.lastError = null;
                status.consecutiveFailures = 0;
                status.totalMutationsMirrored++;
            } else {
                throw new Error(res.message || 'Mutation mirror rejected');
            }
        } catch (err) {
            status.consecutiveFailures++;
            status.lastError = err.message;
            status.state = status.consecutiveFailures >= 3 ? 'error' : 'synced';
            console.error('[Google Apps Script Mirror Error]:', err.message);
        }
    }

    isProcessingQueue = false;
}

function mirrorMutation(action, payload = {}, dataRevision = 0, settings = {}) {
    if (process.env.NODE_ENV === 'test') return;
    const cfg = getConfig(settings);
    if (!cfg.enabled || !cfg.webAppUrl) return;

    // Zero Countdown Traffic Contract: ignore any non-mutation timers
    if (action === 'tick' || action === 'countdown') return;

    syncQueue.push({ action, payload: payloadForSheet(payload), dataRevision, settings });
    if (syncQueue.length > 50) {
        syncQueue = syncQueue.slice(-50);
    }
    setImmediate(processQueue);
}

async function syncFullStore(store, settings = {}) {
    const cfg = getConfig(settings);
    if (!cfg.webAppUrl) {
        return { success: false, message: 'ยังไม่ได้ระบุ Web App URL' };
    }

    try {
        status.state = 'syncing';
        const payload = {
            action: 'sync_full',
            token: cfg.secretToken,
            dataRevision: Number(store.meta?.dataRevision) || 1,
            store: storeForSheet(store)
        };

        const res = await requestGas(cfg.webAppUrl, 'POST', payload, 30000);
        if (res && res.success) {
            status.state = 'synced';
            status.lastSyncAt = Date.now();
            status.lastError = null;
            status.consecutiveFailures = 0;
            status.totalMutationsMirrored++;
            return {
                success: true,
                message: `ซิงค์ข้อมูลบอส ${store.bosses?.length || 0} ตัว และอีเวนต์ลง Google Sheets เรียบร้อยแล้ว!`,
                details: res
            };
        }
        throw new Error(res.message || 'Sync failed');
    } catch (err) {
        status.state = 'error';
        status.lastError = err.message;
        status.consecutiveFailures++;
        return { success: false, message: `ซิงค์ล้มเหลว: ${err.message}` };
    }
}

async function fetchStore(settings = {}) {
    const cfg = getConfig(settings);
    if (!cfg.webAppUrl) return null;

    try {
        const url = `${cfg.webAppUrl}${cfg.webAppUrl.includes('?') ? '&' : '?'}action=get_store&token=${encodeURIComponent(cfg.secretToken)}`;
        const res = await requestGas(url, 'GET', null, 25000);
        if (res && res.success && res.store) {
            return storeFromSheet(res.store);
        }
        return null;
    } catch (err) {
        console.error('[Google Apps Script Failover Fetch Error]:', err.message);
        return null;
    }
}

// Admin "Export to Google Sheets": Apps Script writes the formatted "Boss Report" tab
// and returns its link. One request per click; never on a timer.
async function writeReport(report, settings = {}) {
    const cfg = getConfig(settings);
    if (!cfg.enabled || !cfg.webAppUrl) return { success: false, reason: 'not_configured' };
    try {
        const res = await requestGas(cfg.webAppUrl, 'POST', { action: 'write_report', token: cfg.secretToken, report }, 30000);
        if (res && res.success && /^https:\/\/docs\.google\.com\//.test(String(res.url || ''))) {
            return { success: true, url: res.url };
        }
        // An Apps Script deployment older than write_report answers "Unknown action".
        if (res && /unknown action/i.test(String(res.message || ''))) return { success: false, reason: 'script_outdated' };
        return { success: false, reason: 'failed' };
    } catch (err) {
        console.error('[Google Apps Script Report Error]:', err.message);
        return { success: false, reason: 'failed' };
    }
}

// Admin log view: the midnight snapshots kept in the "Invasion Log" tab (last 30 days).
async function readLog(settings = {}) {
    const cfg = getConfig(settings);
    if (!cfg.enabled || !cfg.webAppUrl) return { success: false, reason: 'not_configured' };
    try {
        const url = `${cfg.webAppUrl}${cfg.webAppUrl.includes('?') ? '&' : '?'}action=get_log&token=${encodeURIComponent(cfg.secretToken)}`;
        const res = await requestGas(url, 'GET', null, 25000);
        if (res && res.success && Array.isArray(res.days)) {
            const sheetUrl = /^https:\/\/docs\.google\.com\//.test(String(res.url || '')) ? res.url : null;
            return { success: true, url: sheetUrl, days: res.days };
        }
        if (res && /unknown action/i.test(String(res.message || ''))) return { success: false, reason: 'script_outdated' };
        return { success: false, reason: 'failed' };
    } catch (err) {
        console.error('[Google Apps Script Log Error]:', err.message);
        return { success: false, reason: 'failed' };
    }
}

function getStatus(settings = {}) {
    const cfg = getConfig(settings);
    return {
        configured: Boolean(cfg.webAppUrl),
        enabled: cfg.enabled,
        autoFailover: cfg.autoFailover,
        webAppUrl: cfg.webAppUrl ? `${cfg.webAppUrl.substring(0, 35)}...` : '',
        fullUrl: cfg.webAppUrl,
        secretToken: cfg.secretToken ? '••••••••' : '',
        tokenSet: Boolean(cfg.secretToken),
        state: !cfg.enabled ? 'disabled' : status.state,
        lastSyncAt: status.lastSyncAt,
        lastError: status.lastError,
        consecutiveFailures: status.consecutiveFailures,
        totalMutationsMirrored: status.totalMutationsMirrored
    };
}

module.exports = {
    getConfig,
    saveLocalConfig,
    testConnection,
    mirrorMutation,
    syncFullStore,
    fetchStore,
    writeReport,
    readLog,
    getStatus,
    _test: { payloadForSheet, storeFromSheet }
};
