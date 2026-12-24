/*
 * Multi-store hosting. Each store (tenant) has its own rows, and every query names the store, so one
 * store's data can never be read through another store's session. This file looks after the list of
 * stores with their subscriptions, and the operators who run the service.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storage = require('./storage');
const { insertStore, encode } = require('./storage/unit');
const { LIVE, centsOf } = require('./storage/sql');
const { DATA_DIR, hashSecret, verifySecret, isExposed } = require('./security');
const { HttpError } = require('./errors');
const { cleanText, dollars, today, addDays } = require('./util');
const { SEED_USERS, demoStore, emptyStore } = require('./seed');

const GRACE_DAYS = 7;
const TRIAL_DAYS = 14;
const STATUSES = ['trial', 'active', 'suspended', 'closed'];
const PLANS = {
    basic: { label: 'Basic', branches: 1 },
    pro: { label: 'Pro', branches: 3 },
    enterprise: { label: 'Enterprise', branches: 50 }
};

/** Files from before the data moved into PostgreSQL. */
const OLD_FILES = [path.join(DATA_DIR, 'platform.json'), process.env.OMNIPOS_DB_FILE || path.join(DATA_DIR, 'pos_database.json')];

/** Connects to the database. A new, empty one gets its first store. */
async function init(options) {
    await storage.connect(options);
    try {
        if ((await listStores()).length) return;
        if (OLD_FILES.some(f => fs.existsSync(f))) {
            throw new Error('Your shops are still in the old data files and the database is empty. Run "npm run db:import" to copy them in, then start again. The old files are not changed.');
        }
        const first = { id: 'main', code: 'MAIN', name: 'Main store', status: 'active', plan: 'enterprise', paidUntil: null, trialEndsOn: null,
            monthlyFee: 0, owner: {}, createdAt: new Date().toISOString(), payments: [] };
        const contents = demoStore();
        first.name = contents.state.store.name;
        await storage.transaction(client => insertStore(client, { store: first, ...contents })).catch(err => {
            if (err.code !== '23505') throw err; // another server got there first
        });
    } catch (err) {
        await storage.close();
        throw err;
    }
}

const docs = result => result.rows.map(r => r.doc);

async function listStores() {
    return docs(await storage.query('SELECT doc FROM stores ORDER BY ord'));
}

async function getStore(id) {
    return docs(await storage.query('SELECT doc FROM stores WHERE id = $1', [id]))[0] || null;
}

async function findByCode(code) {
    return docs(await storage.query('SELECT doc FROM stores WHERE code = $1', [String(code || '').trim().toUpperCase()]))[0] || null;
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
async function resolveForSignIn(code) {
    if (code) {
        const store = await findByCode(code);
        if (!store) throw new HttpError(404, 'No store with that code', { code: 'STORE_NOT_FOUND' });
        return store;
    }
    const usable = (await listStores()).filter(s => s.status !== 'closed');
    if (usable.length === 1) return usable[0];
    throw new HttpError(400, 'Enter your store code', { code: 'STORE_REQUIRED' });
}

function publicStore(store) {
    const state = billingState(store);
    return { id: store.id, code: store.code, name: store.name, status: store.status, plan: store.plan,
        paidUntil: store.paidUntil, trialEndsOn: store.trialEndsOn, daysLeft: state.daysLeft ?? null, overdue: Boolean(state.overdue) };
}

async function newCode(name) {
    const base = String(name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'STORE';
    for (let i = 0; i < 50; i++) {
        const code = `${base}${crypto.randomInt(100, 1000)}`;
        if (!await findByCode(code)) return code;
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
async function createStore(input, by) {
    const name = cleanText(input.name, 120);
    if (!name) throw new HttpError(400, 'Store name is required');
    const ownerName = cleanText(input.ownerName, 120);
    if (!ownerName) throw new HttpError(400, 'Owner name is required');
    const plan = PLANS[input.plan] ? input.plan : 'basic';
    const code = input.code ? String(input.code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) : await newCode(name);
    if (code.length < 3) throw new HttpError(400, 'Store code must be 3 to 12 letters or digits');
    if (await findByCode(code)) throw new HttpError(409, 'That store code is taken');
    if (input.paidUntil && !/^\d{4}-\d{2}-\d{2}$/.test(input.paidUntil)) throw new HttpError(400, 'Paid-until must be YYYY-MM-DD');
    const trial = input.trial !== false;
    const { rows: [{ n }] } = await storage.query("SELECT nextval('store_number') AS n");
    const id = `st${String(n).padStart(5, '0')}${crypto.randomBytes(3).toString('hex')}`;
    const store = {
        id, code, name, plan,
        status: trial ? 'trial' : 'active',
        trialEndsOn: trial ? addDays(today(), Number(input.trialDays) > 0 ? Math.min(Number(input.trialDays), 90) : TRIAL_DAYS) : null,
        paidUntil: trial ? null : (input.paidUntil || addDays(today(), 30)),
        monthlyFee: Math.max(0, Number(input.monthlyFee) || 0),
        owner: { name: ownerName, email: cleanText(input.ownerEmail, 120), phone: cleanText(input.ownerPhone, 30) },
        createdAt: new Date().toISOString(), createdBy: by, payments: []
    };
    const adminPin = randomPin();
    const contents = emptyStore({ storeName: name, currency: input.currency, taxRate: input.taxRate, adminName: ownerName, adminEmail: store.owner.email, adminPin });
    await storage.transaction(client => insertStore(client, { store, ...contents })).catch(err => {
        throw err.code === '23505' ? new HttpError(409, 'That store code is taken') : err;
    });
    return { store, adminPin };
}

/** Runs fn(db, admin, store) for one active admin of a store. With several admins, name says which. */
async function withAdmin(code, name, fn) {
    const found = await findByCode(code);
    if (!found) throw new HttpError(404, 'No store with that code');
    return storage.withStore(found.id, 'write', db => {
        const admins = db.getUsers().filter(u => u.role === 'Admin' && u.status === 'Active');
        const wanted = String(name || '').trim().toLowerCase();
        const matches = wanted ? admins.filter(u => u.name.toLowerCase() === wanted || u.id.toLowerCase() === wanted) : admins;
        if (matches.length !== 1) {
            throw new HttpError(400, `${wanted && !matches.length ? 'No active admin with that name.' : 'This store has more than one admin.'} Say which admin, by name or id: ${admins.map(u => `${u.name} (${u.id})`).join(', ')}`);
        }
        return fn(db, matches[0], found);
    });
}

/** For an admin who is locked out: a new one-time PIN, which they must change when they sign in. */
const resetAdminPin = (code, name) => withAdmin(code, name, (db, admin, store) => {
    let pin = randomPin();
    while (db.pinInUse(pin, admin.id)) pin = randomPin();
    db.resetPin(admin.id, pin, 'HOST');
    return { store, admin, pin };
});

/**
 * Lets a register on this computer open a store as one of its admins without a PIN. Meant for
 * setting a shop up. The server refuses to start like this once other computers can reach it.
 */
async function turnPinOff(code, name) {
    if (!storage.isLocal() || isExposed()) throw new HttpError(409, 'The PIN can only be turned off when OmniPOS runs on this computer alone');
    const { store, admin } = await withAdmin(code, name, (db, admin, store) => {
        db.addAuditLog('SECURITY', `PIN turned off for this computer; it opens as ${admin.name} (${admin.id})`, 'HOST', 'WARN');
        return { store, admin };
    });
    await change(store.id, s => { s.pinOff = { userId: admin.id, since: new Date().toISOString() }; });
    return { store, admin };
}

/** Asks for the PIN again, and ends the sessions that were opened without one. */
async function turnPinOn(code) {
    const found = await findByCode(code);
    if (!found) throw new HttpError(404, 'No store with that code');
    if (!found.pinOff) return found;
    await change(found.id, s => { delete s.pinOff; });
    await storage.withStore(found.id, 'write', db => {
        if (db.getRawUser(found.pinOff.userId)) db.revokeSessions(found.pinOff.userId, 'HOST');
        db.addAuditLog('SECURITY', 'PIN turned back on for this computer', 'HOST');
    });
    return found;
}

const storesWithPinOff = async () => (await listStores()).filter(s => s.pinOff).map(s => s.code);

/** The store a register may open without a PIN: the one it is set to, or the only one if its code is unknown. */
async function storeToOpen(code) {
    if (!storage.isLocal()) return null;
    const chosen = code ? await findByCode(code) : null;
    if (chosen) return chosen.pinOff ? chosen : null;
    const open = (await listStores()).filter(s => s.pinOff);
    return open.length === 1 ? open[0] : null;
}

/** Changes a store's hosting record, one change at a time. */
function change(id, fn) {
    return storage.transaction(async client => {
        const [store] = docs(await client.query('SELECT doc FROM stores WHERE id = $1 FOR UPDATE', [id]));
        if (!store) throw new HttpError(404, 'Store not found');
        fn(store);
        await client.query('UPDATE stores SET doc = $2 WHERE id = $1', [id, encode(store)]);
        return store;
    });
}

const updateStore = (id, input) => change(id, store => {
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
});

/** Records a subscription payment and moves paid-until forward by whole months. */
const recordPayment = (id, input, by) => change(id, store => {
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
});

/** Counts for the hosting console, by store id. Operators never see more of a store than this. */
async function usage() {
    const count = (table, test) => `(SELECT count(*) FROM ${table} WHERE store_id = s.id AND ${test})`;
    const rows = await storage.transaction(async client => (await client.query(`
        SELECT s.id, ${count('products', "(doc->>'active')::boolean")} AS products, ${count('users', "doc->>'status' = 'Active'")} AS staff,
            ${count('branches', "coalesce((doc->>'active')::boolean, true)")} AS branches, ${count('orders', LIVE)} AS orders,
            (SELECT sum(${centsOf("doc->>'total'")}) FROM orders WHERE store_id = s.id AND ${LIVE} AND sold_day >= $1) AS sales,
            (SELECT doc->>'timestamp' FROM audit_logs WHERE store_id = s.id ORDER BY ord DESC LIMIT 1) AS last
        FROM stores s`, [addDays(today(), -30)])).rows);
    return new Map(rows.map(r => [r.id, {
        products: Number(r.products), staff: Number(r.staff), branches: Number(r.branches), orders: Number(r.orders),
        sales30d: dollars(Number(r.sales || 0)), lastActivity: r.last
    }]));
}

// ---- operators (people who run the hosting service) ----

async function addOperator(email, name, password) {
    const clean = cleanText(email, 120).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new HttpError(400, 'A valid email is required');
    if (String(password || '').length < 12) throw new HttpError(400, 'Operator passwords must be at least 12 characters');
    const op = await findOperator('email', clean) || { id: `OP-${crypto.randomBytes(4).toString('hex')}`, email: clean, name: cleanText(name, 120) || clean, tokenVersion: -1, createdAt: new Date().toISOString() };
    op.passwordHash = hashSecret(password);
    op.tokenVersion = (op.tokenVersion || 0) + 1; // a new password signs out old sessions
    await storage.query('INSERT INTO operators (id, email, doc) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc', [op.id, op.email, encode(op)]);
    return op;
}

async function findOperator(column, value) {
    return docs(await storage.query(`SELECT doc FROM operators WHERE ${column} = $1`, [value]))[0] || null;
}

async function verifyOperator(email, password) {
    const op = await findOperator('email', cleanText(email, 120).toLowerCase());
    // Hash anyway so a missing account takes as long as a wrong password.
    const ok = verifySecret(password, op ? op.passwordHash : 'scrypt$00$00');
    return ok && op ? op : null;
}

const getOperator = id => findOperator('id', id);

/** Stores where someone still has a PIN from seed.js, which anyone can read in the source code. */
async function storesWithDefaultPins() {
    const { rows } = await storage.query("SELECT s.code, u.doc->>'pinHash' AS hash FROM users u JOIN stores s ON s.id = u.store_id WHERE u.doc->>'status' = 'Active' AND (u.doc->>'mustChangePin')::boolean ORDER BY s.ord");
    return [...new Set(rows.filter(r => SEED_USERS.some(d => verifySecret(d.pin, r.hash))).map(r => r.code))];
}

module.exports = {
    PLANS, STATUSES, GRACE_DAYS, OLD_FILES, init, listStores, getStore, findByCode, resolveForSignIn, assertCanTrade,
    billingState, publicStore, createStore, resetAdminPin, turnPinOff, turnPinOn, storesWithPinOff, storeToOpen, updateStore, recordPayment, usage, addOperator, verifyOperator, getOperator, storesWithDefaultPins
};
