#!/usr/bin/env node
/*
 * Copies shops from the old JSON data files into PostgreSQL.
 *
 *   npm run db:import               copy everything in server/data
 *   npm run db:import -- --check    do the same, compare, and keep nothing
 *   npm run db:import -- --from <folder>
 *
 * The files are only read. Everything is copied in one transaction and read back: unless every
 * record matches, nothing is kept. Only works on an empty database, so it can't run twice.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storage = require('./storage');
const { insertStore, encode } = require('./storage/unit');
const { CATALOG, HISTORY } = require('./storage/schema');
const { chainChecker, GENESIS_HASH } = require('./audit');
const { ensureBranches } = require('./modules/branches');
const { DATA_DIR } = require('./security');
const { cents, dollars } = require('./util');

const NEWEST_FIRST = ['orders', 'refunds', 'shifts', 'stockMovements', 'customerLedger', 'purchaseOrders', 'stockCounts', 'transfers', 'alerts', 'paymentIntents', 'auditLogs'];
const OLDEST_FIRST = ['customers', 'giftCards'];
const STATE = ['store', 'counters', 'pinSalt', 'paymentSettings', 'onlineSettings'];
const FILE_VERSION = 3;

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Audit entries that were moved out of a full log. They sit in their own file, oldest first. */
function archivedAudit(file) {
    const archive = `${file.replace(/\.json$/, '')}.audit-archive.jsonl`;
    return fs.existsSync(archive) ? fs.readFileSync(archive, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

/** One shop's file, sorted into what goes where. */
function readStore(file) {
    const data = readJson(file);
    if (data.version !== FILE_VERSION) throw new Error(`${file} is in format ${data.version || 1}; only format ${FILE_VERSION} can be copied`);
    const unknown = Object.keys(data).filter(k => k !== 'version' && !STATE.includes(k) && !CATALOG[k] && !HISTORY[k]);
    if (unknown.length) throw new Error(`${file} has data this version doesn't know: ${unknown.join(', ')}`);
    ensureBranches(data);
    const state = Object.fromEntries(STATE.filter(k => data[k] !== undefined).map(k => [k, data[k]]));
    state.counters = state.counters || {};
    state.pinSalt = state.pinSalt || crypto.randomBytes(16).toString('hex');
    const history = {};
    NEWEST_FIRST.forEach(k => { history[k] = [...(data[k] || [])].reverse(); });
    OLDEST_FIRST.forEach(k => { history[k] = data[k] || []; });
    const first = history.auditLogs[0];
    history.auditLogs = [...archivedAudit(file).filter(e => !first || e.seq < first.seq), ...history.auditLogs];
    const last = history.auditLogs[history.auditLogs.length - 1];
    state.audit = last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS_HASH };
    return { state, catalog: Object.fromEntries(Object.keys(CATALOG).map(k => [k, data[k] || []])), history };
}

const auditProblem = entries => {
    const chain = chainChecker();
    for (const entry of entries) {
        const broken = chain.check(entry);
        if (broken) return `${broken.problem} (entry ${broken.brokenAt})`;
    }
    return 'intact';
};

/** The figures an owner would check. */
function totals({ state, catalog, history }) {
    const sum = (list, f) => dollars(list.reduce((s, x) => s + cents(f(x) || 0), 0));
    return {
        Products: catalog.products.length,
        'Units in stock': catalog.products.filter(p => !p.bundle).reduce((s, p) => s + p.stock, 0),
        Staff: catalog.users.length,
        Customers: history.customers.length,
        Sales: history.orders.length,
        'Sales total': sum(history.orders, o => o.total),
        'Refunds total': sum(history.refunds, r => r.amount),
        'Owed by customers': sum(history.customers, c => c.accountBalance),
        'Store credit': sum(history.customers, c => c.storeCredit),
        'On gift cards': sum(history.giftCards, g => g.balance),
        'Last receipt': state.counters.receipt || 0,
        'Audit entries': history.auditLogs.length,
        'Audit chain': auditProblem(history.auditLogs)
    };
}

/** Reads a shop back out of the database, in the same shape as readStore(). */
async function readBack(client, storeId) {
    const { rows: [row] } = await client.query('SELECT state FROM stores WHERE id = $1', [storeId]);
    const lists = async spec => (await client.query(`SELECT doc FROM ${spec.table} WHERE store_id = $1 ORDER BY ord`, [storeId])).rows.map(r => r.doc);
    const copy = { state: row.state, catalog: {}, history: {} };
    for (const name of Object.keys(CATALOG)) copy.catalog[name] = await lists(CATALOG[name]);
    for (const name of Object.keys(HISTORY)) copy.history[name] = await lists(HISTORY[name]);
    return copy;
}

/** Every record, compared whole. Returns the first difference, or null. */
function difference(from, to) {
    if (encode(from.state) !== encode(to.state)) return 'settings';
    for (const [part, specs] of [['catalog', CATALOG], ['history', HISTORY]]) {
        for (const name of Object.keys(specs)) {
            const [a, b] = [from[part][name], to[part][name]];
            if (a.length !== b.length) return `${name}: ${a.length} in the file, ${b.length} in the database`;
            const at = a.findIndex((doc, i) => encode(doc, specs[name].exact) !== encode(b[i], specs[name].exact));
            if (at >= 0) return `${name} ${specs[name].id(a[at])}`;
        }
    }
    return null;
}

async function importAll(from, { check = false, log = console.log } = {}) {
    const registryFile = path.join(from, 'platform.json');
    const only = path.join(from, 'pos_database.json');
    const registry = fs.existsSync(registryFile) ? readJson(registryFile) : { operators: [], counters: {}, stores: [{ id: 'main', code: 'MAIN', name: 'Main store',
        status: 'active', plan: 'enterprise', paidUntil: null, trialEndsOn: null, monthlyFee: 0, owner: {}, file: path.basename(only), createdAt: new Date().toISOString(), payments: [] }] };
    const found = registry.stores.map(({ file, ...store }) => ({ store, file: path.resolve(from, file) }));
    const missing = found.filter(s => !fs.existsSync(s.file));
    if (missing.length) throw new Error(`Missing data file for ${missing.map(s => `${s.store.code} (${s.file})`).join(', ')}`);

    const undo = new Error('undo');
    const report = [];
    try {
        await storage.transaction(async client => {
            await client.query('SET LOCAL statement_timeout = 0');
            await client.query('LOCK TABLE stores IN EXCLUSIVE MODE');
            if ((await client.query('SELECT 1 FROM stores LIMIT 1')).rows.length) throw new Error('The database already has shops in it. Nothing was copied.');
            for (const { store, file } of found) {
                const contents = readStore(file);
                await insertStore(client, { store, ...contents });
                const copy = await readBack(client, store.id);
                const wrong = difference(contents, copy);
                if (wrong) throw new Error(`${store.code} did not copy exactly (${wrong}). Nothing was kept.`);
                report.push({ code: store.code, file: totals(contents), database: totals(copy) });
            }
            for (const op of registry.operators || []) await client.query('INSERT INTO operators (id, email, doc) VALUES ($1, $2, $3)', [op.id, op.email, encode(op)]);
            await client.query("SELECT setval('store_number', $1)", [Math.max(1, (registry.counters && registry.counters.store) || 0)]);
            if (check) throw undo;
        });
    } catch (err) {
        if (err !== undo) throw err;
    }
    report.forEach(r => {
        log(`\n${r.code}${' '.repeat(Math.max(1, 26 - r.code.length))}${'File'.padStart(16)}${'Database'.padStart(16)}`);
        Object.keys(r.file).forEach(k => log(`  ${k.padEnd(24)}${String(r.file[k]).padStart(16)}${String(r.database[k]).padStart(16)}`));
    });
    log(check ? `\nChecked ${report.length} shop(s): every record matches. Nothing was kept.` : `\nCopied ${report.length} shop(s): every record matches. The old files were not changed.`);
    return report;
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const at = args.indexOf('--from');
    storage.connect()
        .then(() => importAll(at >= 0 ? path.resolve(args[at + 1]) : DATA_DIR, { check: args.includes('--check') }))
        .then(() => storage.close(), async err => {
            console.error(err.message);
            await storage.close().catch(() => {});
            process.exit(1);
        });
}

module.exports = { importAll };
