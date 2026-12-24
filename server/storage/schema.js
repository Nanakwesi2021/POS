/*
 * Tables. Each record type has its own table, keyed by store. Every row keeps the whole record in
 * `doc` and, beside it, the few values it is looked up by, worked out here whenever it is saved.
 *
 * `doc` is json rather than jsonb on purpose: it keeps the exact text, and the audit log's hashes
 * depend on it. `ord` is the order records were added in; lists read newest first.
 */
const { cents } = require('../util');

const day = iso => (iso ? String(iso).slice(0, 10) : null);

/** Shifts that took money for a sale: usually one, more when a deposit is paid off later. */
const paidIn = o => [...new Set([o.shiftId, ...(o.payments || []).map(p => p.shiftId)].filter(Boolean))];
const lastPaidDay = o => (o.payments || []).map(p => day(p.at || o.soldAt)).sort().pop() || null;

// Short lists that nearly every request needs. Each server keeps them in memory and asks only for
// the rows that changed (`rev`), so a big catalog isn't read again for every sale.
const CATALOG = {
    products: { table: 'products', id: p => p.sku },
    promotions: { table: 'promotions', id: p => p.code },
    users: { table: 'users', id: u => u.id },
    branches: { table: 'branches', id: b => b.id },
    suppliers: { table: 'suppliers', id: s => s.id },
    apiKeys: { table: 'api_keys', id: k => k.id }
};

// Records that keep growing. Only the ones a request needs are read.
const HISTORY = {
    orders: { table: 'orders', id: o => o.id, columns: {
        tx_id: ['text', o => o.txId], receipt_no: ['text', o => o.receiptNo], sold_day: ['text', o => day(o.soldAt)],
        last_paid_day: ['text', lastPaidDay], status: ['text', o => o.status], branch_id: ['text', o => o.branchId || 'MAIN'],
        customer_id: ['text', o => o.customerId || null], shift_ids: ['text[]', paidIn], online: ['boolean', o => o.channel === 'online'],
        voided_by: ['text', o => o.voidedBy || null], voided_day: ['text', o => day(o.voidedAt)] } },
    refunds: { table: 'refunds', id: r => r.id, columns: {
        order_id: ['text', r => r.orderId], receipt_no: ['text', r => r.receiptNo], shift_id: ['text', r => r.shiftId || null],
        created_day: ['text', r => day(r.createdAt)], user_id: ['text', r => r.userId] } },
    shifts: { table: 'shifts', id: s => s.id, columns: {
        register_id: ['text', s => s.registerId], branch_id: ['text', s => s.branchId || 'MAIN'], status: ['text', s => s.status], opened_day: ['text', s => day(s.openedAt)] } },
    stockMovements: { table: 'stock_movements', id: m => m.id, columns: { sku: ['text', m => m.sku], day: ['text', m => day(m.at)] } },
    customers: { table: 'customers', id: c => c.id, columns: {
        phone: ['text', c => c.phone || null], email: ['text', c => (c.email || '').toLowerCase() || null], active: ['boolean', c => c.active !== false],
        search: ['text', c => [c.name, c.phone, c.email].filter(Boolean).join('\n').toLowerCase()],
        owes: ['bigint', c => cents(c.accountBalance || 0)], credit_limit: ['bigint', c => cents(c.creditLimit || 0)] } },
    customerLedger: { table: 'customer_ledger', id: e => e.id, columns: { customer_id: ['text', e => e.customerId] } },
    giftCards: { table: 'gift_cards', id: g => g.code, columns: {} },
    purchaseOrders: { table: 'purchase_orders', id: p => p.id, columns: { po_no: ['text', p => p.poNo], status: ['text', p => p.status] } },
    stockCounts: { table: 'stock_counts', id: c => c.id, columns: {} },
    transfers: { table: 'transfers', id: t => t.id, columns: { transfer_no: ['text', t => t.transferNo] } },
    alerts: { table: 'alerts', id: a => a.id, columns: { acknowledged: ['boolean', a => Boolean(a.acknowledged)] } },
    paymentIntents: { table: 'payment_intents', id: i => i.id, columns: {
        checkout_request_id: ['text', i => i.checkoutRequestId || null], status: ['text', i => i.status], settled_day: ['text', i => day(i.settledAt || i.createdAt)] } },
    // exact: the text must stay as it was hashed.
    auditLogs: { table: 'audit_logs', id: e => e.id, exact: true, columns: { seq: ['bigint', e => e.seq] } }
};

const INDEXES = [
    // The last line of defence against charging or numbering a sale twice.
    'CREATE UNIQUE INDEX orders_tx ON orders (store_id, tx_id)',
    'CREATE UNIQUE INDEX orders_receipt ON orders (store_id, receipt_no)',
    'CREATE INDEX orders_sold ON orders (store_id, sold_day)',
    'CREATE INDEX orders_paid ON orders (store_id, last_paid_day)',
    'CREATE INDEX orders_customer ON orders (store_id, customer_id) WHERE customer_id IS NOT NULL',
    'CREATE INDEX orders_shift ON orders USING gin (shift_ids)',
    'CREATE INDEX orders_online ON orders (store_id, status) WHERE online',
    'CREATE INDEX orders_deposits ON orders (store_id) WHERE status = \'layaway\'',
    'CREATE INDEX orders_voided ON orders (store_id, voided_by, voided_day) WHERE voided_by IS NOT NULL',
    'CREATE INDEX refunds_order ON refunds (store_id, order_id)',
    'CREATE INDEX refunds_shift ON refunds (store_id, shift_id)',
    'CREATE INDEX refunds_day ON refunds (store_id, created_day)',
    'CREATE INDEX shifts_open ON shifts (store_id, register_id) WHERE status = \'open\'',
    'CREATE INDEX stock_movements_sku ON stock_movements (store_id, sku, ord DESC)',
    'CREATE INDEX stock_movements_day ON stock_movements (store_id, day)',
    'CREATE INDEX customers_phone ON customers (store_id, phone)',
    'CREATE INDEX customers_email ON customers (store_id, email)',
    'CREATE INDEX customers_owing ON customers (store_id) WHERE owes > 0',
    'CREATE INDEX customer_ledger_customer ON customer_ledger (store_id, customer_id, ord DESC)',
    'CREATE INDEX alerts_open ON alerts (store_id, ord DESC) WHERE NOT acknowledged',
    'CREATE INDEX payment_intents_checkout ON payment_intents (store_id, checkout_request_id)',
    'CREATE INDEX payment_intents_day ON payment_intents (store_id, status, settled_day)',
    'CREATE UNIQUE INDEX audit_logs_seq ON audit_logs (store_id, seq)'
];

const COMMON = 'store_id text NOT NULL REFERENCES stores (id), id text NOT NULL, ord bigserial NOT NULL, doc json NOT NULL';

function createTables() {
    return [
        // doc: the hosting side of a store (plan, payments). state: its settings, counters and the end
        // of its audit chain. Whoever changes a store locks its row here first.
        `CREATE TABLE stores (id text PRIMARY KEY, code text NOT NULL UNIQUE, ord bigserial NOT NULL, doc json NOT NULL,
            state json NOT NULL, rev bigint NOT NULL DEFAULT 0, version bigint NOT NULL DEFAULT 0)`,
        'CREATE SEQUENCE store_number',
        'CREATE TABLE operators (id text PRIMARY KEY, email text NOT NULL UNIQUE, ord bigserial NOT NULL, doc json NOT NULL)',
        ...Object.values(CATALOG).map(t => `CREATE TABLE ${t.table} (${COMMON}, rev bigint NOT NULL, PRIMARY KEY (store_id, id))`),
        ...Object.values(CATALOG).map(t => `CREATE INDEX ${t.table}_rev ON ${t.table} (store_id, rev)`),
        ...Object.values(HISTORY).map(t => `CREATE TABLE ${t.table} (${COMMON}, ${Object.entries(t.columns)
            .map(([name, [type]]) => `${name} ${type}${type === 'text' ? ' COLLATE "C"' : ''}, `).join('')}PRIMARY KEY (store_id, id))`),
        ...Object.values(HISTORY).map(t => `CREATE INDEX ${t.table}_ord ON ${t.table} (store_id, ord DESC)`),
        ...INDEXES,
        // Shared between servers, so running several doesn't give anyone extra guesses or a second use.
        `CREATE TABLE sign_in_limits (key text PRIMARY KEY, failures int NOT NULL, first_at bigint NOT NULL,
            locked_until bigint NOT NULL, locks int NOT NULL)`,
        'CREATE TABLE known_clients (store_id text NOT NULL, client text NOT NULL, seen_day text NOT NULL, PRIMARY KEY (store_id, client))',
        'CREATE TABLE used_approvals (id text PRIMARY KEY, expires_at bigint NOT NULL)'
    ];
}

// Applied once each, in order. Never edit one that has shipped: add the next.
const MIGRATIONS = [createTables()];

module.exports = { CATALOG, HISTORY, MIGRATIONS };
