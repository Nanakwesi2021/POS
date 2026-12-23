/*
 * Multi-store hosting. Each store (tenant) has its own data file, so one store's data can
 * never be read through another store's session. The platform registry (platform.json)
 * lists the stores with their subscription status, and the operators who run the service.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, hashSecret, verifySecret } = require('./security');
const { HttpError } = require('./errors');
const { PosDatabase } = require('./db');
const { cleanText, today, addDays } = require('./util');
const { SEED_USERS } = require('./seed');

const PLATFORM_FILE = path.join(DATA_DIR, 'platform.json');
const LEGACY_FILE = process.env.OMNIPOS_DB_FILE || path.join(DATA_DIR, 'pos_database.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const START_BACKUPS_KEPT = 14;
const START_BACKUP = /^start-.*\.json$/;
const GRACE_DAYS = 7;
const TRIAL_DAYS = 14;
const STATUSES = ['trial', 'active', 'suspended', 'closed'];
const PLANS = {
    basic: { label: 'Basic', branches: 1 },
    pro: { label: 'Pro', branches: 3 },
    enterprise: { label: 'Enterprise', branches: 50 }
};

let platform = null;
let platformStamp = 0; // when platform.json was last read or written here
const stampOf = () => fs.statSync(PLATFORM_FILE).mtimeMs;
const open = new Map(); // store id -> PosDatabase

function savePlatform() {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${PLATFORM_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(platform, null, 2), { encoding: 'utf8', mode: 0o600, flush: true });
    fs.renameSync(tmp, PLATFORM_FILE);
    platformStamp = stampOf();
}

function load() {
    // manage.js may add an operator while the server runs: pick that up instead of overwriting it.
    // If the file has gone missing, what is in memory is the only copy: keep it.
    if (platform && (!fs.existsSync(PLATFORM_FILE) || stampOf() === platformStamp)) return platform;
    if (fs.existsSync(PLATFORM_FILE)) {
        platformStamp = stampOf();
        platform = JSON.parse(fs.readFileSync(PLATFORM_FILE, 'utf8'));
        return platform;
    }
    // First start: the existing single-store database becomes the first store.
    platform = { version: 1, operators: [], stores: [], counters: { store: 0 } };
    const first = { id: 'main', code: 'MAIN', name: 'Main store', status: 'active', plan: 'enterprise', paidUntil: null, trialEndsOn: null,
        monthlyFee: 0, owner: {}, file: path.relative(DATA_DIR, LEGACY_FILE), createdAt: new Date().toISOString(), payments: [] };
    platform.stores.push(first);
    savePlatform();
    const db = storeDb(first);
    first.name = db.getStore().name || first.name;
    savePlatform();
    return platform;
}

function storeDb(store) {
    if (!open.has(store.id)) {
        const file = path.isAbsolute(store.file) ? store.file : path.join(DATA_DIR, store.file);
        open.set(store.id, new PosDatabase(file));
    }
    return open.get(store.id);
}

function listStores() {
    return load().stores;
}

function getStore(id) {
    return load().stores.find(s => s.id === id) || null;
}

function findByCode(code) {
    const wanted = String(code || '').trim().toUpperCase();
    return load().stores.find(s => s.code === wanted) || null;
}

/** The date after which the store stops working (paid or trial end plus grace), or null for no limit. */
function accessEnds(store) {
    const end = store.status === 'trial' ? store.trialEndsOn : store.paidUntil;
    return end ? addDays(end, GRACE_DAYS) : null;
}

function billingState(store) {
    if (store.status === 'suspended' || store.status === 'closed') return { ok: false, reason: store.status };
    const ends = accessEnds(store);
    if (ends && ends < today()) return { ok: false, reason: 'expired' };
    const due = store.status === 'trial' ? store.trialEndsOn : store.paidUntil;
    const daysLeft = due ? Math.round((Date.parse(due) - Date.parse(today())) / 86400000) : null;
    return { ok: true, daysLeft, overdue: daysLeft !== null && daysLeft < 0 };
}

/** Throws 402 when the store may not trade. */
function assertCanTrade(store) {
    const state = billingState(store);
    if (state.ok) return state;
    const message = {
        suspended: 'This store is suspended. Contact your provider.',
        closed: 'This store has been closed.',
        expired: 'The subscription for this store has run out. Contact your provider to renew.'
    }[state.reason];
    throw new HttpError(402, message, { code: 'STORE_UNAVAILABLE', reason: state.reason });
}

/** Store chosen at sign-in: by code, or the only store when there is just one. */
function resolveForSignIn(code) {
    if (code) {
        const store = findByCode(code);
        if (!store) throw new HttpError(404, 'No store with that code', { code: 'STORE_NOT_FOUND' });
        return store;
    }
    const usable = listStores().filter(s => s.status !== 'closed');
    if (usable.length === 1) return usable[0];
    throw new HttpError(400, 'Enter your store code', { code: 'STORE_REQUIRED' });
}

function publicStore(store) {
    const state = billingState(store);
    return { id: store.id, code: store.code, name: store.name, status: store.status, plan: store.plan,
        paidUntil: store.paidUntil, trialEndsOn: store.trialEndsOn, daysLeft: state.daysLeft ?? null, overdue: Boolean(state.overdue) };
}

function newCode(name) {
    const base = String(name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'STORE';
    for (let i = 0; i < 50; i++) {
        const code = `${base}${crypto.randomInt(100, 1000)}`;
        if (!findByCode(code)) return code;
    }
    throw new HttpError(500, 'Could not pick a store code');
}

function randomPin() {
    // 6 digits, avoiding the patterns the PIN rules refuse.
    for (;;) {
        const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        if (!/^(\d)\1+$/.test(pin) && !'01234567890123456789'.includes(pin) && !'98765432109876543210'.includes(pin)) return pin;
    }
}

/** Creates a store with an empty catalog and one admin who must change the one-time PIN. */
function createStore(input, by) {
    load();
    const name = cleanText(input.name, 120);
    if (!name) throw new HttpError(400, 'Store name is required');
    const ownerName = cleanText(input.ownerName, 120);
    if (!ownerName) throw new HttpError(400, 'Owner name is required');
    const plan = PLANS[input.plan] ? input.plan : 'basic';
    const code = input.code ? String(input.code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) : newCode(name);
    if (code.length < 3) throw new HttpError(400, 'Store code must be 3 to 12 letters or digits');
    if (findByCode(code)) throw new HttpError(409, 'That store code is taken');
    if (input.paidUntil && !/^\d{4}-\d{2}-\d{2}$/.test(input.paidUntil)) throw new HttpError(400, 'Paid-until must be YYYY-MM-DD');
    const trial = input.trial !== false;
    platform.counters.store += 1;
    const id = `st${String(platform.counters.store).padStart(5, '0')}${crypto.randomBytes(3).toString('hex')}`;
    const store = {
        id, code, name, plan,
        status: trial ? 'trial' : 'active',
        trialEndsOn: trial ? addDays(today(), Number(input.trialDays) > 0 ? Math.min(Number(input.trialDays), 90) : TRIAL_DAYS) : null,
        paidUntil: trial ? null : (input.paidUntil || addDays(today(), 30)),
        monthlyFee: Math.max(0, Number(input.monthlyFee) || 0),
        owner: { name: ownerName, email: cleanText(input.ownerEmail, 120), phone: cleanText(input.ownerPhone, 30) },
        file: path.join('stores', `${id}.json`),
        createdAt: new Date().toISOString(), createdBy: by, payments: []
    };
    const adminPin = randomPin();
    const db = new PosDatabase(path.join(DATA_DIR, store.file), {
        fresh: { storeName: name, currency: input.currency, taxRate: input.taxRate, adminName: ownerName, adminEmail: store.owner.email, adminPin }
    });
    open.set(id, db);
    platform.stores.push(store);
    savePlatform();
    return { store, adminPin };
}

function updateStore(id, input) {
    const store = getStore(id);
    if (!store) throw new HttpError(404, 'Store not found');
    if (input.name !== undefined) {
        const name = cleanText(input.name, 120);
        if (!name) throw new HttpError(400, 'Store name is required');
        store.name = name;
    }
    if (input.status !== undefined) {
        if (!STATUSES.includes(input.status)) throw new HttpError(400, `Status must be one of ${STATUSES.join(', ')}`);
        if (input.status === 'active' && !store.paidUntil && store.id !== 'main') store.paidUntil = addDays(today(), 30);
        store.status = input.status;
    }
    if (input.plan !== undefined) {
        if (!PLANS[input.plan]) throw new HttpError(400, 'Unknown plan');
        store.plan = input.plan;
    }
    if (input.paidUntil !== undefined) {
        if (input.paidUntil !== null && !/^\d{4}-\d{2}-\d{2}$/.test(input.paidUntil)) throw new HttpError(400, 'Paid-until must be YYYY-MM-DD');
        store.paidUntil = input.paidUntil;
    }
    if (input.monthlyFee !== undefined) store.monthlyFee = Math.max(0, Number(input.monthlyFee) || 0);
    if (input.note !== undefined) store.note = cleanText(input.note, 500);
    savePlatform();
    return store;
}

/** Records a subscription payment and moves paid-until forward by whole months. */
function recordPayment(id, input, by) {
    const store = getStore(id);
    if (!store) throw new HttpError(404, 'Store not found');
    const months = Math.round(Number(input.months));
    if (!(months >= 1 && months <= 36)) throw new HttpError(400, 'Months must be 1 to 36');
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, 'Amount must be zero or more');
    const from = store.paidUntil && store.paidUntil > today() ? store.paidUntil : today();
    const d = new Date(`${from}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + months);
    store.paidUntil = d.toISOString().slice(0, 10);
    if (store.status === 'trial' || store.status === 'suspended') store.status = 'active';
    store.trialEndsOn = null;
    store.payments.unshift({ at: new Date().toISOString(), amount, months, reference: cleanText(input.reference, 80), by, paidUntil: store.paidUntil });
    savePlatform();
    return store;
}

function usage(store) {
    const db = storeDb(store);
    const since = addDays(today(), -30);
    const orders = db.data.orders.filter(o => !['voided', 'cancelled'].includes(o.status));
    const recent = orders.filter(o => o.soldAt.slice(0, 10) >= since);
    const last = db.data.auditLogs[0];
    return {
        products: db.data.products.filter(p => p.active).length,
        staff: db.data.users.filter(u => u.status === 'Active').length,
        branches: (db.data.branches || []).filter(b => b.active !== false).length || 1,
        orders: orders.length,
        sales30d: Math.round(recent.reduce((s, o) => s + o.total, 0) * 100) / 100,
        lastActivity: last ? last.timestamp : null
    };
}

// ---- operators (people who run the hosting service) ----

function addOperator(email, name, password) {
    load();
    const clean = cleanText(email, 120).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new HttpError(400, 'A valid email is required');
    if (String(password || '').length < 12) throw new HttpError(400, 'Operator passwords must be at least 12 characters');
    const existing = platform.operators.find(o => o.email === clean);
    if (existing) {
        existing.passwordHash = hashSecret(password);
        existing.tokenVersion = (existing.tokenVersion || 0) + 1;
    } else {
        platform.operators.push({ id: `OP-${crypto.randomBytes(4).toString('hex')}`, email: clean, name: cleanText(name, 120) || clean,
            passwordHash: hashSecret(password), tokenVersion: 0, createdAt: new Date().toISOString() });
    }
    savePlatform();
    return platform.operators.find(o => o.email === clean);
}

function verifyOperator(email, password) {
    const op = load().operators.find(o => o.email === String(email || '').trim().toLowerCase());
    // Hash anyway so a missing account takes as long as a wrong password.
    const ok = verifySecret(password, op ? op.passwordHash : 'scrypt$00$00');
    return ok && op ? op : null;
}

function getOperator(id) {
    return load().operators.find(o => o.id === id) || null;
}

/** Copies one data file into its backup folder unless the newest startup copy is already the same. */
function backupFile(file) {
    const dir = path.join(BACKUP_DIR, path.basename(file, '.json'));
    fs.mkdirSync(dir, { recursive: true });
    const copies = () => fs.readdirSync(dir).filter(f => START_BACKUP.test(f)).sort().reverse();
    const content = fs.readFileSync(file);
    const [newest] = copies();
    if (newest && content.equals(fs.readFileSync(path.join(dir, newest)))) return false;
    const target = path.join(dir, `start-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(`${target}.tmp`, content, { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
    copies().slice(START_BACKUPS_KEPT).forEach(f => fs.unlinkSync(path.join(dir, f)));
    return true;
}

/**
 * Run once at startup, before any request can change data: copies the store list and every
 * store. A problem with one store is reported and never stops the others or the server.
 */
function backupAll() {
    const result = { saved: [], unchanged: [], missing: [], failed: [] };
    const files = [{ name: 'store list', file: PLATFORM_FILE }, ...listStores().map(s => ({ name: s.code, file: path.resolve(DATA_DIR, s.file) }))];
    files.forEach(({ name, file }) => {
        try {
            if (!fs.existsSync(file)) result.missing.push(name);
            else (backupFile(file) ? result.saved : result.unchanged).push(name);
        } catch (err) {
            result.failed.push(`${name} (${err.message})`);
        }
    });
    return result;
}

/** Stores where someone still has a PIN from seed.js, which anyone can read in the source code. */
function storesWithDefaultPins() {
    return listStores().filter(s => storeDb(s).data.users.some(u => u.mustChangePin && u.status === 'Active' && SEED_USERS.some(d => verifySecret(d.pin, u.pinHash)))).map(s => s.code);
}

/** For tests: forget cached state so a fresh data directory is read. */
function reset() {
    platform = null;
    open.clear();
}

module.exports = {
    PLANS, STATUSES, GRACE_DAYS, load, listStores, getStore, findByCode, storeDb, resolveForSignIn, assertCanTrade,
    billingState, publicStore, createStore, updateStore, recordPayment, usage, addOperator, verifyOperator, getOperator, backupAll, storesWithDefaultPins, reset
};
