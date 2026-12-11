const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Run against a throwaway data directory so tests never touch the real database.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipos-test-'));
process.env.OMNIPOS_DATA_DIR = tmpDir;
process.env.OMNIPOS_DB_FILE = path.join(tmpDir, 'pos_database.json');

const { server } = require('./server');
const db = require('./db');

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
                resolve({ status: res.statusCode, data: json, headers: res.headers });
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
    const login = await request('POST', '/api/v1/auth/login', { body: { pin } });
    assert.equal(login.status, 200, `login ${pin}: ${JSON.stringify(login.data)}`);
    if (!login.data.mustChangePin) return login.data.token;
    const changed = await request('POST', '/api/v1/auth/change-pin', { token: login.data.token, body: { currentPin: pin, newPin } });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    return changed.data.token;
}

function saleBody(txId, lines, extra = {}) {
    const q = db.quote(lines, extra.discountCode);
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
    const stored = fs.readFileSync(process.env.OMNIPOS_DB_FILE, 'utf8');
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
    const r = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: saleBody('TX-NOSHIFT', [{ sku: 'CMS-005', qty: 1 }]) });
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
    const body = saleBody('TX-CHEAT', [{ sku: 'SW4-004', qty: 1 }]);
    body.subtotal = 1; body.tax = 0.09; body.total = 1.09; body.paymentDetails = [{ method: 'Cash', amount: 1.09 }];
    const r = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'PRICE_MISMATCH');
});

test('sale gets a sequential receipt number, deducts stock, returns change, and is idempotent', async () => {
    const before = db.getProductBySku('CMS-005').stock;
    const body = saleBody('TX-1', [{ sku: 'CMS-005', qty: 2 }]);
    body.paymentDetails = [{ method: 'Cash', amount: 100 }];
    const first = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.order.receiptNo, 'R-000001');
    assert.equal(first.data.order.change, 26.22);
    assert.equal(db.getProductBySku('CMS-005').stock, before - 2);
    const replay = await request('POST', '/api/v1/orders', { token: ctx.cashier, body });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);
    assert.equal(db.getProductBySku('CMS-005').stock, before - 2);
    ctx.saleReceipt = first.data.order.receiptNo;
});

test('payments must cover the total and only cash may exceed it', async () => {
    const short = saleBody('TX-SHORT', [{ sku: 'CMS-005', qty: 1 }]);
    short.paymentDetails = [{ method: 'Card', amount: 1 }];
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, body: short })).status, 400);
    const over = saleBody('TX-OVERCARD', [{ sku: 'CMS-005', qty: 1 }]);
    over.paymentDetails = [{ method: 'Card', amount: 500 }];
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, body: over })).status, 400);
});

test('offline sync keeps sales with old prices but flags them, and rejects bad records', async () => {
    const stale = saleBody('TX-OFF-1', [{ sku: 'BTS-006', qty: 1 }]);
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
    const approval = await request('POST', '/api/v1/auth/verify-pin', { body: { pin: '8152', requiredRole: 'Manager', actionLabel: 'Pay out' } });
    assert.equal(approval.status, 200);
    const withApproval = await request('POST', `/api/v1/shifts/${ctx.shiftId}/cash`, {
        token: ctx.cashier, headers: { 'X-Approval-Token': approval.data.approvalToken }, body: { type: 'out', amount: 10, reason: 'Milk' }
    });
    assert.equal(withApproval.status, 201);
});

// ---------------------------------------------------------------- refunds

test('refund needs manager approval, restocks, and cannot exceed what was sold', async () => {
    const before = db.getProductBySku('CMS-005').stock;
    const noApproval = await request('POST', `/api/v1/orders/${ctx.saleReceipt}/refund`, { token: ctx.cashier, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'Chipped', method: 'Cash' } });
    assert.equal(noApproval.status, 403);
    const ok = await request('POST', `/api/v1/orders/${ctx.saleReceipt}/refund`, { token: ctx.manager, body: { lines: [{ sku: 'CMS-005', qty: 1 }], reason: 'Chipped', method: 'Cash' } });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.refund.amount, 36.89); // 34 + 8.5% tax
    assert.equal(ok.data.order.status, 'partially_refunded');
    assert.equal(db.getProductBySku('CMS-005').stock, before + 1);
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

// ---------------------------------------------------------------- audit, transport, abuse

test('audit log is hash-chained and detects tampering', async () => {
    const ok = await request('GET', '/api/v1/audit/verify', { token: ctx.manager });
    assert.equal(ok.data.integrity.valid, true);
    const entry = db.data.auditLogs[3];
    const original = entry.action;
    entry.action = 'nothing to see here';
    const broken = await request('GET', '/api/v1/audit/verify', { token: ctx.manager });
    assert.equal(broken.data.integrity.valid, false);
    entry.action = original;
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

test('repeated wrong PINs lock the client out', async () => {
    let last;
    for (let i = 0; i < 6; i++) last = await request('POST', '/api/v1/auth/login', { body: { pin: '0000' } });
    assert.equal(last.status, 429);
});

(async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    PORT = server.address().port;
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`  ok   ${t.name}`);
        } catch (err) {
            failed++;
            console.log(`  FAIL ${t.name}\n       ${err.message}`);
        }
    }
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exit(failed ? 1 : 0);
})();
