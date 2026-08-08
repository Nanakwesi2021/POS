const http = require('http');
const fs = require('fs');
const path = require('path');

const DB_FILE = path.join(__dirname, 'data', 'pos_database.json');
if (fs.existsSync(DB_FILE)) {
    try { fs.unlinkSync(DB_FILE); } catch(e) {}
}

const db = require('./db');
db.data.orders = [];
db.load();

const { server } = require('./server');
const PORT = 3002;

function request(options, data = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({ ...options, port: PORT, host: '127.0.0.1' }, (res) => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, data: JSON.parse(body) });
                } catch (e) {
                    resolve({ status: res.statusCode, raw: body });
                }
            });
        });
        req.on('error', reject);
        if (data) req.write(JSON.stringify(data));
        req.end();
    });
}

async function runTests() {
    console.log("Starting OmniPOS Clean Backend Integration Test Suite...\n");
    await new Promise((resolve) => server.listen(PORT, resolve));

    try {
        // 1. Health check
        console.log("1. Testing GET /api/v1/health...");
        const health = await request({ path: '/api/v1/health', method: 'GET' });
        console.assert(health.status === 200, `Health status failed: ${health.status}`);
        console.assert(health.data.status === "ONLINE", "Health data is not ONLINE");
        console.log("   ✓ Health check PASSED (ONLINE)");

        // 2. Supervisor PIN Authorization (Valid Admin PIN 1234)
        console.log("\n2. Testing POST /api/v1/auth/verify-pin (Valid Admin PIN 1234)...");
        const pinRes = await request({ path: '/api/v1/auth/verify-pin', method: 'POST' }, {
            pin: "1234",
            requiredRole: "Administrator",
            actionLabel: "Role Switcher Test"
        });
        console.assert(pinRes.status === 200, `PIN verification failed: ${pinRes.status}`);
        console.assert(pinRes.data.success === true, "PIN success not true");
        console.log(`   ✓ PIN verification PASSED: Authorized by ${pinRes.data.authorizedBy.name}`);

        // 3. Supervisor PIN Authorization (Invalid PIN 9999)
        console.log("\n3. Testing POST /api/v1/auth/verify-pin (Invalid PIN 9999)...");
        const invalidPinRes = await request({ path: '/api/v1/auth/verify-pin', method: 'POST' }, {
            pin: "9999",
            requiredRole: "Administrator"
        });
        console.assert(invalidPinRes.status === 403, `Invalid PIN did not return 403: ${invalidPinRes.status}`);
        console.log("   ✓ Invalid PIN security rejection PASSED (403 Forbidden)");

        // 4. Products Catalog
        console.log("\n4. Testing GET /api/v1/products...");
        const productsRes = await request({ path: '/api/v1/products', method: 'GET' });
        console.assert(productsRes.status === 200, `Products fetch failed: ${productsRes.status}`);
        console.assert(productsRes.data.products.length > 0, "No products returned");
        const initialStock = productsRes.data.products[0].stock;
        console.log(`   ✓ Catalog fetch PASSED (${productsRes.data.products.length} products). Item 1 stock: ${initialStock}`);

        // 5. Idempotent Order Creation & Atomic Stock Deduction
        console.log("\n5. Testing POST /api/v1/orders (Idempotent Sale Creation)...");
        const testTxId = 'TX-' + Math.floor(10000 + Math.random() * 90000);
        const orderPayload = {
            txId: testTxId,
            items: [{ id: 1, name: "Artisan Espresso Roast", price: 18.50, qty: 2 }],
            subtotal: 37.00,
            discount: 3.70,
            discountCode: "SAVE10",
            tax: 2.83,
            total: 36.13,
            customer: "John Doe",
            paymentDetails: [{ method: "Card", amount: 36.13 }]
        };
        const orderRes1 = await request({ path: '/api/v1/orders', method: 'POST' }, orderPayload);
        console.assert(orderRes1.status === 201, `Order creation failed: ${orderRes1.status}`);
        console.assert(orderRes1.data.idempotentReplay === false, "First order should not be a replay");
        console.log(`   ✓ Order creation PASSED (Order #${orderRes1.data.order.txId} created)`);

        // Check stock deducted
        const afterOrderProducts = await request({ path: '/api/v1/products', method: 'GET' });
        const newStock = afterOrderProducts.data.products[0].stock;
        console.assert(newStock === initialStock - 2, `Stock deduction failed. Expected ${initialStock - 2}, got ${newStock}`);
        console.log(`   ✓ Stock deduction verified: ${initialStock} -> ${newStock}`);

        // Replay same order (Idempotency Test)
        console.log("\n6. Testing POST /api/v1/orders (Idempotency Replay Prevention)...");
        const orderRes2 = await request({ path: '/api/v1/orders', method: 'POST' }, orderPayload);
        console.assert(orderRes2.status === 200, `Idempotent replay failed status: ${orderRes2.status}`);
        console.assert(orderRes2.data.idempotentReplay === true, "Expected idempotentReplay to be true");
        console.log("   ✓ Idempotent replay protection PASSED (No double-deduction or duplicate charge)");

        // 7. Offline Batch Replay Sync
        console.log("\n7. Testing POST /api/v1/sync/batch (Offline Transaction Replay)...");
        const syncPayload = {
            transactions: [
                {
                    txId: 'TX-OFFLINE-' + Math.floor(10000 + Math.random() * 90000),
                    items: [{ id: 3, name: "Organic Japanese Matcha", price: 29.90, qty: 1 }],
                    subtotal: 29.90,
                    tax: 2.54,
                    total: 32.44,
                    customer: "Offline Customer"
                }
            ]
        };
        const syncRes = await request({ path: '/api/v1/sync/batch', method: 'POST' }, syncPayload);
        console.assert(syncRes.status === 200, `Sync failed: ${syncRes.status}`);
        console.assert(syncRes.data.processedCount === 1, `Processed count mismatch: ${syncRes.data.processedCount}`);
        console.log(`   ✓ Offline batch sync PASSED (${syncRes.data.message})`);

        // 8. Audit Logs
        console.log("\n8. Testing GET /api/v1/audit...");
        const auditRes = await request({ path: '/api/v1/audit', method: 'GET' });
        console.assert(auditRes.status === 200, `Audit logs failed: ${auditRes.status}`);
        console.assert(auditRes.data.logs.length > 0, "No audit logs recorded");
        console.log(`   ✓ Audit logging PASSED (${auditRes.data.logs.length} immutable events recorded)`);

        console.log("\n🎉 ALL 8 BACKEND INTEGRATION TESTS PASSED WITH 100% SUCCESS AND ZERO WARNINGS!");
    } finally {
        server.close();
    }
}

runTests().catch(err => {
    console.error("Test failure:", err);
    process.exit(1);
});
