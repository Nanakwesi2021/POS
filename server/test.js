const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Run against a throwaway data directory so tests never touch the real database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipos-test-'));
process.env.OMNIPOS_DATA_DIR = tmpDir;
process.env.OMNIPOS_BACKUPS = '0';
delete process.env.DATABASE_URL;
delete process.env.OMNIPOS_DB_FILE;
process.env.OMNIPOS_ALLOW_LOCAL_WEBHOOKS = '1'; // the test receiver is on this machine

const { server, start, stop } = require('./server');
const storage = require('./storage');
const stores = require('./stores');
const backups = require('./backup');

/** Runs fn on the main store, saved together. */
const inMain = fn => storage.withStore('main', 'write', fn);
/** Any method of the main store, each call saved on its own: await db.getProductBySku('CMS-005'). */
const db = new Proxy({}, { get: (_, method) => (...args) => inMain(d => d[method](...args)) });
/** Everything a table holds, as text. */
const rawText = async sql => JSON.stringify((await storage.query(sql)).rows);

let PORT;

function request(method, urlPath, { body, token, raw, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: PORT, path: urlPath, method, agent: false, headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(body || raw ? { 'Content-Type': 'application/json' } : {}),
                ...headers
            }
        }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch { /* not JSON */ }
                resolve({ status: res.statusCode, data: json, text: data, headers: res.headers });
            });
        });
        req.on('error', reject);
        if (raw !== undefined) req.write(raw);
        else if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const ctx = {};

/** Signs in with a seeded PIN and completes the forced PIN change. */
async function signIn(pin, newPin) {
    const login = await request('POST', '/api/v1/auth/login', { body: { pin, storeCode: 'MAIN' } });
    assert.equal(login.status, 200, `login ${pin}: ${JSON.stringify(login.data)}`);
    if (!login.data.mustChangePin) return login.data.token;
    const changed = await request('POST', '/api/v1/auth/change-pin', { token: login.data.token, body: { currentPin: pin, newPin } });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    return changed.data.token;
}

async function saleBody(txId, lines, extra = {}) {
    const q = await db.quote(lines, extra.discountCode);
    return {
        txId, registerId: 'REG-01', items: lines,
        subtotal: q.subtotal, discount: q.discount, tax: q.tax, total: q.total,
        paymentDetails: [{ method: 'Cash', amount: q.total }],
        ...extra
    };
}

// ---------------------------------------------------------------- security basics

test('health is public', async () => {
    const r = await request('GET', '/api/v1/health');
    assert.equal(r.status, 200);
});

test('protected routes reject anonymous requests', async () => {
    for (const [m, p] of [['GET', '/api/v1/products'], ['POST', '/api/v1/orders'], ['GET', '/api/v1/orders'],
        ['POST', '/api/v1/sync/batch'], ['GET', '/api/v1/audit'], ['GET', '/api/v1/staff'], ['GET', '/api/v1/events'],
        ['POST', '/api/v1/shifts/open'], ['GET', '/api/v1/reports/summary']]) {
        const r = await request(m, p, { body: m === 'POST' ? {} : undefined });
        assert.equal(r.status, 401, `${m} ${p} should be 401, got ${r.status}`);
    }
});

test('forged token is rejected', async () => {
    const forged = Buffer.from(JSON.stringify({ sub: 'EMP-901', role: 'Admin', ver: 0, exp: Date.now() + 1e6 })).toString('base64url') + '.AAAA';
    assert.equal((await request('GET', '/api/v1/orders', { token: forged })).status, 401);
});

test('seeded accounts must change their PIN before doing anything', async () => {
    const login = await request('POST', '/api/v1/auth/login', { body: { pin: '1234' } });
    assert.equal(login.status, 200);
    assert.equal(login.data.mustChangePin, true);
    assert.equal(login.data.user.pinHash, undefined);
    const blocked = await request('GET', '/api/v1/products', { token: login.data.token });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, 'PIN_CHANGE_REQUIRED');
});

test('weak and duplicate PINs are refused', async () => {
    const login = await request('POST', '/api/v1/auth/login', { body: { pin: '1234' } });
    for (const weak of ['1111', '4567', '9876', '12']) {
        const r = await request('POST', '/api/v1/auth/change-pin', { token: login.data.token, body: { currentPin: '1234', newPin: weak } });
        assert.equal(r.status, 400, `${weak} should be refused`);
    }
    const dup = await request('POST', '/api/v1/auth/change-pin', { token: login.data.token, body: { currentPin: '1234', newPin: '2468' } });
    assert.equal(dup.status, 409, 'a PIN used by another active user must be refused');
});

test('PIN change issues a working token and kills the old one', async () => {
    const login = await request('POST', '/api/v1/auth/login', { body: { pin: '1234' } });
    ctx.admin = await signIn('1234', '7391');
    assert.equal((await request('GET', '/api/v1/products', { token: login.data.token })).status, 401, 'old token revoked');
    assert.equal((await request('GET', '/api/v1/products', { token: ctx.admin })).status, 200);
    ctx.manager = await signIn('2468', '8152');
    ctx.cashier = await signIn('5678', '6047');
});

test('stored database holds hashes, not plaintext credentials', async () => {
    const stored = await rawText('SELECT doc FROM users');
    assert.ok(!/"pin"\s*:/.test(stored));
    assert.ok(stored.includes('scrypt$'));
});

test('role checks: cashier cannot manage catalog, staff or reports', async () => {
    assert.equal((await request('PUT', '/api/v1/products/CMP-001', { token: ctx.cashier, body: { price: 1 } })).status, 403);
    assert.equal((await request('GET', '/api/v1/orders', { token: ctx.cashier })).status, 403);
    assert.equal((await request('POST', '/api/v1/staff', { token: ctx.cashier, body: {} })).status, 403);
    assert.equal((await request('GET', '/api/v1/reports/summary', { token: ctx.cashier })).status, 403);
    assert.equal((await request('POST', '/api/v1/staff', { token: ctx.manager, body: {} })).status, 403, 'manager cannot create staff');
});

// ---------------------------------------------------------------- shifts and sales

test('sales need an open shift', async () => {
    const r = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await saleBody('TX-NOSHIFT', [{ sku: 'CMS-005', qty: 1 }]) });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'NO_OPEN_SHIFT');
});

test('open a shift with a float; a second open is refused', async () => {
    const r = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'REG-01', openingFloat: 100 } });
    assert.equal(r.status, 201);
    ctx.shiftId = r.data.shift.id;
    assert.equal((await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'REG-01', openingFloat: 50 } })).status, 409);
});

test('quote prices the cart from the catalog, with promo and tax', async () => {
    const r = await request('POST', '/api/v1/orders/quote', { token: ctx.cashier, body: { items: [{ sku: 'CMS-005', qty: 2 }], discountCode: 'SAVE10' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.quote.subtotal, 68);
    assert.equal(r.data.quote.discount, 6.8);
    assert.equal(r.data.quote.tax, 5.2); // 8.5% of 61.20
    assert.equal(r.data.quote.total, 66.4);
});

test('unknown promo codes are refused', async () => {
    const r = await request('POST', '/api/v1/promotions/validate', { token: ctx.cashier, body: { items: [{ sku: 'CMS-005', qty: 1 }], code: 'FREE100' } });
    assert.equal(r.status, 404);
});

test('a live sale with a tampered price is refused', async () => {
    const body = await saleBody('TX-CHEAT', [{ sku: 'SW4-004', qty: 1 }]);
    body.subtotal = 1; body.tax = 0.09; body.total = 1.09; body.paymentDetails = [{ method: 'Cash', amount: 1.09 }];
    const r = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'PRICE_MISMATCH');
});

test('sale gets a sequential receipt number, deducts stock, returns change, and is idempotent', async () => {
    const before = (await db.getProductBySku('CMS-005')).stock;
    const body = await saleBody('TX-1', [{ sku: 'CMS-005', qty: 2 }]);
    body.paymentDetails = [{ method: 'Cash', amount: 100 }];
    const first = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.order.receiptNo, 'R-000001');
    assert.equal(first.data.order.change, 26.22);
    assert.equal((await db.getProductBySku('CMS-005')).stock, before - 2);
    const replay = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);
    assert.equal((await db.getProductBySku('CMS-005')).stock, before - 2);
    ctx.saleReceipt = first.data.order.receiptNo;
});

test('payments must cover the total and only cash may exceed it', async () => {
    const short = await saleBody('TX-SHORT', [{ sku: 'CMS-005', qty: 1 }]);
    short.paymentDetails = [{ method: 'Card', amount: 1 }];
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, body: short })).status, 400);
    const over = await saleBody('TX-OVERCARD', [{ sku: 'CMS-005', qty: 1 }]);
    over.paymentDetails = [{ method: 'Card', amount: 500 }];
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, body: over })).status, 400);
});

test('offline sync keeps sales with old prices but flags them, and rejects bad records', async () => {
    const stale = await saleBody('TX-OFF-1', [{ sku: 'BTS-006', qty: 1 }]);
    stale.subtotal = 100; stale.tax = 8.5; stale.total = 108.5; stale.paymentDetails = [{ method: 'Card', amount: 108.5 }];
    const r = await request('POST', '/api/v1/sync/batch', { token: ctx.cashier, body: { transactions: [stale, null, { txId: 'X', items: 'nope' }] } });
    assert.equal(r.status, 200);
    assert.equal(r.data.processedCount, 1);
    assert.equal(r.data.rejected.length, 2);
    assert.equal(r.data.results[0].flagged, true);
});

test('cash pay-out needs manager approval; pay-in does not', async () => {
    const payIn = await request('POST', `/api/v1/shifts/${ctx.shiftId}/cash`, { token: ctx.cashier, body: { type: 'in', amount: 20, reason: 'Change top-up' } });
    assert.equal(payIn.status, 201);
    const noApproval = await request('POST', `/api/v1/shifts/${ctx.shiftId}/cash`, { token: ctx.cashier, body: { type: 'out', amount: 10, reason: 'Milk' } });
    assert.equal(noApproval.status, 403);
    assert.equal(noApproval.data.code, 'APPROVAL_REQUIRED');
    const approval = await request('POST', '/api/v1/auth/verify-pin', { token: ctx.cashier, body: { pin: '8152', requiredRole: 'Manager', actionLabel: 'Pay out' } });
    assert.equal(approval.status, 200);
    const withApproval = await request('POST', `/api/v1/shifts/${ctx.shiftId}/cash`, {
        token: ctx.cashier, headers: { 'X-Approval-Token': approval.data.approvalToken }, body: { type: 'out', amount: 10, reason: 'Milk' }
    });
    assert.equal(withApproval.status, 201);
});

// ---------------------------------------------------------------- refunds

test('refund needs manager approval, restocks, and cannot exceed what was sold', async () => {
    const before = (await db.getProductBySku('CMS-005')).stock;
    const noApproval = await request('POST', `/api/v1/orders/${ctx.saleReceipt}/refund`, { token: ctx.cashier, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'Chipped', method: 'Cash' } });
    assert.equal(noApproval.status, 403);
    const ok = await request('POST', `/api/v1/orders/${ctx.saleReceipt}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'Chipped', method: 'Cash' } });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.refund.amount, 36.89); // 34 + 8.5% tax
    assert.equal(ok.data.order.status, 'partially_refunded');
    assert.equal((await db.getProductBySku('CMS-005')).stock, before + 1);
    const tooMany = await request('POST', `/api/v1/orders/${ctx.saleReceipt}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 2 }], reason: 'x', method: 'Cash' } });
    assert.equal(tooMany.status, 409);
});

// ---------------------------------------------------------------- shift close and reports

test('X report shows expected cash; close records the variance', async () => {
    const x = await request('GET', `/api/v1/shifts/${ctx.shiftId}/report`, { token: ctx.cashier });
    assert.equal(x.status, 200);
    // float 100 + cash sale 73.78 + in 20 - out 10 - refund 36.89 = 146.89
    assert.equal(x.data.report.cash.expected, 146.89);
    const z = await request('POST', `/api/v1/shifts/${ctx.shiftId}/close`, { token: ctx.cashier, body: { countedCash: 145 } });
    assert.equal(z.status, 200);
    assert.equal(z.data.report.cash.variance, -1.89);
    assert.equal((await request('POST', `/api/v1/shifts/${ctx.shiftId}/close`, { token: ctx.cashier, body: { countedCash: 1 } })).status, 409);
});

test('sales summary reports totals, methods, cashiers and top products', async () => {
    const r = await request('GET', '/api/v1/reports/summary', { token: ctx.manager });
    assert.equal(r.status, 200);
    const s = r.data.summary;
    assert.equal(s.salesCount, 2);
    assert.equal(s.refundsCount, 1);
    assert.equal(s.flaggedSales, 1);
    assert.ok(s.byMethod.Cash > 0 && s.byMethod.Card > 0);
    assert.equal(s.topProducts[0].sku, 'BTS-006');
    assert.equal(s.byCashier[0].cashierId, 'EMP-903');
});

// ---------------------------------------------------------------- inventory

test('stock changes need a reason and are recorded', async () => {
    assert.equal((await request('POST', '/api/v1/products/LBC-002/adjust', { token: ctx.manager, body: { delta: 5, reason: 'because' } })).status, 400);
    const r = await request('POST', '/api/v1/products/LBC-002/adjust', { token: ctx.manager, body: { delta: 5, reason: 'received', note: 'PO-1' } });
    assert.equal(r.status, 200);
    const movements = await request('GET', '/api/v1/stock-movements?sku=LBC-002', { token: ctx.manager });
    assert.equal(movements.data.movements[0].reason, 'received');
    assert.equal((await request('POST', '/api/v1/products/LBC-002/adjust', { token: ctx.manager, body: { delta: -10000, reason: 'count' } })).status, 409);
});

test('managers can create products; duplicate SKUs are refused', async () => {
    const r = await request('POST', '/api/v1/products', { token: ctx.manager, body: { sku: 'TST-100', name: 'Test item', price: 9.99, stock: 3, category: 'Test' } });
    assert.equal(r.status, 201);
    assert.equal((await request('POST', '/api/v1/products', { token: ctx.manager, body: { sku: 'TST-100', name: 'Again', price: 1 } })).status, 409);
});

// ---------------------------------------------------------------- staff

test('admin creates staff; deactivation signs them out immediately', async () => {
    const created = await request('POST', '/api/v1/staff', { token: ctx.admin, body: { name: 'Temp Clerk', role: 'Cashier', pin: '3920' } });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const temp = await signIn('3920', '4813');
    assert.equal((await request('GET', '/api/v1/products', { token: temp })).status, 200);
    await request('PUT', `/api/v1/staff/${created.data.user.id}`, { token: ctx.admin, body: { status: 'Inactive' } });
    assert.equal((await request('GET', '/api/v1/products', { token: temp })).status, 401);
});

test('the last active admin cannot be demoted', async () => {
    const r = await request('PUT', '/api/v1/staff/EMP-901', { token: ctx.admin, body: { role: 'Cashier' } });
    assert.equal(r.status, 409);
});

// ---------------------------------------------------------------- round 3: customers and tenders

const REG2 = 'REG-02';
async function sale2(txId, lines, payments, extra = {}) {
    const q = await db.quote(lines, extra.discountCode);
    return {
        txId, registerId: REG2, items: lines, subtotal: q.subtotal, discount: q.discount, tax: q.tax, total: q.total,
        paymentDetails: typeof payments === 'function' ? payments(q.total) : payments, ...extra
    };
}
async function approval(pin = '8152') {
    const r = await request('POST', '/api/v1/auth/verify-pin', { token: ctx.cashier, body: { pin, requiredRole: 'Manager', actionLabel: 'test' } });
    assert.equal(r.status, 200);
    return r.data.approvalToken;
}

test('customers: create, refuse duplicate phone, search', async () => {
    const r = await request('POST', '/api/v1/customers', { token: ctx.cashier, body: { name: 'Amina Otieno', phone: '+254 712 345 678', email: 'amina@example.com' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.customer.phone, '+254712345678');
    ctx.customer = r.data.customer.id;
    assert.equal((await request('POST', '/api/v1/customers', { token: ctx.cashier, body: { name: 'Other', phone: '+254712345678' } })).status, 409);
    const found = await request('GET', '/api/v1/customers?q=712345', { token: ctx.cashier });
    assert.equal(found.data.customers[0].id, ctx.customer);
    const open = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: REG2, openingFloat: 50 } });
    assert.equal(open.status, 201);
    ctx.shift2 = open.data.shift.id;
});

test('loyalty: sales earn points; points pay part of a sale and are refused past the balance', async () => {
    const earn = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-L1', [{ sku: 'CMS-005', qty: 2 }], t => [{ method: 'Cash', amount: t }], { customerId: ctx.customer }) });
    assert.equal(earn.status, 201, JSON.stringify(earn.data));
    assert.equal(earn.data.order.pointsEarned, 73); // 73.78 spent
    ctx.loyaltySale = earn.data.order.receiptNo;
    const tooMany = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-L2', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Loyalty Points', amount: 5 }, { method: 'Cash', amount: t - 5 }], { customerId: ctx.customer }) });
    assert.equal(tooMany.status, 409);
    const redeem = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-L3', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Loyalty Points', amount: 0.5 }, { method: 'Cash', amount: Math.round((t - 0.5) * 100) / 100 }], { customerId: ctx.customer }) });
    assert.equal(redeem.status, 201, JSON.stringify(redeem.data));
    assert.equal((await db.getCustomer(ctx.customer)).loyaltyPoints, 73 - 50 + 36);
    const guest = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-L4', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Store Credit', amount: t }]) });
    assert.equal(guest.status, 400, 'store credit needs a customer');
});

test('gift cards: sold into the drawer, spent down, never overdrawn, number masked', async () => {
    const issued = await request('POST', '/api/v1/gift-cards', { token: ctx.cashier, body: { amount: 50, method: 'Cash', registerId: REG2 } });
    assert.equal(issued.status, 201, JSON.stringify(issued.data));
    const number = issued.data.giftCard.number;
    assert.match(number, /^\d{16}$/);
    assert.ok(issued.data.giftCard.code.startsWith('••••'));
    const pay = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-G1', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Gift Card', amount: t, reference: number }]) });
    assert.equal(pay.status, 201, JSON.stringify(pay.data));
    const bal = await request('POST', '/api/v1/gift-cards/balance', { token: ctx.cashier, body: { code: number } });
    assert.equal(bal.data.giftCard.balance, 13.11);
    const over = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-G2', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Gift Card', amount: t, reference: number }]) });
    assert.equal(over.status, 409);
    const fake = await request('POST', '/api/v1/gift-cards/balance', { token: ctx.cashier, body: { code: '0000000000000000' } });
    assert.equal(fake.status, 404);
    const x = await request('GET', `/api/v1/shifts/${ctx.shift2}/report`, { token: ctx.cashier });
    assert.ok(x.data.report.movements.some(m => m.type === 'in' && m.amount === 50), 'cash for the card is in the drawer');
});

test('store credit: only managers adjust it; refunds can go to it and take back points', async () => {
    assert.equal((await request('POST', `/api/v1/customers/${ctx.customer}/store-credit`, { token: ctx.cashier, body: { amount: 20, reason: 'Goodwill' } })).status, 403);
    const add = await request('POST', `/api/v1/customers/${ctx.customer}/store-credit`, { token: ctx.manager, body: { amount: 20, reason: 'Goodwill' } });
    assert.equal(add.status, 200);
    const pointsBefore = (await db.getCustomer(ctx.customer)).loyaltyPoints;
    const refund = await request('POST', `/api/v1/orders/${ctx.loyaltySale}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'Wrong colour', method: 'Store Credit', registerId: REG2 } });
    assert.equal(refund.status, 201, JSON.stringify(refund.data));
    const c = await db.getCustomer(ctx.customer);
    assert.equal(c.storeCredit, 56.89);
    assert.equal(refund.data.refund.pointsReversed, 36);
    assert.equal(c.loyaltyPoints, pointsBefore - 36);
    const spend = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-SC1', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Store Credit', amount: t }], { customerId: ctx.customer }) });
    assert.equal(spend.status, 201);
    assert.equal((await db.getCustomer(ctx.customer)).storeCredit, 20);
});

test('credit accounts: limit set by managers, purchases capped, repayments reduce what is owed', async () => {
    assert.equal((await request('PUT', `/api/v1/customers/${ctx.customer}`, { token: ctx.cashier, body: { creditLimit: 100 } })).status, 403);
    assert.equal((await request('PUT', `/api/v1/customers/${ctx.customer}`, { token: ctx.manager, body: { creditLimit: 100 } })).status, 200);
    const tooBig = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-A1', [{ sku: 'BTS-006', qty: 1 }], t => [{ method: 'On Account', amount: t }], { customerId: ctx.customer }) });
    assert.equal(tooBig.status, 409);
    const ok = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-A2', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'On Account', amount: t }], { customerId: ctx.customer }) });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal((await db.getCustomer(ctx.customer)).accountBalance, 36.89);
    const repay = await request('POST', `/api/v1/customers/${ctx.customer}/repayments`, { token: ctx.cashier, body: { amount: 20, method: 'Cash', registerId: REG2 } });
    assert.equal(repay.status, 201, JSON.stringify(repay.data));
    assert.equal((await db.getCustomer(ctx.customer)).accountBalance, 16.89);
    assert.equal((await request('POST', `/api/v1/customers/${ctx.customer}/repayments`, { token: ctx.cashier, body: { amount: 50, method: 'Cash', registerId: REG2 } })).status, 409);
    const history = await request('GET', `/api/v1/customers/${ctx.customer}`, { token: ctx.cashier });
    assert.ok(history.data.stats.visits >= 4);
    assert.ok(history.data.ledger.some(e => e.type === 'account'));
});

// ---------------------------------------------------------------- round 3: deposits, voids, exchanges

test('deposit sales: minimum deposit, stock reserved, no refund until paid, then completed', async () => {
    const stock = (await db.getProductBySku('LBC-002')).stock;
    const small = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-D0', [{ sku: 'LBC-002', qty: 1 }], [{ method: 'Cash', amount: 10 }], { customerId: ctx.customer, layaway: true }) });
    assert.equal(small.status, 422);
    const dep = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-D1', [{ sku: 'LBC-002', qty: 1 }], [{ method: 'Cash', amount: 20 }], { customerId: ctx.customer, layaway: true }) });
    assert.equal(dep.status, 201, JSON.stringify(dep.data));
    assert.equal(dep.data.order.status, 'layaway');
    assert.equal(dep.data.order.balanceDue, 77.11);
    assert.equal((await db.getProductBySku('LBC-002')).stock, stock - 1);
    const receipt = dep.data.order.receiptNo;
    assert.equal((await request('POST', `/api/v1/orders/${receipt}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'LBC-002', qty: 1 }], reason: 'x', method: 'Cash', registerId: REG2 } })).status, 409);
    const rest = await request('POST', `/api/v1/orders/${receipt}/payments`, { token: ctx.cashier, body: { registerId: REG2, payments: [{ method: 'Card', amount: 77.11 }] } });
    assert.equal(rest.status, 201, JSON.stringify(rest.data));
    assert.equal(rest.data.order.status, 'completed');
    assert.equal((await request('POST', `/api/v1/orders/${receipt}/payments`, { token: ctx.cashier, body: { registerId: REG2, payments: [{ method: 'Card', amount: 1 }] } })).status, 409);
});

test('voids: manager approval, stock put back, left out of reports, only once', async () => {
    const sale = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-V1', [{ sku: 'CMP-001', qty: 1 }], t => [{ method: 'Cash', amount: t }]) });
    assert.equal(sale.status, 201);
    const receipt = sale.data.order.receiptNo;
    const stock = (await db.getProductBySku('CMP-001')).stock;
    const xBefore = (await request('GET', `/api/v1/shifts/${ctx.shift2}/report`, { token: ctx.cashier })).data.report.cash.expected;
    const denied = await request('POST', `/api/v1/orders/${receipt}/void`, { token: ctx.cashier, body: { reason: 'Rang up twice' } });
    assert.equal(denied.status, 403);
    const voided = await request('POST', `/api/v1/orders/${receipt}/void`, { token: ctx.cashier, headers: { 'X-Approval-Token': await approval() }, body: { reason: 'Rang up twice' } });
    assert.equal(voided.status, 200, JSON.stringify(voided.data));
    assert.equal(voided.data.order.status, 'voided');
    assert.equal((await db.getProductBySku('CMP-001')).stock, stock + 1);
    const xAfter = (await request('GET', `/api/v1/shifts/${ctx.shift2}/report`, { token: ctx.cashier })).data.report;
    assert.equal(Math.round((xBefore - xAfter.cash.expected) * 100) / 100, 141.04, 'cash for the voided sale leaves the drawer total');
    assert.equal(xAfter.voidsCount, 1);
    assert.equal((await request('POST', `/api/v1/orders/${receipt}/void`, { token: ctx.manager, body: { reason: 'again' } })).status, 409);
});

test('exchanges: returned items become credit; customer gets the difference back or pays it', async () => {
    const sale = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-E1', [{ sku: 'BTS-006', qty: 1 }], t => [{ method: 'Cash', amount: t }]) });
    assert.equal(sale.status, 201);
    const bts = (await db.getProductBySku('BTS-006')).stock;
    const down = await request('POST', `/api/v1/orders/${sale.data.order.receiptNo}/exchange`, {
        token: ctx.manager,
        body: { registerId: REG2, reason: 'Wanted something smaller', returnLines: [{ sku: 'BTS-006', qty: 1 }], items: [{ sku: 'CMS-005', qty: 1 }], balanceMethod: 'Cash' }
    });
    assert.equal(down.status, 201, JSON.stringify(down.data));
    assert.equal(down.data.owedBack, 92.23); // 129.12 - 36.89
    assert.equal(down.data.order.payments[0].method, 'Exchange');
    assert.equal((await db.getProductBySku('BTS-006')).stock, bts + 1);
    const up = await request('POST', `/api/v1/orders/${down.data.order.receiptNo}/exchange`, {
        token: ctx.manager,
        body: { registerId: REG2, returnLines: [{ sku: 'CMS-005', qty: 1 }], items: [{ sku: 'CMP-001', qty: 1 }], payments: [{ method: 'Card', amount: 104.15 }] }
    });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    assert.equal(up.data.owedBack, 0);
    const short = await request('POST', `/api/v1/orders/${up.data.order.receiptNo}/exchange`, {
        token: ctx.manager, body: { registerId: REG2, returnLines: [{ sku: 'CMP-001', qty: 1 }], items: [{ sku: 'SW4-004', qty: 1 }], payments: [] }
    });
    assert.equal(short.status, 400, 'difference must be paid');
    assert.equal((await db.findOrder(up.data.order.receiptNo)).refundedTotal, 0, 'failed exchange left nothing behind');
});

test('WhatsApp/email receipt text lists items and totals', async () => {
    const r = await request('GET', `/api/v1/orders/${ctx.loyaltySale}/receipt-text`, { token: ctx.cashier });
    assert.equal(r.status, 200);
    assert.ok(r.data.text.includes(ctx.loyaltySale));
    assert.ok(r.data.text.includes('TOTAL'));
    assert.ok(r.data.text.includes('Points earned: 73'));
});

// ---------------------------------------------------------------- round 3: purchasing and stock

test('suppliers and purchase orders: receive in parts with batches; costs average', async () => {
    const sup = await request('POST', '/api/v1/suppliers', { token: ctx.manager, body: { name: 'Nairobi Ceramics Ltd', email: 'orders@ceramics.example', leadTimeDays: 5 } });
    assert.equal(sup.status, 201, JSON.stringify(sup.data));
    assert.equal((await request('POST', '/api/v1/suppliers', { token: ctx.cashier, body: { name: 'x' } })).status, 403);
    const po = await request('POST', '/api/v1/purchase-orders', { token: ctx.manager, body: { supplierId: sup.data.supplier.id, lines: [{ sku: 'CMS-005', qty: 10, cost: 20 }] } });
    assert.equal(po.status, 201, JSON.stringify(po.data));
    const id = po.data.purchaseOrder.poNo;
    assert.equal((await request('POST', `/api/v1/purchase-orders/${id}/receive`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 1 }] } })).status, 409, 'must be sent first');
    assert.equal((await request('PUT', `/api/v1/purchase-orders/${id}`, { token: ctx.manager, body: { status: 'ordered' } })).status, 200);
    const product = await db.getProductBySku('CMS-005');
    const stock = product.stock;
    const soon = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
    const part = await request('POST', `/api/v1/purchase-orders/${id}/receive`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 6, batch: 'L-77', expiresOn: soon }] } });
    assert.equal(part.status, 200, JSON.stringify(part.data));
    assert.equal(part.data.purchaseOrder.status, 'partially_received');
    assert.equal((await db.getProductBySku('CMS-005')).stock, stock + 6);
    assert.equal((await request('POST', `/api/v1/purchase-orders/${id}/receive`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 5 }] } })).status, 409);
    const rest = await request('POST', `/api/v1/purchase-orders/${id}/receive`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 4 }] } });
    assert.equal(rest.data.purchaseOrder.status, 'received');
    const expiring = await request('GET', '/api/v1/expiring', { token: ctx.manager });
    assert.ok(expiring.data.batches.some(b => b.batch === 'L-77' && b.qty === 6));
});

test('selling uses up the earliest-expiring batch first', async () => {
    const product = await db.getProductBySku('CMS-005');
    const unbatched = product.stock - product.batches.reduce((s, b) => s + b.qty, 0);
    await request('POST', '/api/v1/products/CMS-005/adjust', { token: ctx.manager, body: { delta: -(unbatched + 2), reason: 'damaged', note: 'Dropped box' } });
    assert.equal((await db.getProductBySku('CMS-005')).batches[0].qty, 4);
});

test('stock counts record variances as count adjustments', async () => {
    const stock = (await db.getProductBySku('WLH-003')).stock;
    const r = await request('POST', '/api/v1/stock-counts', { token: ctx.manager, body: { note: 'Monthly count', lines: [{ sku: 'WLH-003', counted: stock - 2 }, { sku: 'SW4-004', counted: (await db.getProductBySku('SW4-004')).stock }] } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.count.itemsWithVariance, 1);
    assert.equal(r.data.count.lines[0].variance, -2);
    assert.equal((await db.getProductBySku('WLH-003')).stock, stock - 2);
});

test('reorder suggestions use sales speed and stock on order', async () => {
    const r = await request('GET', '/api/v1/reorder-suggestions', { token: ctx.manager });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data.suggestions));
    r.data.suggestions.forEach(s => assert.ok(s.suggestedQty > 0));
    assert.equal((await request('GET', '/api/v1/reorder-suggestions', { token: ctx.cashier })).status, 403);
});

// ---------------------------------------------------------------- round 3: alerts and exports

test('alerts flag voids, big discounts, damage and cash variance; managers can mark them reviewed', async () => {
    const disc = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: await sale2('TX-AL1', [{ sku: 'CMS-005', qty: 1 }], t => [{ method: 'Cash', amount: t }], { discountCode: 'SUMMER20' }) });
    assert.equal(disc.status, 201, JSON.stringify(disc.data));
    const z = await request('POST', `/api/v1/shifts/${ctx.shift2}/close`, { token: ctx.cashier, body: { countedCash: 10 } });
    assert.equal(z.status, 200);
    const r = await request('GET', '/api/v1/alerts', { token: ctx.manager });
    assert.equal(r.status, 200);
    const types = r.data.alerts.map(a => a.type);
    for (const t of ['void', 'discount', 'stock_adjustment', 'cash_variance']) assert.ok(types.includes(t), `missing ${t} alert`);
    assert.ok(r.data.live.some(a => a.type === 'expiring'));
    const ack = await request('POST', `/api/v1/alerts/${r.data.alerts[0].id}/ack`, { token: ctx.manager });
    assert.equal(ack.status, 200);
    assert.equal((await request('GET', '/api/v1/alerts', { token: ctx.cashier })).status, 403);
});

test('CSV exports for accountants; spreadsheet formulas are neutralised', async () => {
    await request('POST', '/api/v1/customers', { token: ctx.cashier, body: { name: '=HYPERLINK("http://evil")' } });
    const sales = await request('GET', '/api/v1/exports/sales.csv', { token: ctx.manager });
    assert.equal(sales.status, 200);
    assert.match(sales.headers['content-type'], /text\/csv/);
    assert.ok(sales.text.includes('Receipt,Date,Register'));
    const customers = await request('GET', '/api/v1/exports/customers.csv', { token: ctx.manager });
    assert.ok(customers.text.includes(`"'=HYPERLINK(""http://evil"")"`), customers.text.slice(0, 300));
    for (const kind of ['sale-lines', 'refunds', 'stock', 'stock-movements', 'gift-cards', 'shifts']) {
        assert.equal((await request('GET', `/api/v1/exports/${kind}.csv`, { token: ctx.manager })).status, 200, kind);
    }
    const cards = await request('GET', '/api/v1/exports/gift-cards.csv', { token: ctx.manager });
    assert.ok(!/\d{16}/.test(cards.text), 'full gift card numbers never exported');
    assert.equal((await request('GET', '/api/v1/exports/sales.csv', { token: ctx.cashier })).status, 403);
});

// ---------------------------------------------------------------- audit, transport, abuse

test('audit log is hash-chained and detects tampering', async () => {
    const ok = await request('GET', '/api/v1/audit/verify', { token: ctx.manager });
    assert.equal(ok.data.integrity.valid, true);
    const { rows: [entry] } = await storage.query("SELECT id, doc::text AS doc FROM audit_logs WHERE store_id = 'main' ORDER BY ord LIMIT 1 OFFSET 3");
    const put = doc => storage.query("UPDATE audit_logs SET doc = $2 WHERE store_id = 'main' AND id = $1", [entry.id, doc]);
    const check = async () => (await request('GET', '/api/v1/audit/verify', { token: ctx.manager })).data.integrity.valid;
    await put(JSON.stringify({ ...JSON.parse(entry.doc), action: 'nothing to see here' }));
    assert.equal(await check(), false, 'a changed entry');
    await put(entry.doc);
    assert.equal(await check(), true);

    const { rows: [last] } = await storage.query("DELETE FROM audit_logs WHERE store_id = 'main' AND ord = (SELECT max(ord) FROM audit_logs WHERE store_id = 'main') RETURNING *");
    assert.equal(await check(), false, 'the newest entry removed');
    const names = Object.keys(last);
    await storage.query(`INSERT INTO audit_logs (${names.join(', ')}) OVERRIDING SYSTEM VALUE VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, names.map(n => (n === 'doc' ? JSON.stringify(last.doc) : last[n])));
    assert.equal(await check(), true);
});

test('audit entries use the token identity, not the body', async () => {
    const r = await request('POST', '/api/v1/audit', { token: ctx.cashier, body: { action: 'test', userId: 'EMP-901' } });
    assert.equal(r.data.entry.userId, 'EMP-903');
});

test('malformed and oversized bodies are refused', async () => {
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: '{not json' })).status, 400);
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: '[1,2]' })).status, 400);
    const big = await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: JSON.stringify({ pad: 'x'.repeat(1100000) }) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
});

test('CORS only allows configured origins', async () => {
    const good = await request('GET', '/api/v1/health', { headers: { Origin: 'http://localhost:8080' } });
    assert.equal(good.headers['access-control-allow-origin'], 'http://localhost:8080');
    const evil = await request('GET', '/api/v1/health', { headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

// ---------------------------------------------------------------- branches

test('branches: plan limit, stock per branch, sales take stock from the shift\'s branch', async () => {
    const before = await db.getProductBySku('CMS-005');
    assert.equal(before.stock, await db.branchStock(before, 'MAIN'), 'older stock became the main branch\'s');
    assert.equal((await request('POST', '/api/v1/products/CMS-005/adjust', { token: ctx.manager, body: { delta: 20, reason: 'received', note: 'delivery' } })).status, 200);
    const mainBefore = await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN');
    const b = await request('POST', '/api/v1/branches', { token: ctx.admin, body: { id: 'westside', name: 'Westside' } });
    assert.equal(b.status, 201);
    assert.equal(b.data.branch.id, 'WESTSIDE');
    assert.equal((await request('POST', '/api/v1/branches', { token: ctx.manager, body: { id: 'X2', name: 'X' } })).status, 403);

    // Send 5 mugs to Westside.
    const t = await request('POST', '/api/v1/transfers', { token: ctx.manager, body: { from: 'MAIN', to: 'WESTSIDE', lines: [{ sku: 'CMS-005', qty: 5 }] } });
    assert.equal(t.status, 201, JSON.stringify(t.data));
    assert.equal(t.data.transfer.status, 'in_transit');
    let p = await db.getProductBySku('CMS-005');
    assert.equal(await db.branchStock(p, 'MAIN'), mainBefore - 5);
    assert.equal(await db.branchStock(p, 'WESTSIDE'), 0, 'in transit, not yet at Westside');
    assert.equal((await request('POST', '/api/v1/transfers', { token: ctx.manager, body: { from: 'MAIN', to: 'WESTSIDE', lines: [{ sku: 'CMS-005', qty: 100000 }] } })).status, 409);
    const rec = await request('POST', `/api/v1/transfers/${t.data.transfer.transferNo}/receive`, { token: ctx.manager });
    assert.equal(rec.status, 200);
    assert.equal((await request('POST', `/api/v1/transfers/${t.data.transfer.transferNo}/receive`, { token: ctx.manager })).status, 409);
    p = await db.getProductBySku('CMS-005');
    assert.equal(await db.branchStock(p, 'WESTSIDE'), 5);
    assert.equal(p.stock, mainBefore, 'total unchanged by a transfer');

    // A register at Westside sells 2: only Westside stock moves.
    const shift = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'WS-01', openingFloat: 50, branchId: 'WESTSIDE' } });
    assert.equal(shift.status, 201, JSON.stringify(shift.data));
    assert.equal(shift.data.shift.branchId, 'WESTSIDE');
    const q = await db.quote([{ sku: 'CMS-005', qty: 2 }]);
    const sale = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: {
        txId: 'BR-SALE-1', registerId: 'WS-01', items: [{ sku: 'CMS-005', qty: 2 }], subtotal: q.subtotal, discount: 0, tax: q.tax, total: q.total,
        paymentDetails: [{ method: 'Cash', amount: q.total }], branchId: 'MAIN'
    } });
    assert.equal(sale.status, 201, JSON.stringify(sale.data));
    assert.equal(sale.data.order.branchId, 'WESTSIDE', 'branch comes from the shift, not the request');
    p = await db.getProductBySku('CMS-005');
    assert.equal(await db.branchStock(p, 'WESTSIDE'), 3);
    assert.equal(await db.branchStock(p, 'MAIN'), mainBefore - 5);

    const summary = await request('GET', '/api/v1/reports/summary?branch=WESTSIDE', { token: ctx.manager });
    assert.equal(summary.data.summary.salesCount, 1);
    const all = await request('GET', '/api/v1/reports/summary', { token: ctx.manager });
    assert.ok(all.data.summary.byBranch.some(x => x.branchId === 'WESTSIDE' && x.count === 1));
    const matrix = await request('GET', '/api/v1/stock-matrix', { token: ctx.manager });
    assert.equal(matrix.data.products.find(x => x.sku === 'CMS-005').byBranch.WESTSIDE, 3);

    // The main store is on the enterprise plan; a basic store gets one branch.
    assert.equal((await request('POST', '/api/v1/branches', { token: ctx.admin, body: { id: 'EAST', name: 'East' } })).status, 201);

    // A branch with stock can't be closed; staff tied to a branch can't open shifts elsewhere.
    assert.equal((await request('PUT', '/api/v1/branches/WESTSIDE', { token: ctx.admin, body: { active: false } })).status, 409);
    const cashierId = (await request('GET', '/api/v1/auth/me', { token: ctx.cashier })).data.user.id;
    await request('PUT', `/api/v1/staff/${cashierId}`, { token: ctx.admin, body: { branchId: 'WESTSIDE' } });
    const elsewhere = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'MAIN-09', openingFloat: 0, branchId: 'MAIN' } });
    assert.equal(elsewhere.status, 403);
    await request('PUT', `/api/v1/staff/${cashierId}`, { token: ctx.admin, body: { branchId: null } });
    await request('POST', `/api/v1/shifts/${shift.data.shift.id}/close`, { token: ctx.cashier, body: { countedCash: 50 + q.total } });
});

// ---------------------------------------------------------------- variants, bundles, price breaks

test('variants: each size has its own SKU and stock; the parent cannot be sold', async () => {
    const parent = await request('POST', '/api/v1/products', { token: ctx.manager, body: { sku: 'TEE-01', name: 'Cotton Tee', price: 20, cost: 8, category: 'Clothing' } });
    assert.equal(parent.status, 201);
    const v = await request('POST', '/api/v1/products/TEE-01/variants', { token: ctx.manager, body: { options: [{ Size: 'S' }, { Size: 'M' }, { Size: 'XL', price: 24 }] } });
    assert.equal(v.status, 201, JSON.stringify(v.data));
    assert.deepEqual(v.data.variants.map(x => x.sku), ['TEE-01-S', 'TEE-01-M', 'TEE-01-XL']);
    assert.equal(v.data.variants[2].price, 24);
    assert.equal(v.data.variants[1].name, 'Cotton Tee (M)');
    assert.equal((await request('POST', '/api/v1/products/TEE-01/adjust', { token: ctx.manager, body: { delta: 5, reason: 'received' } })).status, 409);
    assert.equal((await request('POST', '/api/v1/products/TEE-01-M/adjust', { token: ctx.manager, body: { delta: 10, reason: 'received' } })).status, 200);
    const q = await request('POST', '/api/v1/orders/quote', { token: ctx.cashier, body: { items: [{ sku: 'TEE-01', qty: 1 }] } });
    assert.equal(q.status, 422);
    assert.match(q.data.error, /size or colour/);
});

test('variants: opening stock, price changes and rules reach every size, and clashing codes are numbered', async () => {
    const m = { token: ctx.manager };
    await request('POST', '/api/v1/products', { ...m, body: { sku: 'CAP-01', name: 'Cap', price: 10, stock: 7 } });
    const add = body => request('POST', '/api/v1/products/CAP-01/variants', { ...m, body });
    const options = [{ Colour: 'Dark Blue', stock: 4 }, { Colour: 'Dark Black', price: 12, stock: 3 }];
    assert.equal((await add({ options })).status, 409, 'stock on the parent is not dropped silently');
    const bad = await add({ clearParentStock: true, options: [...options, { Colour: 'dark blue' }] });
    assert.equal(bad.status, 409);
    assert.equal((await db.getProductBySku('CAP-01')).stock, 7, 'a refused change leaves everything as it was');
    const v = await add({ clearParentStock: true, options });
    assert.equal(v.status, 201, JSON.stringify(v.data));
    assert.deepEqual(v.data.variants.map(x => [x.sku, x.stock]), [['CAP-01-DARKBL', 4], ['CAP-01-DARKBL-2', 3]]);
    assert.equal((await db.getProductBySku('CAP-01')).stock, 0);

    const r = await request('PUT', '/api/v1/products/CAP-01', { ...m, body: { price: 11, priceTiers: [{ minQty: 5, price: 9 }] } });
    assert.equal(r.status, 200);
    const [blue, black] = [await db.getProductBySku('CAP-01-DARKBL'), await db.getProductBySku('CAP-01-DARKBL-2')];
    assert.deepEqual([blue.price, black.price], [11, 12], 'a size with its own price keeps it');
    assert.equal(black.priceTiers[0].price, 9);

    await request('PUT', '/api/v1/products/CAP-01-DARKBL-2', { ...m, body: { active: false } });
    const back = await add({ options: [{ Colour: 'Dark Black', price: 13 }] });
    assert.equal(back.data.variants[0].sku, 'CAP-01-DARKBL-2', 'a removed size comes back as itself');
    assert.equal((await db.getProductBySku('CAP-01-DARKBL-2')).price, 13);
    const sup = await request('POST', '/api/v1/suppliers', { ...m, body: { name: 'Cap Co' } });
    assert.equal((await request('POST', '/api/v1/purchase-orders', { ...m, body: { supplierId: sup.data.supplier.id, lines: [{ sku: 'CAP-01', qty: 1 }] } })).status, 409);
});

test('price breaks and customer-group prices: the lowest applies, and only managers set groups', async () => {
    const r = await request('PUT', '/api/v1/products/TEE-01-M', { token: ctx.manager, body: { priceTiers: [{ minQty: 3, price: 18 }, { minQty: 10, price: 15 }], groupPrices: { Wholesale: 16 } } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const quote = async (qty, customerId) => (await request('POST', '/api/v1/orders/quote', { token: ctx.cashier, body: { items: [{ sku: 'TEE-01-M', qty }], customerId } })).data.quote.lines[0];
    assert.equal((await quote(1)).price, 20);
    assert.equal((await quote(3)).price, 18);
    assert.equal((await quote(3)).priceRule, '3+ price');
    assert.equal((await quote(10)).price, 15);

    const c = await request('POST', '/api/v1/customers', { token: ctx.cashier, body: { name: 'Trade Buyer', phone: '+254711000222' } });
    assert.equal((await request('PUT', `/api/v1/customers/${c.data.customer.id}`, { token: ctx.cashier, body: { group: 'Wholesale' } })).status, 403);
    assert.equal((await request('PUT', `/api/v1/customers/${c.data.customer.id}`, { token: ctx.manager, body: { group: 'Wholesale' } })).status, 200);
    assert.equal((await quote(1, c.data.customer.id)).price, 16);
    assert.equal((await quote(1, c.data.customer.id)).priceRule, 'Wholesale price');
    assert.equal((await quote(10, c.data.customer.id)).price, 15, 'a better price break still wins');

    // The sale must be charged at that price: the server checks it.
    const qq = (await request('POST', '/api/v1/orders/quote', { token: ctx.cashier, body: { items: [{ sku: 'TEE-01-M', qty: 1 }], customerId: c.data.customer.id } })).data.quote;
    const shift = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'PR-01', openingFloat: 0 } });
    const sale = { txId: 'GRP-1', registerId: 'PR-01', items: [{ sku: 'TEE-01-M', qty: 1 }], customerId: c.data.customer.id,
        subtotal: qq.subtotal, discount: 0, tax: qq.tax, total: qq.total, paymentDetails: [{ method: 'Cash', amount: qq.total }] };
    const ok = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: sale });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    const fullPrice = await db.quote([{ sku: 'TEE-01-M', qty: 1 }]);
    const wrong = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: { ...sale, txId: 'GRP-2', customerId: undefined } });
    assert.equal(wrong.data.code, 'PRICE_MISMATCH', 'group price without the customer is refused');
    assert.equal(wrong.data.expected.total, fullPrice.total);
    ctx.prShift = shift.data.shift.id;
});

test('bundles: priced as one, stock comes from the parts, refunds put the parts back', async () => {
    const b = await request('POST', '/api/v1/products', { token: ctx.manager, body: { sku: 'GIFT-SET', name: 'Coffee gift set', price: 150, bundle: [{ sku: 'CMP-001', qty: 1 }, { sku: 'CMS-005', qty: 2 }] } });
    assert.equal(b.status, 201, JSON.stringify(b.data));
    assert.equal((await request('POST', '/api/v1/products', { token: ctx.manager, body: { sku: 'BAD-SET', name: 'x', price: 1, bundle: [{ sku: 'GIFT-SET', qty: 1 }] } })).status, 400);
    assert.equal((await request('POST', '/api/v1/products/GIFT-SET/adjust', { token: ctx.manager, body: { delta: 1, reason: 'received' } })).status, 409);
    const products = (await request('GET', '/api/v1/products', { token: ctx.cashier })).data.products;
    const set = products.find(p => p.sku === 'GIFT-SET');
    const seenByManager = (await request('GET', '/api/v1/products', { token: ctx.manager })).data.products.find(p => p.sku === 'GIFT-SET');
    const maker = await db.branchStock(await db.getProductBySku('CMP-001'), 'MAIN');
    const mugs = await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN');
    assert.equal(set.stockByBranch.MAIN, Math.min(maker, Math.floor(mugs / 2)));
    assert.equal(seenByManager.cost, Math.round(((await db.getProductBySku('CMP-001')).cost + 2 * (await db.getProductBySku('CMS-005')).cost) * 100) / 100);

    const setParts = bundle => request('PUT', '/api/v1/products/GIFT-SET', { token: ctx.manager, body: { bundle } });
    assert.equal((await setParts([{ sku: 'CMP-001', qty: 1 }])).status, 200, 'contents can change while the parts are in stock');
    assert.equal((await setParts(null)).status, 200);
    assert.equal((await db.getProductBySku('GIFT-SET')).stock, 0, 'no phantom stock once it is a normal product');
    assert.equal((await setParts([{ sku: 'CMP-001', qty: 1 }, { sku: 'CMS-005', qty: 2 }])).status, 200);

    const q = await db.quote([{ sku: 'GIFT-SET', qty: 1 }]);
    assert.equal(q.lines[0].price, 150);
    const sale = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: {
        txId: 'SET-1', registerId: 'PR-01', items: [{ sku: 'GIFT-SET', qty: 1 }], subtotal: q.subtotal, discount: 0, tax: q.tax, total: q.total,
        paymentDetails: [{ method: 'Cash', amount: q.total }] } });
    assert.equal(sale.status, 201, JSON.stringify(sale.data));
    assert.equal(await db.branchStock(await db.getProductBySku('CMP-001'), 'MAIN'), maker - 1);
    assert.equal(await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN'), mugs - 2);

    const refund = await request('POST', `/api/v1/orders/${sale.data.order.receiptNo}/refund`, { token: ctx.manager, body: {
        lines: [{ sku: 'GIFT-SET', qty: 1 }], reason: 'Unwanted gift', method: 'Cash', restock: true, registerId: 'PR-01' } });
    assert.equal(refund.status, 201, JSON.stringify(refund.data));
    assert.equal(await db.branchStock(await db.getProductBySku('CMP-001'), 'MAIN'), maker);
    assert.equal(await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN'), mugs);
    await request('POST', `/api/v1/shifts/${ctx.prShift}/close`, { token: ctx.cashier, body: { countedCash: 0 } });
});

// ---------------------------------------------------------------- payments, online orders, assistant

// A stand-in for Safaricom's Daraja API, so M-Pesa can be tested without a real account.
const fakeDaraja = { pushes: [], queryResult: null };
const daraja = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/oauth/v1/generate')) return res.end(JSON.stringify({ access_token: 'fake-token', expires_in: '3599' }));
        if (req.headers.authorization !== 'Bearer fake-token') { res.statusCode = 401; return res.end('{}'); }
        const json = JSON.parse(body || '{}');
        if (req.url === '/mpesa/stkpush/v1/processrequest') {
            fakeDaraja.pushes.push(json);
            return res.end(JSON.stringify({ ResponseCode: '0', CheckoutRequestID: `ws_CO_${fakeDaraja.pushes.length}`, MerchantRequestID: 'm1', CustomerMessage: 'ok' }));
        }
        if (req.url === '/mpesa/stkpushquery/v1/query') {
            if (!fakeDaraja.queryResult) { res.statusCode = 500; return res.end(JSON.stringify({ errorMessage: 'The transaction is being processed' })); }
            return res.end(JSON.stringify(fakeDaraja.queryResult));
        }
        res.statusCode = 404;
        res.end('{}');
    });
});

test('M-Pesa: settings are admin-only and secrets never come back', async () => {
    await new Promise(r => daraja.listen(0, '127.0.0.1', r));
    process.env.OMNIPOS_MPESA_BASE_URL = `http://127.0.0.1:${daraja.address().port}`;
    assert.equal((await request('PUT', '/api/v1/payments/settings', { token: ctx.manager, body: { mpesa: { enabled: true } } })).status, 403);
    assert.equal((await request('PUT', '/api/v1/payments/settings', { token: ctx.admin, body: { mpesa: { enabled: true, shortcode: '174379' } } })).status, 400, 'all credentials needed');
    const r = await request('PUT', '/api/v1/payments/settings', { token: ctx.admin, body: { mpesa: {
        enabled: true, environment: 'sandbox', type: 'paybill', shortcode: '174379', consumerKey: 'ck_live_secret', consumerSecret: 'cs_secret', passkey: 'pk_secret' } } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.settings.mpesa.consumerKey, '••••••');
    assert.ok(!JSON.stringify(r.data).includes('cs_secret'));
    const stored = await rawText('SELECT state FROM stores');
    assert.ok(stored.includes('paymentSettings') && !stored.includes('cs_secret') && !stored.includes('pk_secret'), 'credentials are encrypted at rest');
    assert.equal((await db.paymentConfig('mpesa')).passkey, 'pk_secret');
});

test('M-Pesa: a Mobile Money sale needs a confirmed prompt; confirmations are single-use and amount-checked', async () => {
    const shift = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'MP-01', openingFloat: 0 } });
    const q = await db.quote([{ sku: 'CMS-005', qty: 1 }]);
    const sale = (txId, reference) => request('POST', '/api/v1/orders', { token: ctx.cashier, body: {
        txId, registerId: 'MP-01', items: [{ sku: 'CMS-005', qty: 1 }], subtotal: q.subtotal, discount: 0, tax: q.tax, total: q.total,
        paymentDetails: [{ method: 'Mobile Money', amount: q.total, reference }] } });

    const typedIn = await sale('MP-SALE-0', 'QWE123TYPED');
    assert.equal(typedIn.data.code, 'PAYMENT_NOT_CONFIRMED');

    assert.equal((await request('POST', '/api/v1/payments/mpesa', { token: ctx.cashier, body: { amount: q.total, phone: '12345' } })).status, 400);
    const push = await request('POST', '/api/v1/payments/mpesa', { token: ctx.cashier, body: { amount: q.total, phone: '0712 345 678', registerId: 'MP-01' } });
    assert.equal(push.status, 201, JSON.stringify(push.data));
    const sent = fakeDaraja.pushes.at(-1);
    assert.equal(sent.PhoneNumber, '254712345678');
    assert.equal(sent.Amount, Math.ceil(q.total));
    assert.equal(Buffer.from(sent.Password, 'base64').toString(), `174379pk_secret${sent.Timestamp}`);
    assert.ok(push.data.intent.phone.includes('•'), 'phone masked');
    const intent = await db.getIntent(push.data.intent.id);

    // Still waiting: Daraja answers "being processed".
    assert.equal((await request('GET', `/api/v1/payments/${intent.id}`, { token: ctx.cashier })).data.intent.status, 'pending');
    assert.equal((await sale('MP-SALE-1', intent.id)).data.code, 'PAYMENT_NOT_CONFIRMED');

    // A forged callback with the wrong secret or wrong amount changes nothing / fails it.
    const cbPath = token => `/api/v1/payments/mpesa/callback/main/${intent.id}/${token}`;
    const callback = amount => ({ Body: { stkCallback: { MerchantRequestID: 'm1', CheckoutRequestID: intent.checkoutRequestId, ResultCode: 0, ResultDesc: 'ok',
        CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: 'SKL7ABC123' }, { Name: 'PhoneNumber', Value: 254712345678 }] } } } });
    await request('POST', cbPath('0'.repeat(48)), { body: callback(intent.amount) });
    assert.equal((await db.getIntent(intent.id)).status, 'pending');
    const ok = await request('POST', cbPath(intent.callbackToken), { body: callback(intent.amount) });
    assert.equal(ok.data.ResultCode, 0);
    assert.equal((await db.getIntent(intent.id)).status, 'confirmed');
    assert.equal((await db.getIntent(intent.id)).receipt, 'SKL7ABC123');

    const paid = await sale('MP-SALE-2', intent.id);
    assert.equal(paid.status, 201, JSON.stringify(paid.data));
    assert.equal(paid.data.order.payments[0].confirmation, 'SKL7ABC123');
    assert.match((await sale('MP-SALE-3', intent.id)).data.error, /already used/);

    // Wrong amount in the callback fails the payment and raises an alert.
    const push2 = await request('POST', '/api/v1/payments/mpesa', { token: ctx.cashier, body: { amount: 50, phone: '+254712345678' } });
    const i2 = await db.getIntent(push2.data.intent.id);
    await request('POST', `/api/v1/payments/mpesa/callback/main/${i2.id}/${i2.callbackToken}`, { body: { Body: { stkCallback: { CheckoutRequestID: i2.checkoutRequestId, ResultCode: 0, ResultDesc: 'ok', CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1 }] } } } } });
    assert.equal((await db.getIntent(i2.id)).status, 'failed');

    // Without a callback, the status check confirms it.
    const push3 = await request('POST', '/api/v1/payments/mpesa', { token: ctx.cashier, body: { amount: 20, phone: '0712345678' } });
    fakeDaraja.queryResult = { ResultCode: '0', ResultDesc: 'The service request is processed successfully.' };
    assert.equal((await request('GET', `/api/v1/payments/${push3.data.intent.id}`, { token: ctx.cashier })).data.intent.status, 'confirmed');
    fakeDaraja.queryResult = null;

    const rec = await request('GET', '/api/v1/reports/reconciliation', { token: ctx.manager });
    assert.equal(rec.status, 200);
    assert.ok(rec.data.reconciliation.mpesa.receivedWithoutSale.some(x => x.id === push3.data.intent.id), 'money received with no sale is listed');
    assert.equal((await request('GET', '/api/v1/reports/reconciliation', { token: ctx.cashier })).status, 403);

    await request('PUT', '/api/v1/payments/settings', { token: ctx.admin, body: { mpesa: { enabled: false } } });
    await request('POST', `/api/v1/shifts/${shift.data.shift.id}/close`, { token: ctx.cashier, body: { countedCash: 0 } });
    daraja.close();
});

test('online store: API keys, catalog, click-and-collect with server prices, and stock webhooks', async () => {
    assert.equal((await request('POST', '/api/v1/api-keys', { token: ctx.manager, body: { name: 'Website' } })).status, 403);
    const k = await request('POST', '/api/v1/api-keys', { token: ctx.admin, body: { name: 'Website' } });
    assert.equal(k.status, 201);
    const key = k.data.key.key;
    assert.match(key, /^opk_main_/);
    assert.ok(!JSON.stringify((await request('GET', '/api/v1/api-keys', { token: ctx.admin })).data).includes(key), 'full key shown once');
    assert.ok(!(await rawText('SELECT doc FROM api_keys')).includes(key), 'only a hash is stored');

    assert.equal((await request('GET', '/api/v1/online/catalog', { headers: { 'X-Api-Key': 'opk_main_' + 'x'.repeat(30) } })).status, 401);
    assert.equal((await request('GET', '/api/v1/online/catalog', { token: ctx.admin })).status, 401, 'staff tokens are not API keys');
    const cat = await request('GET', '/api/v1/online/catalog', { headers: { 'X-Api-Key': key } });
    assert.equal(cat.status, 200);
    assert.ok(cat.data.products.some(p => p.sku === 'CMS-005' && p.byBranch.MAIN >= 0));
    assert.equal((await request('GET', '/api/v1/products', { headers: { 'X-Api-Key': key } })).status, 401, 'API keys reach only online routes');

    // Webhook receiver.
    const hooks = [];
    const receiver = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { hooks.push({ body: b, sig: req.headers['x-omnipos-signature'] }); res.end('ok'); }); });
    await new Promise(r => receiver.listen(0, '127.0.0.1', r));
    process.env.OMNIPOS_WEBHOOK_DELAY_MS = '0';
    const settings = await request('PUT', '/api/v1/online/settings', { token: ctx.admin, body: { webhookUrl: `http://127.0.0.1:${receiver.address().port}/hook` } });
    assert.equal(settings.status, 200, JSON.stringify(settings.data));
    const secret = settings.data.settings.webhookSecret;
    assert.ok(secret);

    const mugs = await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN');
    const order = { externalId: 'WC-1001', customer: { name: 'Online Olive', phone: '+254722000333' }, items: [{ sku: 'CMS-005', qty: 2, price: 0.01 }], fulfilment: 'pickup', branchId: 'MAIN', paid: true, paymentReference: 'stripe_pi_1' };
    const placed = await request('POST', '/api/v1/online/orders', { headers: { 'X-Api-Key': key }, body: order });
    assert.equal(placed.status, 201, JSON.stringify(placed.data));
    assert.equal(placed.data.order.status, 'awaiting_pickup');
    assert.equal(placed.data.order.items[0].price, (await db.getProductBySku('CMS-005')).price, 'price from the catalog, not the website');
    assert.equal(placed.data.order.balanceDue, 0);
    assert.equal(await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN'), mugs - 2, 'stock reserved at the branch');
    const again = await request('POST', '/api/v1/online/orders', { headers: { 'X-Api-Key': key }, body: order });
    assert.equal(again.data.alreadyProcessed, true);
    assert.equal(await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN'), mugs - 2, 'resending does not reserve twice');

    // Webhooks are batched per store (an earlier sale may already have one queued), so wait for it.
    for (let i = 0; i < 50 && !hooks.length; i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(hooks.length >= 1, 'website told about the stock change');
    const expected = require('crypto').createHmac('sha256', secret).update(hooks[0].body).digest('hex');
    assert.equal(hooks[0].sig, `sha256=${expected}`);
    receiver.close();
    delete process.env.OMNIPOS_WEBHOOK_DELAY_MS;

    // At the store: refunds wait for handover; mark ready; collect.
    const receipt = placed.data.order.receiptNo;
    const queue = await request('GET', '/api/v1/online-orders', { token: ctx.cashier });
    assert.ok(queue.data.orders.some(o => o.receiptNo === receipt));
    assert.equal((await request('POST', `/api/v1/orders/${receipt}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'x', method: 'Cash' } })).status, 409);
    assert.equal((await request('POST', `/api/v1/online-orders/${receipt}/ready`, { token: ctx.cashier })).data.order.status, 'ready');
    const done = await request('POST', `/api/v1/online-orders/${receipt}/collect`, { token: ctx.cashier });
    assert.equal(done.data.order.status, 'completed');
    assert.equal((await request('GET', '/api/v1/online/orders/WC-1001', { headers: { 'X-Api-Key': key } })).data.order.status, 'completed');

    // Pay at pickup: the balance must be taken first. Cancelling puts stock back (manager only).
    const unpaid = await request('POST', '/api/v1/online/orders', { headers: { 'X-Api-Key': key }, body: { ...order, externalId: 'WC-1002', paid: false } });
    const r2 = unpaid.data.order.receiptNo;
    assert.equal(unpaid.data.order.balanceDue, unpaid.data.order.total);
    assert.equal((await request('POST', `/api/v1/online-orders/${r2}/collect`, { token: ctx.cashier })).data.code, 'BALANCE_DUE');
    assert.equal((await request('POST', `/api/v1/online-orders/${r2}/cancel`, { token: ctx.cashier, body: { reason: 'No-show' } })).status, 403);
    const before = await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN');
    const cancelled = await request('POST', `/api/v1/online-orders/${r2}/cancel`, { token: ctx.manager, body: { reason: 'No-show' } });
    assert.equal(cancelled.data.order.status, 'cancelled');
    assert.equal(await db.branchStock(await db.getProductBySku('CMS-005'), 'MAIN'), before + 2);

    const revoked = await request('POST', `/api/v1/api-keys/${k.data.key.id}/revoke`, { token: ctx.admin });
    assert.equal(revoked.status, 200);
    assert.equal((await request('GET', '/api/v1/online/catalog', { headers: { 'X-Api-Key': key } })).status, 401);
});

test('assistant: managers only; explains setup when the SDK or key is missing', async () => {
    assert.equal((await request('POST', '/api/v1/assistant', { token: ctx.cashier, body: { question: 'How are sales?' } })).status, 403);
    const ctxJson = await inMain(d => require('./assistant').businessContext(d));
    assert.ok(ctxJson.last30Days.salesCount > 0);
    assert.ok(!JSON.stringify(ctxJson).includes('+254'), 'no customer phone numbers are sent');
    const r = await request('POST', '/api/v1/assistant', { token: ctx.manager, body: { question: 'How are sales?' } });
    let sdk = true;
    try { require.resolve('@anthropic-ai/sdk'); } catch { sdk = false; }
    if (!sdk || !process.env.ANTHROPIC_API_KEY) {
        assert.equal(r.status, 503);
        assert.equal(r.data.code, 'ASSISTANT_OFF');
    }
});

// ---------------------------------------------------------------- multi-store hosting

test('operators sign in to the platform; staff tokens cannot use platform routes', async () => {
    await assert.rejects(stores.addOperator('ops@example.test', 'Ops', 'short'), /12 characters/);
    await stores.addOperator('ops@example.test', 'Ops', 'correct horse battery');
    assert.equal((await request('POST', '/api/v1/platform/login', { body: { email: 'ops@example.test', password: 'wrong password!!' } })).status, 401);
    const ok = await request('POST', '/api/v1/platform/login', { body: { email: 'ops@example.test', password: 'correct horse battery' } });
    assert.equal(ok.status, 200);
    ctx.operator = ok.data.token;
    assert.equal((await request('GET', '/api/v1/platform/stores', { token: ctx.admin })).status, 401);
    assert.equal((await request('GET', '/api/v1/products', { token: ctx.operator })).status, 401);
    const list = await request('GET', '/api/v1/platform/stores', { token: ctx.operator });
    assert.equal(list.data.stores.length, 1);
    assert.equal(list.data.stores[0].code, 'MAIN');
    assert.ok(list.data.stores[0].usage.orders > 0);
    assert.equal(list.data.stores[0].file, undefined, 'file paths are not exposed');
});

test('a new store starts empty with a one-time admin PIN, and its data is separate', async () => {
    const created = await request('POST', '/api/v1/platform/stores', { token: ctx.operator, body: { name: 'Corner Shop', ownerName: 'Grace W', code: 'CORNER', currency: 'KES', taxRate: 16 } });
    assert.equal(created.status, 201);
    assert.equal(created.data.store.status, 'trial');
    assert.match(created.data.adminPin, /^\d{6}$/);
    ctx.storeB = created.data.store.id;
    assert.equal((await request('POST', '/api/v1/platform/stores', { token: ctx.operator, body: { name: 'Again', ownerName: 'X', code: 'corner' } })).status, 409);

    // With two stores, sign-in needs the store code.
    const noCode = await request('POST', '/api/v1/auth/login', { body: { pin: created.data.adminPin } });
    assert.equal(noCode.data.code, 'STORE_REQUIRED');
    const first = await request('POST', '/api/v1/auth/login', { body: { pin: created.data.adminPin, storeCode: 'corner' } });
    assert.equal(first.status, 200);
    assert.equal(first.data.mustChangePin, true);
    assert.equal(first.data.store.code, 'CORNER');
    const changed = await request('POST', '/api/v1/auth/change-pin', { token: first.data.token, body: { currentPin: created.data.adminPin, newPin: '7391' } });
    assert.equal(changed.status, 200, 'the same PIN may be used in another store');
    ctx.adminB = changed.data.token;
    assert.equal((await request('POST', '/api/v1/branches', { token: ctx.adminB, body: { id: 'SECOND', name: 'Second' } })).status, 402, 'basic plan: one branch');

    const products = await request('GET', '/api/v1/products', { token: ctx.adminB });
    assert.equal(products.data.products.length, 0, 'no demo catalog');
    const store = await request('GET', '/api/v1/store', { token: ctx.adminB });
    assert.equal(store.data.store.currency, 'KES');
    assert.equal(store.data.store.taxRate, 16);
    assert.equal((await request('GET', '/api/v1/orders', { token: ctx.adminB })).data.orders.length, 0);
    assert.equal((await request('GET', `/api/v1/orders/${ctx.saleReceipt}`, { token: ctx.adminB })).status, 404, 'cannot open another store\'s sale');
    assert.equal((await request('GET', `/api/v1/customers/${ctx.customer}`, { token: ctx.adminB })).status, 404);

    // Main store sign-in still works with its own code.
    const main = await request('POST', '/api/v1/auth/login', { body: { pin: '7391', storeCode: 'MAIN' } });
    assert.equal(main.status, 200);
    assert.equal(main.data.user.name, 'Sarah Jenkins');
});

test('approval tokens from one store do not work in another', async () => {
    const approval = await request('POST', '/api/v1/auth/verify-pin', { token: ctx.adminB, body: { pin: '7391', requiredRole: 'Manager', actionLabel: 'test' } });
    assert.equal(approval.status, 200);
    const shift = await request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId: 'REG-X', openingFloat: 10 } });
    const out = await request('POST', `/api/v1/shifts/${shift.data.shift.id}/cash`, {
        token: ctx.cashier, body: { type: 'out', amount: 1, reason: 'test' }, headers: { 'X-Approval-Token': approval.data.approvalToken }
    });
    assert.equal(out.status, 403);
});

test('suspended or expired stores cannot trade until paid', async () => {
    const sus = await request('PUT', `/api/v1/platform/stores/${ctx.storeB}`, { token: ctx.operator, body: { status: 'suspended' } });
    assert.equal(sus.status, 200);
    const blocked = await request('GET', '/api/v1/products', { token: ctx.adminB });
    assert.equal(blocked.status, 402);
    assert.equal(blocked.data.reason, 'suspended');
    assert.equal((await request('POST', '/api/v1/auth/login', { body: { pin: '7391', storeCode: 'CORNER' } })).status, 402);

    await request('PUT', `/api/v1/platform/stores/${ctx.storeB}`, { token: ctx.operator, body: { status: 'active', paidUntil: '2020-01-01' } });
    const expired = await request('GET', '/api/v1/products', { token: ctx.adminB });
    assert.equal(expired.data.reason, 'expired');

    const paid = await request('POST', `/api/v1/platform/stores/${ctx.storeB}/payments`, { token: ctx.operator, body: { months: 3, amount: 45, reference: 'MPESA-ABC' } });
    assert.equal(paid.status, 201);
    assert.ok(paid.data.store.paidUntil > new Date().toISOString().slice(0, 10));
    assert.equal(paid.data.store.payments[0].amount, 45);
    assert.equal((await request('GET', '/api/v1/products', { token: ctx.adminB })).status, 200);
});

test('self-serve signup is off unless enabled', async () => {
    assert.equal((await request('POST', '/api/v1/platform/signup', { body: { storeName: 'X', ownerName: 'Y' } })).status, 404);
    process.env.OMNIPOS_ALLOW_SIGNUP = '1';
    const r = await request('POST', '/api/v1/platform/signup', { body: { storeName: 'Kiosk', ownerName: 'Sam' } });
    delete process.env.OMNIPOS_ALLOW_SIGNUP;
    assert.equal(r.status, 201);
    assert.equal(r.data.store.status, 'trial');
    assert.ok(r.data.store.daysLeft >= 13);
});

test('backups: saved when something changed, private, and only the newest 14 kept', async () => {
    const file = await backups.backup();
    assert.ok(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the server account can read it');
    assert.equal(await backups.backup(), null, 'nothing changed, so no second copy');
    await db.addAuditLog('SYSTEM', 'Backup test', 'SYSTEM');
    assert.notEqual(await backups.backup(), null);
    for (let i = 0; i < 16; i++) fs.writeFileSync(path.join(backups.DIR, `omnipos-2020-01-${String(i + 1).padStart(2, '0')}T00-00-00-000Z-0123456789ab.dump`), '');
    await backups.backup({ always: true });
    assert.equal(backups.list().length, 14);
    assert.ok(backups.list().includes(path.basename(file)), 'the oldest go first');
    await assert.rejects(backups.restore(file), /Stop the OmniPOS server first/);
});

// ---------------------------------------------------------------- holes found in the December 2026 audit

const openReg = (registerId, openingFloat = 0) => request('POST', '/api/v1/shifts/open', { token: ctx.cashier, body: { registerId, openingFloat } });

test('approval tokens only approve: they are not a sign-in, work once, and only for the cashier who asked', async () => {
    const token = await approval();
    assert.equal((await request('GET', '/api/v1/orders', { token })).status, 401, 'cannot be used to sign in');
    assert.equal((await request('POST', '/api/v1/staff/EMP-903/reset-pin', { token, body: { pin: '8642' } })).status, 401);
    assert.equal((await request('POST', '/api/v1/auth/verify-pin', { body: { pin: '8152', requiredRole: 'Manager' } })).status, 401, 'needs a signed-in register');

    const shift = (await openReg('SEC-00', 100)).data.shift;
    const payOut = approvalToken => request('POST', `/api/v1/shifts/${shift.id}/cash`, { token: ctx.cashier, headers: { 'X-Approval-Token': approvalToken }, body: { type: 'out', amount: 5, reason: 'Milk' } });
    const first = await payOut(token);
    assert.ok(first.status < 300, JSON.stringify(first.data));
    assert.equal((await payOut(token)).data.code, 'APPROVAL_INVALID', 'a used approval is spent');
    const signIn = await request('POST', '/api/v1/auth/login', { body: { pin: '6047', storeCode: 'MAIN' } });
    assert.equal((await payOut(signIn.data.token)).status, 403, 'a sign-in is not an approval');
    await request('POST', `/api/v1/shifts/${shift.id}/close`, { token: ctx.cashier, body: { countedCash: 95 } });
});

test('gift cards and repayments paid by card need a manager', async () => {
    await openReg('SEC-01');
    const sell = headers => request('POST', '/api/v1/gift-cards', { token: ctx.cashier, headers, body: { amount: 500, method: 'Card', registerId: 'SEC-01' } });
    assert.equal((await sell()).data.code, 'APPROVAL_REQUIRED');
    const ok = await sell({ 'X-Approval-Token': await approval() });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));

    // Spaces don't make one card into two.
    const number = ok.data.giftCard.number;
    const q = await db.quote([{ sku: 'CMS-005', qty: 1 }]);
    const stock = (await db.getProductBySku('CMS-005')).stock;
    const split = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: { ...await saleBody('SEC-GC', [{ sku: 'CMS-005', qty: 1 }]), registerId: 'SEC-01', paymentDetails: [
        { method: 'Gift Card', amount: 10, reference: number }, { method: 'Gift Card', amount: Math.round((q.total - 10) * 100) / 100, reference: `${number.slice(0, 4)} ${number.slice(4)}` }] } });
    assert.equal(split.status, 201, JSON.stringify(split.data));
    assert.equal((await db.getProductBySku('CMS-005')).stock, stock - 1);
});

test('refunds: one item cannot be refunded twice in a request, and account sales go back to the account', async () => {
    const refund = (receipt, lines, method = 'Cash') => request('POST', `/api/v1/orders/${receipt}/refund`, { token: ctx.manager, body: { lines, reason: 'Test', method, registerId: 'SEC-01' } });
    const sold = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: { ...await saleBody('SEC-R1', [{ sku: 'CMP-001', qty: 1 }, { sku: 'CMS-005', qty: 2 }]), registerId: 'SEC-01' } });
    assert.equal(sold.status, 201, JSON.stringify(sold.data));
    assert.equal((await refund(sold.data.order.receiptNo, [{ sku: 'CMP-001', qty: 1 }, { sku: 'CMP-001', qty: 1 }])).status, 409);
    assert.equal((await refund(sold.data.order.receiptNo, [{ sku: 'CMP-001', qty: 1 }])).status, 201);

    const c = (await request('POST', '/api/v1/customers', { token: ctx.manager, body: { name: 'Account Ada', phone: '+254733000111' } })).data.customer;
    await request('PUT', `/api/v1/customers/${c.id}`, { token: ctx.manager, body: { creditLimit: 500 } });
    const body = await saleBody('SEC-R2', [{ sku: 'CMS-005', qty: 1 }], { registerId: 'SEC-01', customerId: c.id });
    body.paymentDetails = [{ method: 'On Account', amount: body.total }];
    const credit = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(credit.status, 201, JSON.stringify(credit.data));
    assert.equal((await db.getCustomer(c.id)).accountBalance, body.total);
    assert.equal((await refund(credit.data.order.receiptNo, [{ sku: 'CMS-005', qty: 1 }])).data.code, 'REFUND_TO_ACCOUNT', 'no cash for goods that were never paid for');
    assert.equal((await refund(credit.data.order.receiptNo, [{ sku: 'CMS-005', qty: 1 }], 'On Account')).status, 201);
    assert.equal((await db.getCustomer(c.id)).accountBalance, 0);
    assert.equal((await refund(sold.data.order.receiptNo, [{ sku: 'CMS-005', qty: 1 }], 'On Account')).status >= 400, true, 'a cash sale cannot be refunded to an account');
});

test('registers cannot write entries that look like the server\'s own', async () => {
    const r = await request('POST', '/api/v1/audit', { token: ctx.cashier, body: { category: 'SECURITY', action: 'PIN reset approved' } });
    assert.equal(r.data.entry.category, 'REGISTER');
});

test('online: a phone number typed on the website does not unlock that customer\'s prices', async () => {
    const c = (await request('POST', '/api/v1/customers', { token: ctx.manager, body: { name: 'Trade Tom', phone: '+254733000222' } })).data.customer;
    const prices = groupPrices => inMain(async d => {
        (await d.getCustomer(c.id)).group = 'Wholesale';
        const product = d.getProductBySku('CMS-005');
        const was = product.groupPrices;
        product.groupPrices = groupPrices;
        return { was, price: product.price };
    });
    const p = await prices({ Wholesale: 1 });
    const key = (await request('POST', '/api/v1/api-keys', { token: ctx.admin, body: { name: 'Audit' } })).data.key;
    const r = await request('POST', '/api/v1/online/orders', { headers: { 'X-Api-Key': key.key }, body: { externalId: 'SEC-W1', customer: { name: 'X', phone: '+254733000222' }, items: [{ sku: 'CMS-005', qty: 1 }], fulfilment: 'pickup', branchId: 'MAIN' } });
    await prices(p.was);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.order.items[0].price, p.price);
    await request('POST', `/api/v1/api-keys/${key.id}/revoke`, { token: ctx.admin });
});

test('webhooks cannot reach the server\'s own network', async () => {
    const { isPrivateAddress, sendWebhook } = require('./webhook');
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::']) assert.ok(isPrivateAddress(ip), ip);
    for (const ip of ['8.8.8.8', '41.90.0.1', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);
    delete process.env.OMNIPOS_ALLOW_LOCAL_WEBHOOKS;
    try {
        for (const webhookUrl of ['https://169.254.169.254/latest', 'https://localhost/x', 'https://[::1]/x', 'https://2130706433/', 'http://127.0.0.1:3000/', 'https://user:pw@example.com/']) {
            assert.equal((await request('PUT', '/api/v1/online/settings', { token: ctx.admin, body: { webhookUrl } })).status, 400, webhookUrl);
        }
        await assert.rejects(sendWebhook('https://127.0.0.1/', '{}', {}), /public/);
    } finally { process.env.OMNIPOS_ALLOW_LOCAL_WEBHOOKS = '1'; }
});

test('M-Pesa money that arrives after a cancel is kept and flagged', async () => {
    const make = (extra = {}) => inMain(d => Object.assign(d.createIntent({ amount: 100, phone: '254712345678' }, 'EMP-903'), extra));
    const pay = (intent, id, items) => request('POST', `/api/v1/payments/mpesa/callback/main/${intent.id}/${intent.callbackToken}`, { body: { Body: { stkCallback: { CheckoutRequestID: id, ResultCode: 0, CallbackMetadata: { Item: items } } } } });
    const items = [null, { Name: 'Amount', Value: 100 }, { Name: 'MpesaReceiptNumber', Value: 'LATE1' }];
    const late = await make({ checkoutRequestId: 'CR-LATE', status: 'cancelled' });
    await pay(late, 'CR-LATE', items);
    assert.equal((await db.getIntent(late.id)).status, 'confirmed');
    assert.equal((await db.getIntent(late.id)).receipt, 'LATE1');
    assert.ok((await inMain(d => d.table('alerts').where())).some(a => /after the prompt was marked cancelled/.test(a.message)));
    const early = await make(); // the callback beat the reply to our own request
    await pay(early, 'CR-EARLY', items);
    assert.equal((await db.getIntent(early.id)).status, 'confirmed');
});

test('an offline sale with an impossible date is kept, flagged and leaves reports working', async () => {
    const tx = async (txId, soldAt) => ({ ...await saleBody(txId, [{ sku: 'CMS-005', qty: 1 }]), registerId: 'SEC-01', soldAt });
    const r = await request('POST', '/api/v1/sync/batch', { token: ctx.cashier, body: { transactions: [await tx('SEC-T1', 'zzz'), await tx('SEC-T2', '2099-01-01T10:00:00Z'), await tx('R-000001', undefined)] } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.results.map(x => x.txId), ['SEC-T1', 'SEC-T2']);
    assert.equal(r.data.rejected.length, 1, 'a transaction id that looks like a receipt number is refused');
    assert.equal((await inMain(d => d.table('alerts').where())).filter(a => a.type === 'offline_sale' && /time it synced/.test(a.message)).length, 2);
    const now = new Date().toISOString().slice(0, 10);
    for (const id of ['SEC-T1', 'SEC-T2']) assert.equal((await db.findOrder(id)).soldAt.slice(0, 10), now);
    assert.equal((await request('GET', '/api/v1/reports/summary', { token: ctx.manager })).status, 200);
});

test('cashiers do not see cost prices; two products cannot share a barcode', async () => {
    const seen = (await request('GET', '/api/v1/products', { token: ctx.cashier })).data.products;
    assert.ok(seen.every(p => !('cost' in p) && !('supplierId' in p)));
    const put = (sku, body) => request('PUT', `/api/v1/products/${sku}`, { token: ctx.manager, body });
    assert.equal((await put('CMP-001', { barcode: '6001234567890' })).status, 200);
    const price = (await db.getProductBySku('CMS-005')).price;
    assert.equal((await put('CMS-005', { price: 1, barcode: '6001234567890' })).status, 409);
    assert.equal((await db.getProductBySku('CMS-005')).price, price, 'a refused change leaves nothing half done');
});

test('live updates open with a one-minute ticket, never the sign-in token, and hide costs from cashiers', async () => {
    assert.equal((await request('GET', `/api/v1/events?ticket=${ctx.cashier}`)).status, 401);
    const { ticket } = (await request('POST', '/api/v1/events/ticket', { token: ctx.cashier })).data;
    assert.equal((await request('GET', '/api/v1/products', { token: ticket })).status, 401, 'the ticket opens nothing else');
    let text = '';
    const stream = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: PORT, path: `/api/v1/events?ticket=${ticket}`, agent: false }, resolve).on('error', reject));
    assert.equal(stream.statusCode, 200);
    stream.on('data', c => { text += c; });
    stream.on('error', () => {});
    await request('PUT', '/api/v1/products/CMS-005', { token: ctx.manager, body: { reorderLevel: 3 } });
    for (let i = 0; i < 40 && !text.includes('CMS-005'); i++) await new Promise(r => setTimeout(r, 50));
    stream.destroy();
    assert.ok(text.includes('CMS-005'), 'update received');
    assert.ok(!text.includes('"cost"'));
});

test('a sale that fails half way leaves nothing behind, and sending it again records it once', async () => {
    const body = { ...await saleBody('SEC-DISK', [{ sku: 'CMS-005', qty: 1 }]), registerId: 'SEC-01' };
    const state = () => inMain(async d => [d.getProductBySku('CMS-005').stock, d.state.counters.receipt, d.state.audit.seq, await d.table('orders').count(), await d.table('stockMovements').count()]);
    const before = await state();
    await assert.rejects(inMain(async d => { await d.createOrder(body, 'EMP-903'); throw new Error('power cut'); }), /power cut/);
    assert.deepEqual(await state(), before);
    const send = () => request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    const both = await Promise.all([send(), send(), send()]);
    assert.equal(both.filter(r => r.data.idempotentReplay).length, 2, JSON.stringify(both.map(r => r.data)));
    assert.equal((await db.getProductBySku('CMS-005')).stock, before[0] - 1);
});

test('a different sale under an old transaction id is refused, not taken for a repeat', async () => {
    const body = { ...await saleBody('SEC-DISK', [{ sku: 'CMS-005', qty: 2 }]), registerId: 'SEC-01' };
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, body })).data.code, 'TX_REUSED');
});

test('changing your PIN cannot be used to discover someone else\'s', async () => {
    const add = await request('POST', '/api/v1/staff', { token: ctx.admin, body: { name: 'Guessing Gus', email: 'gus@example.test', role: 'Cashier', pin: '5820' } });
    assert.equal(add.status, 201, JSON.stringify(add.data));
    let token = await signIn('5820', '5821');
    let current = '5821', found = false, stopped = false;
    for (let i = 0; i < 12 && !found && !stopped; i++) {
        const newPin = i === 11 ? '8152' : String(6310 + i * 2);
        const r = await request('POST', '/api/v1/auth/change-pin', { token, body: { currentPin: current, newPin } });
        if (r.status === 429) stopped = true;
        if (r.status === 409) found = true;
        if (r.data && r.data.token) { token = r.data.token; current = newPin; }
    }
    assert.ok(stopped && !found);
});

test('behind a proxy, wrong PINs lock only the shop that typed them, and signing in does not reset the count', async () => {
    process.env.OMNIPOS_TRUST_PROXY = '1';
    try {
        const login = (pin, ip) => request('POST', '/api/v1/auth/login', { headers: { 'X-Forwarded-For': `9.9.9.9, ${ip}` }, body: { pin, storeCode: 'MAIN' } });
        let r;
        for (let i = 0; i < 8; i++) r = await login(i === 3 ? '6047' : '0000', '41.90.1.1');
        assert.equal(r.status, 429);
        assert.equal((await login('6047', '41.90.2.2')).status, 200, 'another shop still signs in');
    } finally { delete process.env.OMNIPOS_TRUST_PROXY; }
});

test('starting PINs are noticed before the server is opened to the network', async () => {
    assert.deepEqual(await stores.storesWithDefaultPins(), [], 'everyone active has chosen a PIN');
    const flip = (from, to) => inMain(d => { d.lists.users.find(x => x.mustChangePin && x.status === from).status = to; });
    await flip('Inactive', 'Active');
    assert.deepEqual(await stores.storesWithDefaultPins(), ['MAIN']);
    await flip('Active', 'Inactive');
});

// ---------------------------------------------------------------- the database

test('an approval is spent only when the action it allowed is saved', async () => {
    const shift = (await openReg('DB-00', 20)).data.shift;
    const token = await approval();
    const payOut = amount => request('POST', `/api/v1/shifts/${shift.id}/cash`, { token: ctx.cashier, headers: { 'X-Approval-Token': token }, body: { type: 'out', amount, reason: 'Milk' } });
    assert.equal((await payOut(-5)).status, 400);
    const both = await Promise.all([payOut(5), payOut(5)]);
    assert.deepEqual(both.map(r => r.data.code || 'ok').sort(), ['APPROVAL_INVALID', 'ok'], 'used at the same moment, it still works once');
});

test('a busy shop never holds up another, and a shop is only ever changed by one sale at a time', async () => {
    let release;
    const held = inMain(() => new Promise(resolve => { release = resolve; }));
    await new Promise(r => setTimeout(r, 50));
    let mainDone = false;
    const waiting = inMain(d => { d.addAuditLog('SYSTEM', 'waited', 'SYSTEM'); mainDone = true; });
    const other = await storage.withStore(ctx.storeB, 'write', d => { d.addAuditLog('SYSTEM', 'did not wait', 'SYSTEM'); return 'saved'; });
    assert.equal(other, 'saved');
    assert.equal((await request('GET', '/api/v1/products', { token: ctx.manager })).status, 200, 'reading is not held up either');
    assert.equal(mainDone, false);
    release();
    await Promise.all([held, waiting]);

    const before = (await db.getProductBySku('CMS-005')).stock;
    await request('POST', '/api/v1/products/CMS-005/adjust', { token: ctx.manager, body: { delta: 20, reason: 'received' } });
    const bodies = await Promise.all(Array.from({ length: 12 }, async (_, i) => await saleBody(`DB-RUSH-${i}`, [{ sku: 'CMS-005', qty: 1 }], { registerId: 'SEC-01' })));
    const sold = await Promise.all(bodies.map(body => request('POST', '/api/v1/orders', { token: ctx.cashier, body })));
    assert.ok(sold.every(r => r.status === 201), JSON.stringify(sold.find(r => r.status !== 201)));
    assert.equal(new Set(sold.map(r => r.data.order.receiptNo)).size, 12, 'every receipt number is different');
    assert.equal((await db.getProductBySku('CMS-005')).stock, before + 20 - 12);
    assert.equal((await db.verifyAuditChain()).valid, true);
});

test('text no database can hold is cleaned, not refused', async () => {
    const r = await request('POST', '/api/v1/customers', { token: ctx.manager, raw: '{"name":"Odd \\ud83d Name\\u0000","phone":"+254733000444"}' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await request('GET', '/api/v1/exports/customers.csv', { token: ctx.manager })).status, 200);
});

test('the old JSON files copy across exactly, once, and are left as they were', async () => {
    const { importAll } = require('./db-import');
    const from = path.join(tmpDir, 'old');
    const file = path.join(from, 'pos_database.json');
    fs.mkdirSync(from);
    const old = await inMain(async d => {
        const newest = name => d.table(name).where();
        const { audit, ...state } = d.state;
        return { version: 3, ...state, ...Object.fromEntries(['products', 'promotions', 'users', 'branches', 'suppliers', 'apiKeys'].map(n => [n, d.lists[n]])),
            orders: await newest('orders'), refunds: await newest('refunds'), shifts: await newest('shifts'), auditLogs: await newest('auditLogs'), stockMovements: await newest('stockMovements'),
            alerts: await newest('alerts'), customers: (await newest('customers')).reverse(), giftCards: (await newest('giftCards')).reverse(), customerLedger: await newest('customerLedger') };
    });
    // Older entries of a full log live in a file of their own.
    const archived = old.auditLogs.splice(-10).reverse();
    fs.writeFileSync(path.join(from, 'pos_database.audit-archive.jsonl'), archived.map(e => `${JSON.stringify(e)}\n`).join(''));
    fs.writeFileSync(file, JSON.stringify(old));
    const text = fs.readFileSync(file, 'utf8');
    await assert.rejects(importAll(from, { log: () => {} }), /already has shops/);

    // An empty database of its own, inside the same server.
    await storage.query('CREATE DATABASE import_test');
    const c = storage.connectionInfo();
    const script = `const s=require('./storage');const {importAll}=require('./db-import');(async()=>{await s.connect();
        await importAll(process.argv[1],{check:true,log(){}});const empty=(await s.query('SELECT 1 FROM stores')).rows.length;
        const r=await importAll(process.argv[1],{log(){}});await s.withStore('main','write',d=>{d.addAuditLog('SYSTEM','after the copy','SYSTEM')});
        const v=await s.withStore('main','read',d=>d.verifyAuditChain());console.log(JSON.stringify({empty,r,v}));await s.close()})().catch(e=>{console.error(e);process.exit(1)})`;
    const out = await require('util').promisify(require('child_process').execFile)(process.execPath, ['-e', script, from], { cwd: __dirname, env: { ...process.env, DATABASE_URL: `postgresql://${c.user}@/import_test?host=${encodeURIComponent(c.host)}&port=${c.port}` } });
    const { empty, r: [report], v } = JSON.parse(out.stdout);
    assert.equal(empty, 0, '--check keeps nothing');
    assert.deepEqual(report.database, report.file);
    assert.equal(report.database.Sales, old.orders.length);
    assert.equal(report.database['Audit chain'], 'intact');
    assert.equal(v.valid, true, JSON.stringify(v));
    assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('a locked-out admin gets a new one-time PIN from the command line while the server runs', async () => {
    const { store, adminPin } = await stores.createStore({ name: 'Locked Out', ownerName: 'Ada Admin', code: 'LOCKED' }, 'test');
    const login = pin => request('POST', '/api/v1/auth/login', { body: { pin, storeCode: 'LOCKED' } });
    const session = (await login(adminPin)).data.token;
    const me = token => request('GET', '/api/v1/auth/me', { token });
    assert.equal((await me(session)).status, 200);

    // A separate process, as it is for the person hosting. It must leave the server's database running.
    const run = (...args) => require('util').promisify(require('child_process').execFile)(process.execPath, ['manage.js', 'reset-pin', ...args], { cwd: __dirname });
    const { stdout } = await run('locked');
    const pin = stdout.match(/Ada Admin at Locked Out \(LOCKED\): (\d{6})\n/)[1];
    assert.notEqual(pin, adminPin);

    assert.equal((await me(session)).status, 401, 'signed out everywhere');
    assert.equal((await login(adminPin)).status, 401, 'the old PIN stops working');
    const fresh = await login(pin);
    assert.equal(fresh.status, 200);
    assert.equal(fresh.data.mustChangePin, true);

    const log = await storage.withStore(store.id, 'write', d => {
        d.createUser({ name: 'Second Admin', role: 'Admin', email: 'second@example.test', pin: '8264' }, 'test');
        return null;
    }).then(() => rawText(`SELECT doc FROM audit_logs WHERE store_id = '${store.id}'`));
    assert.match(log, /PIN reset for Ada Admin/);
    assert.ok(!log.includes(pin), 'the PIN is not written down');

    await assert.rejects(run('LOCKED'), /more than one admin.*Ada Admin.*Second Admin/s);
    await assert.rejects(run('LOCKED', 'Nobody'), /No active admin with that name/);
    await assert.rejects(run('NOSUCH'), /No store with that code/);
    assert.match((await run('LOCKED', 'second', 'admin')).stdout, /Second Admin at Locked Out/);
    assert.equal((await login(pin)).status, 200, 'the other admin is not affected');
});

test('PIN off: opens one shop on this computer only, until the PIN is turned back on', async () => {
    const { store } = await stores.createStore({ name: 'Open Shop', ownerName: 'Olu Owner', code: 'OPENSHOP' }, 'test');
    const run = (...args) => require('util').promisify(require('child_process').execFile)(process.execPath, ['manage.js', ...args], { cwd: __dirname });
    const open = (storeCode, headers = {}) => request('POST', '/api/v1/auth/open', { body: { storeCode }, headers });
    const products = token => request('GET', '/api/v1/products', { token });
    assert.equal((await open('OPENSHOP')).data.pinOff, false, 'off unless asked for');

    assert.match((await run('pin-off', 'openshop')).stdout, /PIN is off for Open Shop.*opens as Olu Owner/);
    const opened = await open('OPENSHOP', { Origin: 'http://localhost:8080' });
    assert.equal(opened.data.pinOff, true);
    assert.equal(opened.data.user.name, 'Olu Owner');
    assert.equal((await products(opened.data.token)).status, 200, 'even though the one-time PIN was never changed');
    assert.equal((await open('7008')).data.store.code, 'OPENSHOP', 'an unknown code opens the only shop with the PIN off');
    const ticket = (await request('POST', '/api/v1/events/ticket', { token: opened.data.token })).data.ticket;
    assert.equal(JSON.parse(Buffer.from(ticket.split('.')[0], 'base64url')).pinOff, true);

    assert.equal((await open('MAIN')).data.pinOff, false, 'other shops keep their PIN');
    for (const headers of [{ 'X-Forwarded-For': '127.0.0.1' }, { Host: 'evil.example' }, { Origin: 'https://evil.example' }, { Origin: 'null' }, { Host: 'localhost.evil.example' }]) {
        const answer = await open('OPENSHOP', headers);
        assert.equal(answer.data.pinOff, false, JSON.stringify(headers));
        assert.equal(answer.data.token, undefined);
    }
    for (const [key, value] of [['HOST', '0.0.0.0'], ['OMNIPOS_PUBLIC_URL', 'https://pos.example'], ['OMNIPOS_TRUST_PROXY', '1']]) {
        process.env[key] = value;
        try {
            assert.equal((await open('OPENSHOP')).data.pinOff, false, key);
            await assert.rejects(run('pin-off', 'MAIN', 'EMP-901'), /this computer alone/);
        } finally { delete process.env[key]; }
    }

    assert.match((await run('pin-on', 'OPENSHOP')).stdout, /asks for a PIN/);
    assert.equal((await products(opened.data.token)).status, 401, 'sessions opened without a PIN end');
    assert.equal((await open('OPENSHOP')).data.pinOff, false);
    const log = await rawText(`SELECT doc FROM audit_logs WHERE store_id = '${store.id}'`);
    for (const line of [/PIN turned off/, /Opened without a PIN: Olu Owner/, /PIN turned back on/]) assert.match(log, line);
});

test('guessing gift card numbers locks the client out', async () => {
    let last;
    for (let i = 0; i < 6; i++) last = await request('POST', '/api/v1/gift-cards/balance', { token: ctx.cashier, body: { code: String(1000000000000000 + i) } });
    assert.equal(last.status, 429);
});

test('repeated wrong PINs lock the client out', async () => {
    let last;
    for (let i = 0; i < 6; i++) last = await request('POST', '/api/v1/auth/login', { body: { pin: '0000', storeCode: 'MAIN' } });
    assert.equal(last.status, 429);
});

const TEST_LIMIT_MS = 60000;
const limited = fn => {
    let timer;
    return Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('took too long')), TEST_LIMIT_MS); })]).finally(() => clearTimeout(timer));
};
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop().finally(() => process.exit(1))); // don't leave its database running

(async () => {
    await start({ durable: false }); // throwaway data doesn't need to survive a power cut
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    PORT = server.address().port;
    let failed = 0;
    for (const t of tests) {
        try {
            await limited(t.fn);
            console.log(`  ok   ${t.name}`);
        } catch (err) {
            failed++;
            console.log(`  FAIL ${t.name}\n       ${err.message}`);
        }
    }
    await stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})().catch(async err => {
    console.error(err);
    await stop().catch(() => {});
    process.exit(1);
});
