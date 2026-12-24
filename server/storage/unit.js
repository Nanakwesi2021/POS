/*
 * One unit of work: the records of one store that a request reads and changes.
 *
 * Business code changes plain objects. When the unit is saved, whatever differs from what was read
 * is written, all in the transaction the unit was opened in.
 */
const { CATALOG, HISTORY } = require('./schema');

const CACHED_STORES = 500;
const ROWS_PER_STATEMENT = 500;

// ---- text PostgreSQL can read back ----

const BAD_TEXT = /\\u(?:0000|d[89a-f][0-9a-f]{2})/i;
const fix = v => (typeof v === 'string' ? v.replaceAll('\u0000', '').toWellFormed()
    : Array.isArray(v) ? v.map(fix)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [fix(k), fix(x)])) : v);

/** JSON text for a record. Half characters and NULs would make a row unreadable to a report. */
function encode(doc, exact = false) {
    const text = JSON.stringify(doc);
    return !exact && BAD_TEXT.test(text) ? JSON.stringify(fix(doc)) : text;
}

// ---- writing rows ----

async function insertRows(client, table, columns, rows, { update = false } = {}) {
    const names = Object.keys(columns);
    for (let at = 0; at < rows.length; at += ROWS_PER_STATEMENT) {
        const part = rows.slice(at, at + ROWS_PER_STATEMENT);
        const params = [];
        const values = part.map(row => `(${names.map(n => { params.push(row[n]); return `$${params.length}::${columns[n]}`; }).join(', ')})`);
        const conflict = update ? ` ON CONFLICT (store_id, id) DO UPDATE SET ${names.filter(n => n !== 'store_id' && n !== 'id').map(n => `${n} = excluded.${n}`).join(', ')}` : '';
        await client.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES ${values.join(', ')}${conflict}`, params);
    }
}

const historyColumns = spec => ({ store_id: 'text', id: 'text', doc: 'json', ...Object.fromEntries(Object.entries(spec.columns).map(([n, [type]]) => [n, type])) });
const CATALOG_COLUMNS = { store_id: 'text', id: 'text', doc: 'json', rev: 'bigint' };

function historyRow(spec, storeId, doc, text = encode(doc, spec.exact)) {
    const row = { store_id: storeId, id: spec.id(doc), doc: text };
    for (const [name, [, value]] of Object.entries(spec.columns)) {
        const v = value(doc);
        row[name] = typeof v === 'string' ? fix(v) : v;
    }
    return row;
}

// ---- the catalog, kept in memory ----

const cache = new Map(); // store id -> { rev, lists: { products: [{ id, doc }], ... } }, least recently used first

function remember(storeId, entry) {
    const old = cache.get(storeId);
    // Requests overlap, so an older view can finish loading after a newer one.
    if (old && old.rev > entry.rev) return;
    cache.delete(storeId);
    cache.set(storeId, entry);
    if (cache.size > CACHED_STORES) cache.delete(cache.keys().next().value);
}

/** Puts changed records in place and new ones at the end. Never alters the lists it was given. */
function merge(lists, changes) {
    const next = { ...lists };
    for (const [name, docs] of Object.entries(changes)) {
        if (!docs.length) continue;
        const list = [...(lists[name] || [])];
        const at = new Map(list.map((r, i) => [r.id, i]));
        docs.forEach(r => { if (at.has(r.id)) list[at.get(r.id)] = r; else { at.set(r.id, list.length); list.push(r); } });
        next[name] = list;
    }
    return next;
}

async function loadCatalog(client, storeId, rev) {
    const known = cache.get(storeId);
    if (known && known.rev === rev) {
        remember(storeId, known);
        return known.lists;
    }
    // A higher number than the store's own means the database was restored: start again.
    const from = known && known.rev < rev ? known.rev : -1;
    const sql = Object.entries(CATALOG).map(([name, t]) => `SELECT '${name}' AS list, id, ord, doc FROM ${t.table} WHERE store_id = $1 AND rev > $2`).join(' UNION ALL ');
    const { rows } = await client.query(`${sql} ORDER BY ord`, [storeId, from]);
    const changes = Object.fromEntries(Object.keys(CATALOG).map(name => [name, []]));
    rows.forEach(r => changes[r.list].push({ id: r.id, doc: r.doc }));
    const base = from >= 0 ? known.lists : Object.fromEntries(Object.keys(CATALOG).map(name => [name, []]));
    const lists = merge(base, changes);
    if (known && known.rev > rev) cache.delete(storeId);
    remember(storeId, { rev, lists });
    return lists;
}

/** One catalog list. Other requests share the cached records, so a write works on its own copies. */
class CatalogList {
    constructor(shared, write) {
        this.shared = shared;
        this.write = write;
        this.copies = new Map(); // index -> { doc, before }
        this.list = null;
    }

    copy(i) {
        let c = this.copies.get(i);
        if (!c) {
            const before = JSON.stringify(this.shared[i].doc);
            this.copies.set(i, c = { doc: JSON.parse(before), before });
        }
        return c.doc;
    }

    all() {
        if (!this.list) this.list = this.shared.map((r, i) => (this.write ? this.copy(i) : r.doc));
        return this.list;
    }

    /** Like all().find(), but copies only the record it returns. */
    find(test) {
        if (this.list) return this.list.find(test);
        const i = this.shared.findIndex((r, n) => test(this.copies.has(n) ? this.copies.get(n).doc : r.doc));
        if (i < 0) return undefined;
        return this.write ? this.copy(i) : this.shared[i].doc;
    }

    changed(id) {
        const out = [];
        for (const { doc, before } of this.copies.values()) if (JSON.stringify(doc) !== before) out.push({ id: id(doc), doc });
        // Anything that isn't a copy was added in this unit.
        if (this.list && this.list.length > this.shared.length) {
            const known = new Set([...this.copies.values()].map(c => c.doc));
            this.list.forEach(doc => { if (!known.has(doc)) out.push({ id: id(doc), doc }); });
        }
        return out;
    }
}

/** One growing table. Queries see what this unit has changed so far. */
class HistoryTable {
    constructor(unit, name) {
        this.unit = unit;
        this.spec = HISTORY[name];
        this.docs = new Map(); // id -> { doc, before }; before is null until the record is first saved
    }

    add(doc) {
        if (!this.unit.write) throw new Error(`${this.spec.table} can't be added to in a read`);
        this.docs.set(this.spec.id(doc), { doc, before: null });
        return doc;
    }

    /** Runs SQL. `?` stands for each parameter, and $1 is always this store. */
    async sql(text, params = []) {
        await this.save();
        let n = 1;
        return (await this.unit.client.query(text.replace(/\?/g, () => `$${++n}`), [this.unit.storeId, ...params])).rows;
    }

    /** Records matching a condition, newest first. */
    async where(condition = 'true', params = [], { limit = null, oldestFirst = false } = {}) {
        const rows = await this.sql(`SELECT id, doc::text AS text FROM ${this.spec.table} WHERE store_id = $1 AND (${condition})
            ORDER BY ord ${oldestFirst ? 'ASC' : 'DESC'}${limit === null ? '' : ` LIMIT ${Math.trunc(limit)}`}`, params);
        return rows.map(r => {
            if (!this.unit.write) return JSON.parse(r.text);
            let known = this.docs.get(r.id);
            if (!known) this.docs.set(r.id, known = { doc: JSON.parse(r.text), before: r.text });
            return known.doc;
        });
    }

    async first(condition, params = []) {
        return (await this.where(condition, params))[0] || null;
    }

    async get(id) {
        if (id === undefined || id === null) return null;
        const known = this.docs.get(String(id));
        return known ? known.doc : this.first('id = ?', [String(id)]);
    }

    /** Every matching record, a page at a time, for exports and checks too big to hold at once. */
    async *pages(condition = 'true', params = [], { size = 2000, oldestFirst = false } = {}) {
        let last = null;
        for (;;) {
            const rows = await this.sql(`SELECT ord, doc FROM ${this.spec.table} WHERE store_id = $1 AND (${condition})
                ${last === null ? '' : `AND ord ${oldestFirst ? '>' : '<'} ?`} ORDER BY ord ${oldestFirst ? 'ASC' : 'DESC'} LIMIT ${size}`, last === null ? params : [...params, last]);
            if (rows.length) yield rows.map(r => r.doc);
            if (rows.length < size) return;
            last = rows[rows.length - 1].ord;
        }
    }

    async count(condition = 'true', params = []) {
        return Number((await this.sql(`SELECT count(*) AS n FROM ${this.spec.table} WHERE store_id = $1 AND (${condition})`, params))[0].n);
    }

    async save() {
        if (!this.unit.write) return;
        const added = [];
        const changed = [];
        for (const entry of this.docs.values()) {
            const text = encode(entry.doc, this.spec.exact);
            if (text === entry.before) continue;
            (entry.before === null ? added : changed).push(historyRow(this.spec, this.unit.storeId, entry.doc, text));
            entry.before = text;
        }
        if (added.length || changed.length) this.unit.wrote = true;
        const columns = historyColumns(this.spec);
        if (added.length) await insertRows(this.unit.client, this.spec.table, columns, added);
        if (changed.length) await insertRows(this.unit.client, this.spec.table, columns, changed, { update: true });
    }
}

class Unit {
    static async open(client, storeId, write) {
        const { rows: [row] } = await client.query(`SELECT doc, state, rev, version FROM stores WHERE id = $1${write ? ' FOR UPDATE' : ''}`, [storeId]);
        if (!row) return null;
        const unit = new Unit(client, storeId, write, row);
        unit.lists = await loadCatalog(client, storeId, unit.rev);
        const { PosDatabase } = require('../db');
        unit.db = new PosDatabase(unit);
        return unit;
    }

    constructor(client, storeId, write, row) {
        this.client = client;
        this.storeId = storeId;
        this.write = write;
        this.store = row.doc;
        this.state = row.state;
        this.stateBefore = JSON.stringify(row.state);
        this.rev = Number(row.rev);
        this.version = Number(row.version);
        this.tables = {};
        this.catalog = {};
        this.newLists = null;
        this.wrote = false;
    }

    table(name) {
        return this.tables[name] || (this.tables[name] = new HistoryTable(this, name));
    }

    list(name) {
        return this.catalog[name] || (this.catalog[name] = new CatalogList(this.lists[name], this.write));
    }

    async save() {
        for (const table of Object.values(this.tables)) await table.save();
        const changes = {};
        let rev = this.rev;
        for (const [name, list] of Object.entries(this.catalog)) {
            const spec = CATALOG[name];
            const changed = list.changed(spec.id);
            if (!changed.length) continue;
            rev = this.rev + 1;
            // The cache must hold what the database holds, so copy from the text that is written.
            changes[name] = changed.map(({ id, doc }) => ({ id, text: encode(doc) }));
            await insertRows(this.client, spec.table, CATALOG_COLUMNS, changes[name].map(c => ({ store_id: this.storeId, id: c.id, doc: c.text, rev })), { update: true });
            changes[name] = changes[name].map(c => ({ id: c.id, doc: JSON.parse(c.text) }));
        }
        const state = encode(this.state);
        if (rev !== this.rev || state !== this.stateBefore || this.wrote) {
            await this.client.query('UPDATE stores SET state = $2, rev = $3, version = version + 1 WHERE id = $1', [this.storeId, state, rev]);
        }
        if (rev !== this.rev) this.newLists = { rev, lists: merge(this.lists, changes) };
    }

    /** Called once the transaction is on disk. */
    saved() {
        if (this.newLists) remember(this.storeId, this.newLists);
    }
}

/** Writes a whole new store: used for a first start, a new customer and the import. */
async function insertStore(client, { store, state, catalog, history = {} }) {
    await client.query('INSERT INTO stores (id, code, doc, state, rev, version) VALUES ($1, $2, $3, $4, 1, 1)', [store.id, store.code, encode(store), encode(state)]);
    for (const [name, docs] of Object.entries(catalog)) {
        await insertRows(client, CATALOG[name].table, CATALOG_COLUMNS, docs.map(doc => ({ store_id: store.id, id: CATALOG[name].id(doc), doc: encode(doc), rev: 1 })));
    }
    for (const [name, docs] of Object.entries(history)) {
        const spec = HISTORY[name];
        for (let at = 0; at < docs.length; at += ROWS_PER_STATEMENT) {
            await insertRows(client, spec.table, historyColumns(spec), docs.slice(at, at + ROWS_PER_STATEMENT).map(doc => historyRow(spec, store.id, doc)));
        }
    }
}

const forgetCache = () => cache.clear();

module.exports = { Unit, insertStore, encode, forgetCache };
