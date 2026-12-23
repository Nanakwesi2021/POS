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

/** storeId ties a staff token to one store; platform operator tokens carry scope 'platform' instead. */
function issueToken(user, ttlMs = TOKEN_TTL_MS, { storeId = null, scope = 'store' } = {}) {
    const claims = { sub: user.id, role: user.role, ver: user.tokenVersion || 0, exp: Date.now() + ttlMs, scope };
    if (storeId) claims.sid = storeId;
    const payload = b64url(JSON.stringify(claims));
    return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
    if (typeof token !== 'string' || !token.includes('.')) return null;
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

const attempts = new Map(); // key -> { count, lockedUntil, first }
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;

function isLocked(key) {
    const entry = attempts.get(key);
    return Boolean(entry && entry.lockedUntil > Date.now());
}

function recordFailure(key) {
    const now = Date.now();
    const entry = attempts.get(key);
    if (!entry || now - entry.first > WINDOW_MS) {
        attempts.set(key, { count: 1, first: now, lockedUntil: 0 });
        return;
    }
    entry.count += 1;
    if (entry.count >= MAX_ATTEMPTS) entry.lockedUntil = now + LOCK_MS;
}

function recordSuccess(key) {
    attempts.delete(key);
}

function clientKey(req) {
    return req.socket.remoteAddress || 'unknown';
}

module.exports = {
    hashSecret,
    verifySecret,
    issueToken,
    verifyToken,
    hasRole,
    isLocked,
    recordFailure,
    recordSuccess,
    clientKey,
    encryptSecret,
    decryptSecret,
    DATA_DIR
};
