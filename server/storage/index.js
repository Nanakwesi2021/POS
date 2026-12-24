/*
 * The connection to PostgreSQL, and units of work on one store.
 *
 *   withStore(id, 'write', async db => { ... })   one all-or-nothing change to one store
 *   withStore(id, 'read',  async db => { ... })   a steady view of it, blocking nobody
 *
 * A write locks its store's row until it is saved, so two registers of one shop take turns and
 * other shops are never held up. If fn throws, nothing it did is kept.
 */
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const { Pool, Client } = require('pg');
const { DATA_DIR } = require('../security');
const { HttpError } = require('../errors');
const { MIGRATIONS } = require('./schema');
const { startLocal } = require('./local-postgres');
const { Unit } = require('./unit');

const POOL_SIZE = Number(process.env.OMNIPOS_DB_CONNECTIONS) || 20;
const READS_PER_STORE = 4;
const MIGRATION_LOCK = 7362001;
const RUNNING_LOCK = 7362002;
const EVENTS = 'omnipos_events';

let pool = null;   // units of work
let side = null;   // short statements that must work while a unit is open, so they can't wait on it
let local = null;  // the database this process runs for itself, if any
let connection = null;
let presence = null;
let closing = false;
let onEvent = () => {};
const inside = new AsyncLocalStorage();

function settings() {
    if (!process.env.DATABASE_URL) return null;
    return { connectionString: process.env.DATABASE_URL, ...(process.env.DATABASE_SSL === 'no-verify' ? { ssl: { rejectUnauthorized: false } } : {}) };
}

/** Connects, starting the local database if no DATABASE_URL is set, and brings the tables up to date. */
async function connect({ durable = true } = {}) {
    if (pool) return;
    closing = false;
    connection = settings();
    if (!connection) {
        local = await startLocal(path.join(DATA_DIR, 'postgres'), { durable });
        connection = local.connection;
    }
    const make = (max, extra = {}) => {
        const p = new Pool({ ...connection, max, connectionTimeoutMillis: 15000, idleTimeoutMillis: 60000, application_name: 'omnipos', ...extra });
        p.on('error', err => console.error('Database connection lost:', err.message));
        return p;
    };
    pool = make(POOL_SIZE, { statement_timeout: 120000, lock_timeout: 15000, idle_in_transaction_session_timeout: 60000 });
    side = make(3, { statement_timeout: 15000 });
    try {
        await migrate();
    } catch (err) {
        await close();
        throw err;
    }
}

async function migrate() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
        await client.query('CREATE TABLE IF NOT EXISTS schema_version (version int NOT NULL)');
        const have = (await client.query('SELECT coalesce(max(version), 0) AS v FROM schema_version')).rows[0].v;
        if (have > MIGRATIONS.length) throw new Error('This database was made by a newer OmniPOS. Update this copy before using it.');
        for (let v = have; v < MIGRATIONS.length; v++) {
            for (const statement of MIGRATIONS[v]) await client.query(statement);
            await client.query('INSERT INTO schema_version VALUES ($1)', [v + 1]);
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Holds a connection for as long as the server runs: it hears about changes made through other
 * servers, and its lock tells manage.js that a restore isn't safe right now.
 */
async function listen(handler) {
    onEvent = handler;
    const client = new Client({ ...connection, application_name: 'omnipos-events' });
    let retried = false;
    const again = () => {
        if (retried || closing) return;
        retried = true;
        client.end().catch(() => {});
        setTimeout(() => { if (!closing) listen(handler).catch(() => {}); }, 2000).unref();
    };
    client.on('error', again);
    client.on('end', again);
    client.on('notification', m => { try { onEvent(JSON.parse(m.payload)); } catch (err) { console.error('Bad live update:', err.message); } });
    try {
        await client.connect();
        await client.query('SELECT pg_advisory_lock_shared($1)', [RUNNING_LOCK]);
        await client.query(`LISTEN ${EVENTS}`);
    } catch (err) {
        again();
        throw err;
    }
    presence = client;
}

/** Tells every server about a change. Sent after the change is saved, never inside a sale. */
function notify(event) {
    if (closing || !side) return Promise.resolve();
    return side.query('SELECT pg_notify($1, $2)', [EVENTS, JSON.stringify(event)]).catch(err => console.error('Live update not sent:', err.message));
}

async function close({ stopLocal = true } = {}) {
    closing = true;
    if (presence) {
        await presence.query('SELECT pg_advisory_unlock_shared($1)', [RUNNING_LOCK]).catch(() => {});
        await presence.end().catch(() => {});
    }
    // A backup command may have started the database that a server is using by now.
    const inUse = local && local.started && side && await side.query('SELECT pg_try_advisory_lock($1) AS free', [RUNNING_LOCK]).then(r => !r.rows[0].free, () => false);
    if (pool) await pool.end();
    if (side) await side.end();
    if (local && local.started && stopLocal && !inUse) await local.stop().catch(err => console.error(err.message));
    pool = side = local = presence = null;
}

// ---- taking turns ----

// Requests for one store queue here before they take a connection, so a busy store waits for itself
// instead of using up the connections that other stores need.
const lanes = new Map(); // "mode:store" -> { free, waiting }

async function inLane(key, width, fn) {
    let lane = lanes.get(key);
    if (!lane) lanes.set(key, lane = { free: width, waiting: [] });
    if (lane.free > 0) lane.free--;
    else await new Promise(resolve => lane.waiting.push(resolve));
    try {
        return await fn();
    } finally {
        const next = lane.waiting.shift();
        if (next) next();
        else if (++lane.free === width) lanes.delete(key);
    }
}

/** Database trouble as something a register can show. Anything unexpected stays a 500. */
function friendly(err) {
    if (err instanceof HttpError) return err;
    const code = err && err.code;
    if (code === '55P03' || code === '57014') return Object.assign(new HttpError(503, 'The shop is very busy. Try again.'), { cause: err });
    if (/^(08|57P0|53)/.test(code || '') || (err && ['connect', 'read', 'write'].includes(err.syscall) && !(err instanceof HttpError)) || /^(Connection terminated|timeout exceeded when trying to connect|Client has encountered a connection error)/i.test((err && err.message) || '')) {
        console.error('Database unavailable:', err.message);
        return Object.assign(new HttpError(503, 'The database can\'t be reached. Try again: a sale sent twice is only recorded once.', { code: 'DATABASE_DOWN' }), { cause: err });
    }
    return err;
}

/** Runs fn(client) in one transaction. */
async function transaction(fn, begin = 'BEGIN') {
    let client;
    try {
        client = await pool.connect();
    } catch (err) {
        throw friendly(err);
    }
    let broken;
    try {
        await client.query(begin);
        const result = await fn(client);
        // After a failed statement COMMIT undoes everything without raising an error.
        if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('The change was not saved');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(e => { broken = e; });
        throw friendly(err);
    } finally {
        client.release(broken);
    }
}

/**
 * Runs fn(db, store) on one store. store is the hosting record; both are null if there is no such store.
 * An error marked `keep` (see keep()) is still thrown, but what was recorded before it is saved.
 */
function withStore(storeId, mode, fn) {
    // A unit inside a unit would wait for itself.
    if (inside.getStore()) return Promise.reject(new Error('withStore can\'t be used inside another withStore'));
    const write = mode === 'write';
    return inLane(`${mode}:${storeId}`, write ? 1 : READS_PER_STORE, async () => {
        let unit = null;
        let kept = null;
        const result = await transaction(async client => {
            unit = await Unit.open(client, storeId, write);
            if (!unit) return fn(null, null);
            let value;
            try {
                value = await inside.run(true, () => fn(unit.db, unit.store));
            } catch (err) {
                if (!err.keep) throw err;
                kept = err;
            }
            if (write) await unit.save();
            return value;
        }, write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        if (unit) unit.saved();
        if (kept) throw kept;
        return result;
    });
}

/** Marks an error so that what was recorded before it (a failed sign-in, say) is kept. */
const keep = err => Object.assign(err, { keep: true });

/** One statement outside any unit of work. */
async function query(sql, params) {
    try {
        return await side.query(sql, params);
    } catch (err) {
        throw friendly(err);
    }
}

const connectionInfo = () => connection;
const isLocal = () => Boolean(local);

module.exports = { connect, close, listen, notify, withStore, transaction, query, keep, connectionInfo, isLocal, RUNNING_LOCK };
