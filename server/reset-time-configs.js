'use strict';

function bossConfigKey(bossId) {
    const id = Number(bossId);
    return Number.isInteger(id) && id >= 0 ? `boss_${id}` : null;
}

function normalizeResetConfigs(configs) {
    if (!Array.isArray(configs)) {
        return configs && typeof configs === 'object' ? configs : {};
    }

    const result = {};
    for (const config of configs) {
        const key = bossConfigKey(config && config.boss_id)
            || (config && config.boss_name ? String(config.boss_name) : null);
        if (!key) continue;
        result[key] = {
            hours: Number(config.delay_hours) || 0,
            minutes: Number(config.delay_minutes) || 0
        };
    }
    return result;
}

// Game servers (owner 2026-12-14): the Admin tab is the same on every server, so a boss's
// maintenance delay is shared by all its copies. Delays are kept under the anchor boss: the
// main-server boss a copy was made from (shared_id for normal bosses, copied_from for invasion
// and rift copies), or the boss itself.
function anchorId(boss) {
    if (!boss) return null;
    return Number(boss.shared_id || boss.copied_from || boss.id);
}

function getResetConfig(configs, boss) {
    if (!configs || !boss) return null;
    const anchorKey = bossConfigKey(anchorId(boss));
    if (anchorKey && configs[anchorKey]) return configs[anchorKey];
    const idKey = bossConfigKey(boss.id);
    // The old name key belongs to the main server: a same-named boss on another server
    // (owner 2026-12-14, game servers) must not pick up main's reset time.
    // A copy of a main boss (shared_id / copied_from) has the same name, so the old key fits it too.
    const ownBossElsewhere = boss.server_id && boss.server_id !== 'main' && !boss.shared_id && !boss.copied_from;
    const nameFallback = ownBossElsewhere ? null : configs[boss.name];
    return (idKey && configs[idKey]) || nameFallback || null;
}

// Configs sent by a server page are keyed by that page's boss IDs: store them under the anchor.
function toAnchorConfigs(configs, getBoss) {
    const out = {};
    for (const [key, value] of Object.entries(configs || {})) {
        const match = /^boss_(\d+)$/.exec(key);
        const boss = match ? getBoss(Number(match[1])) : null;
        out[boss ? bossConfigKey(anchorId(boss)) : key] = value;
    }
    return out;
}

// What a server page sees: every boss on it gets its anchor's delay under its own ID.
function configsForBosses(configs, bosses) {
    const out = { ...(configs || {}) };
    for (const boss of bosses || []) {
        const own = bossConfigKey(boss.id);
        const shared = configs && configs[bossConfigKey(anchorId(boss))];
        if (own && shared) out[own] = shared;
    }
    return out;
}

module.exports = { bossConfigKey, normalizeResetConfigs, getResetConfig, anchorId, toAnchorConfigs, configsForBosses };
