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

let PORT;

function request(method, urlPath, { body, token, raw, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body || raw ? { 'Content-Type': 'application/json' } : {}),
            ...headers
        } }, res => {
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

test('health is public', async () => {
    const r = await request('GET', '/api/v1/health');
    assert.equal(r.status, 200);
    assert.equal(r.data.status, 'ONLINE');
});

test('protected routes reject anonymous requests', async () => {
    for (const [m, p] of [['GET', '/api/v1/products'], ['POST', '/api/v1/orders'], ['GET', '/api/v1/orders'],
        ['POST', '/api/v1/sync/batch'], ['GET', '/api/v1/audit'], ['GET', '/api/v1/auth/users'], ['GET', '/api/v1/events']]) {
        const r = await request(m, p, { body: m === 'POST' ? {} : undefined });
        assert.equal(r.status, 401, `${m} ${p} should be 401, got ${r.status}`);
    }
});

test('forged unsigned token is rejected', async () => {
    const forged = Buffer.from(JSON.stringify({ sub: 'EMP-901', role: 'Admin', exp: Date.now() + 1e6 })).toString('base64url') + '.AAAA';
    const r = await request('GET', '/api/v1/orders', { token: forged });
    assert.equal(r.status, 401);
});

test('PIN login issues a token and never returns credentials', async () => {
    const admin = await request('POST', '/api/v1/auth/login', { body: { pin: '1234' } });
    assert.equal(admin.status, 200);
    assert.ok(admin.data.token);
    assert.equal(admin.data.user.pin, undefined);
    assert.equal(admin.data.user.pinHash, undefined);
    ctx.admin = admin.data.token;

    const cashier = await request('POST', '/api/v1/auth/login', { body: { pin: '3456' } });
    assert.equal(cashier.status, 200);
    ctx.cashier = cashier.data.token;
});

test('stored database holds hashes, not plaintext credentials', async () => {
    const stored = fs.readFileSync(process.env.OMNIPOS_DB_FILE, 'utf8');
    assert.ok(!/"pin"\s*:/.test(stored));
    assert.ok(!/"password"\s*:/.test(stored));
    assert.ok(stored.includes('scrypt$'));
});

test('role checks: cashier cannot bulk-edit, read orders or list users', async () => {
    assert.equal((await request('PUT', '/api/v1/products/bulk', { token: ctx.cashier, body: { products: [] } })).status, 403);
    assert.equal((await request('GET', '/api/v1/orders', { token: ctx.cashier })).status, 403);
    assert.equal((await request('GET', '/api/v1/auth/users', { token: ctx.cashier })).status, 403);
    const users = await request('GET', '/api/v1/auth/users', { token: ctx.admin });
    assert.equal(users.status, 200);
    assert.ok(users.data.users.every(u => !u.pinHash && !u.passwordHash));
});

test('supervisor PIN: valid admin passes, cashier PIN is refused for admin actions', async () => {
    const ok = await request('POST', '/api/v1/auth/verify-pin', { body: { pin: '1234', requiredRole: 'Administrator' } });
    assert.equal(ok.status, 200);
    const denied = await request('POST', '/api/v1/auth/verify-pin', { body: { pin: '3456', requiredRole: 'Administrator' } });
    assert.equal(denied.status, 403);
});

test('order creation deducts stock and is idempotent', async () => {
    const before = (await request('GET', '/api/v1/products', { token: ctx.cashier })).data.products[0].stock;
    const order = {
        txId: 'TX-TEST-1',
        items: [{ id: 1, name: 'Artisan Espresso Roast', price: 18.5, qty: 2 }],
        subtotal: 37, discount: 3.7, tax: 2.83, total: 36.13,
        paymentDetails: [{ method: 'Card', amount: 36.13 }]
    };
    const first = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: order });
    assert.equal(first.status, 201);
    assert.equal(first.data.order.cashierId, 'EMP-903');
    const after = (await request('GET', '/api/v1/products', { token: ctx.cashier })).data.products[0].stock;
    assert.equal(after, before - 2);

    const replay = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: order });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.idempotentReplay, true);
    const afterReplay = (await request('GET', '/api/v1/products', { token: ctx.cashier })).data.products[0].stock;
    assert.equal(afterReplay, after);
});

test('order validation rejects bad quantities and mismatched totals', async () => {
    const negQty = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: { items: [{ id: 1, qty: -5 }], subtotal: 0, tax: 0, total: 0 } });
    assert.equal(negQty.status, 400);
    const badTotal = await request('POST', '/api/v1/orders', { token: ctx.cashier, body: { items: [{ id: 1, qty: 1 }], subtotal: 10, tax: 1, total: 0.01 } });
    assert.equal(badTotal.status, 400);
});

test('sync batch processes valid transactions and reports rejects without crashing', async () => {
    const r = await request('POST', '/api/v1/sync/batch', { token: ctx.cashier, body: { transactions: [
        { txId: 'TX-OFF-1', items: [{ id: 3, qty: 1, price: 29.9 }], subtotal: 29.9, tax: 2.54, total: 32.44 },
        null,
        { txId: 'TX-OFF-2', items: 'nope' }
    ] } });
    assert.equal(r.status, 200);
    assert.equal(r.data.processedCount, 1);
    assert.equal(r.data.rejected.length, 2);
    assert.equal((await request('GET', '/api/v1/health')).status, 200, 'server must still be up');
});

test('malformed and oversized bodies are refused', async () => {
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: '{not json' })).status, 400);
    assert.equal((await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: '[1,2]' })).status, 400);
    const big = await request('POST', '/api/v1/orders', { token: ctx.cashier, raw: JSON.stringify({ pad: 'x'.repeat(1100000) }) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
});

test('audit entries use the token identity, not the body', async () => {
    const r = await request('POST', '/api/v1/audit', { token: ctx.cashier, body: { action: 'test', userId: 'EMP-901' } });
    assert.equal(r.status, 201);
    assert.equal(r.data.entry.userId, 'EMP-903');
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
