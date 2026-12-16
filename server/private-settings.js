const crypto = require('crypto');

// No password, hash, token, secret or webhook at any depth (each server's Member password hash
// sits inside settings.servers). Used for API replies and for the Google Sheets copy.
const PRIVATE_KEY = /password|token|secret|webhook|googleSheets/i;
function withoutSecrets(value) {
    if (Array.isArray(value)) return value.map(withoutSecrets);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
        .filter(([key]) => !PRIVATE_KEY.test(key))
        .map(([key, inner]) => [key, withoutSecrets(inner)]));
}

// Ties a login to the password it was made with: a changed password ends the old logins.
function fingerprint(label, raw) {
    return crypto.createHash('sha256').update(`${label}:${raw}`).digest('hex').slice(0, 16);
}

// The current fingerprints, for the Google Sheets copy. A server that starts while Firebase is
// down has no password hashes; with these it can still accept devices that are logged in. They
// are short hashes of salted hashes: no password can be found from them, and a login also needs
// the server's own signature.
function sessionChecks(settings = {}) {
    const checks = {};
    for (const role of ['admin', 'member']) {
        const raw = settings[`${role}PasswordHash`] || settings[`${role}Password`];
        if (raw) checks[role] = fingerprint(role, raw);
    }
    for (const [id, entry] of Object.entries(settings.servers || {})) {
        if (entry && entry.memberPasswordHash) checks[`member:${id}`] = fingerprint(`member:${id}`, entry.memberPasswordHash);
    }
    return checks;
}

module.exports = { withoutSecrets, fingerprint, sessionChecks };
