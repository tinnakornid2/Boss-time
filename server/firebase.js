const fs = require('fs');
const path = require('path');
const { initializeApp, getApps, cert } = require('firebase-admin/app');
const { getDatabase, ServerValue } = require('firebase-admin/database');

let dbRef = null;
let isInitialized = false;
let isConnected = false;
let serviceAccountPathUsed = null;
let lastErrorCode = null;
let lastErrorAt = null;
let lastSuccessfulOperationAt = null;
let onTrackerData = null;
let listening = false;
let lastListenAt = 0;
const LISTEN_RETRY_MS = 60 * 1000;

// Without a connection the SDK keeps a write queued and its promise never settles, so the request
// would hang until Vercel kills it. After this long the write counts as not confirmed: it can still
// arrive, so it is not the same as a refused one (see writeFailed).
const WRITE_TIMEOUT_MS = 8000;
function confirmed(promise, what = 'write') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`Firebase ${what} timeout`), { noAnswer: true })), WRITE_TIMEOUT_MS);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The result of a write that failed: false = Firebase refused it, null = no answer in time.
function writeFailed(operation, error) {
    recordFirebaseError(operation, error);
    return error.noAnswer ? null : false;
}

// The tracker listener. Firebase cancels it on a quota or permission error; ensureListening()
// starts it again, at most once a minute and only then, so a healthy instance adds no traffic.
function listen() {
    if (listening || !dbRef || typeof onTrackerData !== 'function') return;
    listening = true;
    lastListenAt = Date.now();
    dbRef.on('value', (snapshot) => {
        const val = snapshot.val();
        if (val) {
            if (val.resetTimeConfigs) {
                val.resetTimeConfigs = decodeFirebaseKeys(val.resetTimeConfigs);
            }
            recordFirebaseSuccess();
            onTrackerData(val);
        }
    }, (err) => {
        listening = false;
        recordFirebaseError('listener', err);
    });
}

function ensureListening() {
    if (!listening && Date.now() - lastListenAt >= LISTEN_RETRY_MS) listen();
}

function classifyFirebaseError(error) {
    const detail = `${error?.code || ''} ${error?.message || error || ''}`.toLowerCase();
    if (/quota|resource[_ -]?exhausted|limit[_ -]?exceeded|too many requests|429/.test(detail)) return 'quota_exceeded';
    if (/permission[_ -]?denied|unauthorized|forbidden|401|403/.test(detail)) return 'permission_denied';
    if (/credential|private key|service account|invalid_grant|app\/invalid-credential/.test(detail)) return 'configuration_error';
    if (/timeout|timed out|deadline|network|socket|econn|unavailable|dns/.test(detail)) return 'unavailable';
    return 'firebase_error';
}

function recordFirebaseError(operation, error) {
    isConnected = false;
    lastErrorCode = classifyFirebaseError(error);
    lastErrorAt = Date.now();
    console.error(`[Firebase RTDB] ${operation} error:`, error?.message || String(error));
}

function recordFirebaseSuccess() {
    lastSuccessfulOperationAt = Date.now();
    if (lastErrorCode === 'quota_exceeded' && Date.now() - lastErrorAt < 60000) return;
    lastErrorCode = null;
    lastErrorAt = null;
}

function getHealthStatus() {
    const recentlySucceeded = lastSuccessfulOperationAt && Date.now() - lastSuccessfulOperationAt < 60000;
    return {
        connected: isReady() && (isConnected || Boolean(recentlySucceeded)),
        transportConnected: isActuallyConnected(),
        initialized: isReady(),
        lastErrorCode,
        lastErrorAt,
        lastSuccessfulOperationAt
    };
}

// Helper: Escape invalid Firebase characters in keys (., #, $, /, [, ])
function encodeFirebaseKeys(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const result = {};
    for (const [k, v] of Object.entries(obj)) {
        const safeKey = k
            .replace(/%/g, '%25')
            .replace(/\./g, '%2E')
            .replace(/#/g, '%23')
            .replace(/\$/g, '%24')
            .replace(/\//g, '%2F')
            .replace(/\[/g, '%5B')
            .replace(/\]/g, '%5D');
        result[safeKey] = v;
    }
    return result;
}

function decodeFirebaseKeys(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
    const result = {};
    for (const [k, v] of Object.entries(obj)) {
        let cleanKey = k;
        try {
            cleanKey = decodeURIComponent(k);
        } catch (e) {}
        result[cleanKey] = v;
    }
    return result;
}

// Load config
function getConfig() {
    try {
        return require('./firebase-config.json');
    } catch (e) {}
    const configPath = path.join(__dirname, 'firebase-config.json');
    if (fs.existsSync(configPath)) {
        try {
            return JSON.parse(fs.readFileSync(configPath, 'utf8'));
        } catch (e) {
            console.error('[Firebase] Failed to parse firebase-config.json:', e.message);
        }
    }
    return {
        projectId: 'boss-timel2m',
        databaseURL: 'https://boss-timel2m-default-rtdb.asia-southeast1.firebasedatabase.app',
        rootPath: 'tracker'
    };
}

// Find serviceAccountKey.json in several likely locations
function findServiceAccountKey() {
    const config = getConfig();
    if (config.offlineMode || config.enabled === false) return null;

    const candidateDirs = [
        __dirname,
        path.join(__dirname, '..'),
        path.join(process.env.USERPROFILE || 'C:\\Users\\tinna', 'Downloads')
    ];

    // 1. Direct specified name in server/ or root
    const explicitFiles = [
        config.serviceAccountPath ? path.resolve(__dirname, config.serviceAccountPath) : null,
        path.join(__dirname, 'serviceAccountKey.json'),
        path.join(__dirname, '..', 'serviceAccountKey.json'),
        process.env.GOOGLE_APPLICATION_CREDENTIALS
    ].filter(Boolean);

    for (const f of explicitFiles) {
        if (fs.existsSync(f)) return f;
    }

    // 2. Scan directories for any *firebase-adminsdk*.json
    for (const dir of candidateDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
            const files = fs.readdirSync(dir);
            // First check for boss-timel2m specifically
            const matchSpecific = files.find(f => f.toLowerCase().includes('boss-timel2m') && f.endsWith('.json'));
            if (matchSpecific) return path.join(dir, matchSpecific);

            // Next check for any firebase-adminsdk json
            const matchAdminSdk = files.find(f => f.toLowerCase().includes('firebase-adminsdk') && f.endsWith('.json'));
            if (matchAdminSdk) return path.join(dir, matchAdminSdk);
        } catch (e) {}
    }

    return null;
}

// Initialize Firebase Admin SDK
function init(onRemoteDataChange) {
    if (isInitialized) return true;

    const config = getConfig();
    // BOSS_TRACKER_OFFLINE=1 (set by `npm test`) guarantees tests never reach a real database.
    if (config.offlineMode || config.enabled === false || process.env.BOSS_TRACKER_OFFLINE === '1') {
        console.log('----------------------------------------------------');
        console.log('💾 [Offline Mode] System is running in 100% Local Offline Mode.');
        console.log('📦 Data persistence: server/data/store.json');
        console.log('☁️  Cloud sync (Firebase) is disabled.');
        console.log('----------------------------------------------------');
        return false;
    }

    let serviceAccount = null;
    let keySource = null;

    // 1. Check environment variable (ideal for Vercel / Cloud deployments)
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        try {
            const raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
            if (raw.startsWith('{')) {
                serviceAccount = JSON.parse(raw);
            } else {
                // Try base64
                const decoded = Buffer.from(raw, 'base64').toString('utf8');
                serviceAccount = JSON.parse(decoded);
            }
            keySource = 'FIREBASE_SERVICE_ACCOUNT (env variable)';
        } catch (e) {
            recordFirebaseError('service account parsing', e);
        }
    }

    // 2. Check local file if not found in env
    if (!serviceAccount) {
        const keyPath = findServiceAccountKey();
        if (keyPath) {
            try {
                serviceAccount = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
                keySource = path.basename(keyPath);
            } catch (e) {
                recordFirebaseError('service account read', e);
            }
        }
    }

    // 3. Check cloud runtime credentials (for Vercel / Serverless deployments)
    if (!serviceAccount) {
        try {
            const cloudCred = require('./cloud-credentials');
            if (typeof cloudCred.getCredentials === 'function') {
                serviceAccount = cloudCred.getCredentials();
                if (serviceAccount) {
                    keySource = 'Cloud Runtime Credentials (Vercel Production)';
                }
            }
        } catch (e) {}
    }

    if (!serviceAccount) {
        lastErrorCode = 'configuration_error';
        lastErrorAt = Date.now();
        console.log('----------------------------------------------------');
        console.log('⚠️  [Firebase RTDB] serviceAccountKey not found yet.');
        console.log(`📌  Target Project: ${config.projectId}`);
        console.log(`📌  Database URL: ${config.databaseURL}`);
        console.log('📌  To connect:');
        console.log('    1. Open: https://console.firebase.google.com/u/0/project/' + config.projectId + '/settings/serviceaccounts/adminsdk');
        console.log('    2. Click "Generate new private key"');
        console.log('    3. Save file as "serviceAccountKey.json" in "server/" folder');
        console.log('    (Or in Vercel: set Environment Variable FIREBASE_SERVICE_ACCOUNT)');
        console.log('🔄  Operating in Local Storage fallback mode.');
        console.log('----------------------------------------------------');
        return false;
    }

    lastErrorCode = null;
    lastErrorAt = null;

    try {
        serviceAccountPathUsed = keySource;

        let dbUrl = process.env.FIREBASE_DATABASE_URL || config.databaseURL;
        if (!dbUrl || dbUrl.includes('example')) {
            dbUrl = `https://${serviceAccount.project_id || config.projectId}-default-rtdb.asia-southeast1.firebasedatabase.app`;
        }

        let app;
        if (getApps().length === 0) {
            app = initializeApp({
                credential: cert(serviceAccount),
                databaseURL: dbUrl
            });
        } else {
            app = getApps()[0];
        }

        const rootNode = config.rootPath || 'tracker';
        dbRef = getDatabase(app).ref(rootNode);
        isInitialized = true;
        lastSuccessfulOperationAt = Date.now();

        getDatabase(app).ref('.info/connected').on('value', (snapshot) => {
            isConnected = snapshot.val() === true;
            if (isConnected) recordFirebaseSuccess();
        }, (error) => {
            recordFirebaseError('connection status', error);
        });

        console.log('====================================================');
        console.log(`🔥 [Firebase RTDB] Connected successfully to "${serviceAccount.project_id || config.projectId}"!`);
        console.log(`🌐 Database URL: ${dbUrl}`);
        console.log(`🔑 Key used: ${keySource}`);
        console.log('====================================================');

        // Set up real-time listener
        onTrackerData = onRemoteDataChange;
        listen();

        return true;
    } catch (err) {
        recordFirebaseError('initialization', err);
        isInitialized = false;
        return false;
    }
}

// Check if ready
function isReady() {
    return isInitialized && dbRef !== null;
}

function isActuallyConnected() {
    return isReady() && isConnected;
}

// Get the root database reference
function getRef() {
    return dbRef;
}

function revisionUpdate(payload) {
    return {
        ...payload,
        'meta/dataRevision': ServerValue.increment(1),
        'meta/updatedAt': ServerValue.TIMESTAMP
    };
}

// Sync full store to Firebase (e.g. for initial seed or full backup)
async function syncFullStore(store) {
    if (!isReady()) return false;
    try {
        const payload = {
            ...store,
            resetTimeConfigs: encodeFirebaseKeys(store.resetTimeConfigs),
            meta: {
                ...(store.meta || {}),
                dataRevision: Math.max(1, Number(store.meta?.dataRevision) || 0),
                updatedAt: ServerValue.TIMESTAMP
            }
        };
        await dbRef.set(payload);
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        recordFirebaseError('syncFullStore', e);
        return false;
    }
}

// Seed the bundled store only when the Firebase root is confirmed empty (null). The
// transaction re-runs against the server value, so any existing data, even partial,
// aborts the write. This can never overwrite production data.
async function seedFullStoreIfEmpty(store) {
    if (!isReady()) return { seeded: false };
    try {
        const payload = {
            ...store,
            resetTimeConfigs: encodeFirebaseKeys(store.resetTimeConfigs),
            meta: { ...(store.meta || {}), dataRevision: 1, updatedAt: Date.now() }
        };
        const result = await dbRef.transaction((current) => (current === null ? payload : undefined));
        recordFirebaseSuccess();
        return { seeded: Boolean(result && result.committed) };
    } catch (e) {
        recordFirebaseError('seedFullStoreIfEmpty', e);
        return { seeded: false };
    }
}

// A change to the shape of the lists (add or delete a boss or an event, edit an event) runs on the
// current cloud data, not on this instance's cache: two Admins working at the same time can no
// longer overwrite each other or bring a deleted item back. edit(root) returns the changed
// top-level keys, or nothing to write nothing. Rare Admin actions only, never on a timer.
async function transactionTracker(edit) {
    if (!isReady()) return { ok: false, root: null };
    try {
        const result = await confirmed(dbRef.transaction(current => {
            if (current === null) return null; // not cached yet: the server runs it again
            const changes = edit(current);
            if (!changes) return;
            return {
                ...current,
                ...changes,
                meta: {
                    ...(changes.meta || current.meta || {}),
                    dataRevision: (Number(current.meta?.dataRevision) || 0) + 1,
                    updatedAt: Date.now()
                }
            };
        }));
        recordFirebaseSuccess();
        return { ok: true, root: result.committed ? result.snapshot.val() : null };
    } catch (e) {
        return { ok: writeFailed('transactionTracker', e), root: null };
    }
}

// The changed fields of one boss as separate paths. Writing the whole boss would also write this
// instance's copy of its other fields, over what another instance may have saved a moment ago.
function bossFieldPaths(index, changes) {
    return Object.fromEntries(Object.entries(changes).map(([field, value]) => [`bosses/${index}/${field}`, value === undefined ? null : value]));
}

// Update only the changed fields of the changed array positions in one RTDB request.
async function syncBossUpdates(changes, extra = {}) {
    if (!isReady()) return false;
    try {
        const payload = {};
        for (const [index, fields] of Object.entries(changes || {})) Object.assign(payload, bossFieldPaths(index, fields));
        if (Object.keys(payload).length === 0) return true;
        await confirmed(dbRef.update(revisionUpdate({ ...payload, ...extra })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncBossUpdates', e);
    }
}

// One atomic RTDB write: update the changed fields of one boss and publish a tiny event.
async function syncBossAndLiveEvent(bossIndex, changes, liveEvent, recentLiveEvents) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({
            ...bossFieldPaths(bossIndex, changes),
            liveEvent,
            recentLiveEvents
        })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncBossAndLiveEvent', e);
    }
}

async function syncLiveEvent(liveEvent, recentLiveEvents) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({ liveEvent, recentLiveEvents })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncLiveEvent', e);
    }
}

// Run a conditional bosses update atomically across all server instances.
// The transaction is aborted when transform returns no value.
async function transactionBosses(transform) {
    if (!isReady()) return { committed: false, value: null };
    try {
        const result = await confirmed(dbRef.transaction(currentRoot => {
            if (!currentRoot?.bosses) return;
            const bosses = transform(currentRoot.bosses);
            if (!bosses) return;
            return {
                ...currentRoot,
                bosses,
                meta: {
                    ...(currentRoot.meta || {}),
                    dataRevision: (Number(currentRoot.meta?.dataRevision) || 0) + 1,
                    updatedAt: Date.now()
                }
            };
        }));
        recordFirebaseSuccess();
        return {
            committed: result.committed,
            value: result.committed ? result.snapshot.val()?.bosses : null,
            revision: result.committed ? Number(result.snapshot.val()?.meta?.dataRevision) || 0 : 0
        };
    } catch (e) {
        return { committed: writeFailed('transactionBosses', e), value: null };
    }
}

// Sync reset configs
async function syncResetConfigs(configs) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({ resetTimeConfigs: encodeFirebaseKeys(configs) })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncResetConfigs', e);
    }
}

// Sync settings
async function syncSettings(settings) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({ settings })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncSettings', e);
    }
}

// Multipath payload that touches only the changed settings keys. Writing the whole settings
// object from a stale cache is how passwords reverted to the bundled seed after deploys.
function settingsUpdatePayload(updates) {
    const payload = {};
    for (const [key, value] of Object.entries(updates || {})) {
        if (!/^[A-Za-z0-9_-]+$/.test(key)) continue;
        payload[`settings/${key}`] = value === undefined ? null : value;
    }
    return payload;
}

// Sync only the changed settings keys. `extra` carries a live event in the same atomic write.
async function syncSettingsUpdates(updates, extra = {}) {
    if (!isReady()) return false;
    const payload = settingsUpdatePayload(updates);
    if (Object.keys(payload).length === 0) return true;
    try {
        await confirmed(dbRef.update(revisionUpdate({ ...payload, ...extra })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncSettingsUpdates', e);
    }
}

// Sync saved maintenance end time
async function syncSavedMaintenanceEndTime(time) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({ savedMaintenanceEndTime: time })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncSavedMaintenanceEndTime', e);
    }
}

// Sync kill history
async function syncKillHistory(killHistory) {
    if (!isReady()) return false;
    try {
        await confirmed(dbRef.update(revisionUpdate({ killHistory })));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncKillHistory', e);
    }
}

// Fetch initial data once from Firebase
// Write a node outside the tracker root (e.g. push subscriptions) and bump the
// tracker revision in the same multipath write, as every mutation must.
async function syncOutsideTracker(path, value) {
    if (!isReady()) return false;
    try {
        const trackerKey = dbRef.key;
        await confirmed(dbRef.root.update({
            [path]: value,
            [`${trackerKey}/meta/dataRevision`]: ServerValue.increment(1),
            [`${trackerKey}/meta/updatedAt`]: ServerValue.TIMESTAMP
        }));
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        return writeFailed('syncOutsideTracker', e);
    }
}

// Listen to a node outside the tracker root. Returns an unsubscribe function.
function watchOutsideTracker(path, onValue) {
    if (!isReady()) return null;
    const ref = dbRef.root.child(path);
    const handler = (snap) => {
        recordFirebaseSuccess();
        onValue(snap.val());
    };
    ref.on('value', handler, (e) => recordFirebaseError('watchOutsideTracker', e));
    return () => ref.off('value', handler);
}

// Vercel stops an idle instance, and its timers with it: a gap in this beat means that it slept.
let lastBeat = Date.now();
let slept = false;
function beat() {
    const now = Date.now();
    if (now - lastBeat > 5000) slept = true;
    lastBeat = now;
}
setInterval(beat, 1000).unref();

// True while this instance has not asked Firebase anything since it last slept.
function hasSlept() {
    beat();
    return slept;
}

// One round trip to Firebase, reading a path that holds nothing. Vercel freezes an idle instance
// and its cache misses every change made meanwhile. After the freeze the SDK first brings the
// listener up to date and only then answers this read, so a true result means a current cache.
async function roundTrip() {
    if (!isReady()) return true;
    ensureListening();
    try {
        await confirmed(dbRef.root.child('round_trip').once('value'), 'read');
        slept = false;
        recordFirebaseSuccess();
        return true;
    } catch (e) {
        recordFirebaseError('roundTrip', e);
        return false;
    }
}

async function fetchOnce() {
    if (!isReady()) return null;
    try {
        const snap = await confirmed(dbRef.once('value'), 'read');
        const val = snap.val();
        if (val && val.resetTimeConfigs) {
            val.resetTimeConfigs = decodeFirebaseKeys(val.resetTimeConfigs);
        }
        recordFirebaseSuccess();
        return val;
    } catch (e) {
        recordFirebaseError('fetchOnce', e);
        throw e;
    }
}

module.exports = {
    init,
    isReady,
    isActuallyConnected,
    getHealthStatus,
    getRef,
    getConfig,
    findServiceAccountKey,
    fetchOnce,
    seedFullStoreIfEmpty,
    syncOutsideTracker,
    watchOutsideTracker,
    syncFullStore,
    syncBossUpdates,
    syncBossAndLiveEvent,
    syncLiveEvent,
    transactionBosses,
    transactionTracker,
    ensureListening,
    roundTrip,
    hasSlept,
    syncResetConfigs,
    syncSettings,
    syncSettingsUpdates,
    settingsUpdatePayload,
    syncSavedMaintenanceEndTime,
    syncKillHistory,
    _test: { classifyFirebaseError }
};
