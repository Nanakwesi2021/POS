const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.OMNIPOS_DATA_DIR || path.join(__dirname, 'data');
const SECRET_FILE = path.join(DATA_DIR, '.token-secret');
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // one shift

// Role hierarchy: a higher rank satisfies any lower requirement.
const ROLE_RANK = { Cashier: 1, Manager: 2, Admin: 3, Administrator: 3 };

function loadSecret() {
    if (process.env.OMNIPOS_TOKEN_SECRET) return process.env.OMNIPOS_TOKEN_SECRET;
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, 'utf8').trim();
    const secret = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
    return secret;
}

const SECRET = loadSecret();

// ---- PIN lookup ----
// Staff sign in with a PIN alone. A keyed hash finds whose it could be, so only that person's
// slow scrypt hash is checked instead of everyone's. The key id marks entries made with
// another server secret, which are looked up the slow way until the person next signs in.
const PIN_KEY = crypto.createHash('sha256').update(`${SECRET}:pin-lookup`).digest();
const PIN_KEY_ID = crypto.createHash('sha256').update(PIN_KEY).digest('hex').slice(0, 8);

function pinLookup(pin, salt) {
    return `${PIN_KEY_ID}:${crypto.createHmac('sha256', PIN_KEY).update(`${salt}:${pin}`).digest('hex')}`;
}

const isCurrentLookup = value => typeof value === 'string' && value.startsWith(`${PIN_KEY_ID}:`);

// ---- Credential hashing (scrypt, per-credential salt) ----

function hashSecret(value) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(value), salt, 32).toString('hex');
    return `scrypt$${salt}$${hash}`;
}

function verifySecret(value, stored) {
    if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return false;
    const [, salt, hash] = stored.split('$');
    const candidate = crypto.scryptSync(String(value), salt, 32);
    const expected = Buffer.from(hash, 'hex');
    return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

// ---- Signed bearer tokens (HMAC-SHA256) ----

function b64url(input) {
    return Buffer.from(input).toString('base64url');
}

function sign(data) {
    return crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
}

/**
 * storeId ties a staff token to one store. scope says what the token is good for:
 * 'store' (signed-in staff), 'platform' (operators), 'approval' (one manager approval for one
 * cashier) or 'stream' (opening the live-update stream). They are never interchangeable.
 */
function issueToken(user, ttlMs = TOKEN_TTL_MS, { storeId = null, scope = 'store', extra = {} } = {}) {
    const claims = { sub: user.id, role: user.role, ver: user.tokenVersion || 0, exp: Date.now() + ttlMs, scope, ...extra };
    if (storeId) claims.sid = storeId;
    const payload = b64url(JSON.stringify(claims));
    return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
    if (typeof token !== 'string' || token.length > 2000 || !token.includes('.')) return null;
    const [payload, signature] = token.split('.');
    const expected = sign(payload);
    const a = Buffer.from(signature || '');
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!claims.exp || claims.exp < Date.now()) return null;
        return claims;
    } catch {
        return null;
    }
}

function hasRole(role, required) {
    if (!required) return true;
    return (ROLE_RANK[role] || 0) >= (ROLE_RANK[required] || Infinity);
}

// ---- Encryption at rest for provider credentials (AES-256-GCM) ----

const SETTINGS_KEY = crypto.createHash('sha256').update(`${SECRET}:settings`).digest();

function encryptSecret(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', SETTINGS_KEY, iv);
    const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    return `enc$${iv.toString('base64')}$${cipher.getAuthTag().toString('base64')}$${data.toString('base64')}`;
}

function decryptSecret(stored) {
    if (typeof stored !== 'string' || !stored.startsWith('enc$')) return '';
    const [, iv, tag, data] = stored.split('$');
    const decipher = crypto.createDecipheriv('aes-256-gcm', SETTINGS_KEY, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

// ---- Brute-force throttling for PIN / password attempts ----

// Failures are not forgiven by a success: otherwise someone could guess four times, sign in as
// themselves, and carry on forever. Each further lock lasts twice as long, up to an hour.
const attempts = new Map(); // key -> { count, lockedUntil, first, locks }
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_LOCK_MS = 60 * 60 * 1000;
const FORGET_LOCKS_MS = 6 * 60 * 60 * 1000;
const MAX_TRACKED = 50000;

function isLocked(key) {
    const entry = attempts.get(key);
    return Boolean(entry && entry.lockedUntil > Date.now());
}

/** Counts a failed attempt. Returns true when this one locked the key. */
function recordFailure(key, max = MAX_ATTEMPTS) {
    const now = Date.now();
    if (attempts.size > MAX_TRACKED) {
        for (const [k, a] of attempts) if (a.lockedUntil < now && now - a.first > WINDOW_MS) attempts.delete(k);
    }
    const old = attempts.get(key);
    const locks = old && now - Math.max(old.first, old.lockedUntil) < FORGET_LOCKS_MS ? old.locks : 0;
    const entry = old && now - old.first <= WINDOW_MS ? old : { count: 0, first: now, lockedUntil: 0, locks };
    attempts.set(key, entry);
    entry.count += 1;
    if (entry.count < max) return false;
    entry.locks += 1;
    entry.lockedUntil = now + Math.min(MAX_LOCK_MS, LOCK_MS * 2 ** (entry.locks - 1));
    entry.first = entry.lockedUntil; // a fresh window starts when the lock ends
    entry.count = 0;
    return true;
}

/**
 * The caller's address. Behind a proxy every request comes from the proxy, so set
 * OMNIPOS_TRUST_PROXY to the number of proxies in front (usually 1): the address that many
 * places from the right of X-Forwarded-For was written by our own proxy, not by the caller.
 */
function clientKey(req) {
    const hops = Number(process.env.OMNIPOS_TRUST_PROXY) || 0;
    if (hops > 0) {
        const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
        if (chain.length >= hops) return chain[chain.length - hops].slice(0, 64);
    }
    return req.socket.remoteAddress || 'unknown';
}

// ---- Request rate limits (fixed one-minute windows) ----

const windows = new Map(); // key -> { start, count }

/** Counts one use of key and returns false once it passes max within the window. */
function withinRate(key, max, windowMs = 60 * 1000) {
    const now = Date.now();
    if (windows.size > MAX_TRACKED) for (const [k, w] of windows) if (now - w.start > w.ms) windows.delete(k);
    let w = windows.get(key);
    if (!w || now - w.start > w.ms) windows.set(key, w = { start: now, count: 0, ms: windowMs });
    w.count += 1;
    return w.count <= max;
}

// ---- Single-use approvals ----

const usedApprovals = new Map(); // approval id -> expiry
const approvalUsed = id => usedApprovals.has(id);
function useApproval(id, exp) {
    const now = Date.now();
    for (const [k, until] of usedApprovals) if (until < now) usedApprovals.delete(k);
    usedApprovals.set(id, exp);
}

module.exports = {
    hashSecret,
    verifySecret,
    issueToken,
    verifyToken,
    hasRole,
    isLocked,
    recordFailure,
    withinRate,
    approvalUsed,
    useApproval,
    pinLookup,
    isCurrentLookup,
    clientKey,
    encryptSecret,
    decryptSecret,
    DATA_DIR
};
