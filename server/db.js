const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashSecret, verifySecret, DATA_DIR } = require('./security');

const DB_FILE = process.env.OMNIPOS_DB_FILE || path.join(DATA_DIR, 'pos_database.json');
const MAX_ITEMS_PER_ORDER = 500;
const MAX_QTY_PER_LINE = 10000;

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Initial Sample Retail Catalog
const INITIAL_PRODUCTS = [
    { id: 1, sku: "CFE-001", barcode: "789123001", name: "Artisan Espresso Roast", category: "Beverages", price: 18.50, cost: 8.00, stock: 45, image: "https://images.unsplash.com/photo-1559056199-641a0ac8b55e?w=500&auto=format&fit=crop&q=60" },
    { id: 2, sku: "APP-002", barcode: "789123002", name: "Cold Brew Glass Carafe", category: "Appliances", price: 42.00, cost: 20.00, stock: 18, image: "https://images.unsplash.com/photo-1517668808822-9ebb02f2a0e6?w=500&auto=format&fit=crop&q=60" },
    { id: 3, sku: "TEA-003", barcode: "789123003", name: "Organic Japanese Matcha", category: "Beverages", price: 29.90, cost: 12.50, stock: 32, image: "https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=500&auto=format&fit=crop&q=60" },
    { id: 4, sku: "LBC-004", barcode: "789123004", name: "Leather Travel Tumbler", category: "Merchandise", price: 34.00, cost: 14.00, stock: 8, image: "https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=500&auto=format&fit=crop&q=60" },
    { id: 5, sku: "SNK-005", barcode: "789123005", name: "Gluten-Free Almond Biscotti", category: "Bakery", price: 6.50, cost: 2.20, stock: 60, image: "https://images.unsplash.com/photo-1509440159596-0249088772ff?w=500&auto=format&fit=crop&q=60" },
    { id: 6, sku: "APP-006", barcode: "789123006", name: "Precision Coffee Scale", category: "Appliances", price: 58.00, cost: 28.00, stock: 14, image: "https://images.unsplash.com/photo-1520970014086-2208d157c9e2?w=500&auto=format&fit=crop&q=60" },
    { id: 7, sku: "TEA-007", barcode: "789123007", name: "Earl Grey Reserve Tin", category: "Beverages", price: 22.00, cost: 9.00, stock: 25, image: "https://images.unsplash.com/photo-1597481499750-3e6b22637e12?w=500&auto=format&fit=crop&q=60" },
    { id: 8, sku: "SNK-008", barcode: "789123008", name: "Dark Chocolate Espresso Beans", category: "Bakery", price: 12.00, cost: 4.50, stock: 40, image: "https://images.unsplash.com/photo-1548848221-0c2e497ed557?w=500&auto=format&fit=crop&q=60" }
];

// Initial Staff Profiles. Demo credentials only: they are hashed before being
// stored and must be changed after first login.
const INITIAL_USERS = [
    { id: "EMP-901", name: "Sarah Jenkins", email: "sarah.jenkins@omnipos.io", role: "Admin", pin: "1234", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=500&auto=format&fit=crop&q=60" },
    { id: "EMP-902", name: "Marcus Vance", email: "marcus.vance@omnipos.io", role: "Manager", pin: "2345", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=500&auto=format&fit=crop&q=60" },
    { id: "EMP-903", name: "Emily Watson", email: "emily.watson@omnipos.io", role: "Cashier", pin: "3456", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=500&auto=format&fit=crop&q=60" }
];

function money(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

function cleanText(value, max = 200) {
    return String(value ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, max);
}

/** Moves plaintext pin/password fields to scrypt hashes. Returns true if anything changed. */
function hashUserCredentials(user) {
    let changed = false;
    if (user.pin !== undefined) {
        user.pinHash = hashSecret(user.pin);
        delete user.pin;
        changed = true;
    }
    if (user.password !== undefined) {
        user.passwordHash = hashSecret(user.password);
        delete user.password;
        changed = true;
    }
    return changed;
}

function publicUser(user) {
    const { pinHash, passwordHash, pin, password, ...safe } = user;
    return safe;
}

class PosDatabase {
    constructor() {
        this.data = this.seed();
        this.load();
    }

    seed() {
        const users = INITIAL_USERS.map(u => ({ ...u }));
        users.forEach(hashUserCredentials);
        return {
            products: INITIAL_PRODUCTS.map(p => ({ ...p })),
            users,
            orders: [],
            auditLogs: [],
            storeProfile: {
                name: "OmniPOS Flagship Store",
                address: "100 Broadway, Suite 400, New York, NY 10005",
                phone: "+1 (555) 019-2831",
                taxRate: 8.5,
                currency: "USD",
                timezone: "America/New_York"
            },
            version: 2
        };
    }

    load() {
        if (!fs.existsSync(DB_FILE)) {
            this.save();
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (e) {
            // Never overwrite a file we could not read: keep it for recovery and refuse to start.
            const backup = `${DB_FILE}.corrupt-${Date.now()}`;
            fs.copyFileSync(DB_FILE, backup);
            throw new Error(`Database file is unreadable (${e.message}). A copy was saved to ${backup}.`);
        }
        this.data = { ...this.seed(), ...parsed };
        let migrated = false;
        this.data.users.forEach(u => { if (hashUserCredentials(u)) migrated = true; });
        if (migrated) this.save();
    }

    save() {
        // Write to a temp file and rename so a crash mid-write cannot truncate the database.
        const dir = path.dirname(DB_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = `${DB_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, DB_FILE);
    }

    // Products
    getProducts() {
        return this.data.products;
    }

    getProductById(id) {
        return this.data.products.find(p => p.id === Number(id));
    }

    getProductBySku(sku) {
        return this.data.products.find(p => p.sku.toLowerCase() === String(sku).toLowerCase());
    }

    bulkUpdateProducts(productsList) {
        let updatedCount = 0;
        productsList.slice(0, 5000).forEach(item => {
            const product = item && this.getProductById(item.id);
            if (!product) return;
            const price = money(item.price);
            if (typeof item.price === 'number' && price !== null) product.price = price;
            if (Number.isInteger(item.stock) && item.stock >= 0) product.stock = item.stock;
            updatedCount++;
        });
        if (updatedCount > 0) this.save();
        return updatedCount;
    }

    // Orders

    /** Returns an error string, or null when the order payload is acceptable. */
    validateOrder(orderData) {
        if (!orderData || typeof orderData !== 'object') return 'Order must be an object';
        const { items } = orderData;
        if (!Array.isArray(items) || items.length === 0) return 'Order items cannot be empty';
        if (items.length > MAX_ITEMS_PER_ORDER) return `An order may contain at most ${MAX_ITEMS_PER_ORDER} lines`;
        for (const item of items) {
            if (!item || typeof item !== 'object') return 'Each item must be an object';
            const qty = item.qty ?? item.quantity ?? 1;
            if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) return 'Item quantity must be a positive whole number';
            if (item.price !== undefined && money(item.price) === null) return 'Item price must be a non-negative number';
        }
        for (const field of ['subtotal', 'discount', 'tax', 'total']) {
            if (orderData[field] !== undefined && money(orderData[field]) === null) return `${field} must be a non-negative number`;
        }
        const subtotal = money(orderData.subtotal) ?? 0;
        const discount = money(orderData.discount) ?? 0;
        const tax = money(orderData.tax) ?? 0;
        const total = money(orderData.total) ?? 0;
        if (discount > subtotal) return 'Discount cannot exceed subtotal';
        if (Math.abs(subtotal - discount + tax - total) > 0.05) return 'Order total does not match subtotal - discount + tax';
        return null;
    }

    createOrder(orderData, cashierId) {
        const providedId = orderData.txId ?? orderData.txNumber;
        const txNumber = providedId !== undefined && providedId !== null && String(providedId).trim()
            ? cleanText(providedId, 64)
            : `TX-${crypto.randomUUID()}`;

        // Idempotency: a replayed transaction id returns the stored order without charging or deducting again.
        const existing = this.data.orders.find(o => o.txNumber === txNumber);
        if (existing) {
            return { order: existing, alreadyProcessed: true };
        }

        const items = orderData.items.map(item => ({
            id: item.id,
            sku: item.sku ? cleanText(item.sku, 40) : undefined,
            name: cleanText(item.name, 120),
            price: money(item.price) ?? 0,
            qty: item.qty ?? item.quantity ?? 1
        }));

        items.forEach(item => {
            // Registers and the server may number products differently, so the SKU wins when present.
            const prod = item.sku ? this.getProductBySku(item.sku) : (item.id !== undefined ? this.getProductById(item.id) : null);
            if (prod) prod.stock = Math.max(0, prod.stock - item.qty);
        });

        const total = money(orderData.total) ?? 0;
        const payments = Array.isArray(orderData.paymentDetails) && orderData.paymentDetails.length
            ? orderData.paymentDetails.slice(0, 10).map(p => ({ method: cleanText(p && p.method, 30) || 'Cash', amount: money(p && p.amount) ?? 0 }))
            : [{ method: 'Cash', amount: total }];

        const newOrder = {
            id: `ORD-${crypto.randomUUID()}`,
            txNumber,
            txId: txNumber,
            date: new Date().toISOString().split('T')[0],
            createdAt: new Date().toISOString(),
            cashierId,
            items,
            subtotal: money(orderData.subtotal) ?? 0,
            discount: money(orderData.discount) ?? 0,
            discountCode: orderData.discountCode ? cleanText(orderData.discountCode, 40) : null,
            tax: money(orderData.tax) ?? 0,
            total,
            customer: cleanText(orderData.customer, 120) || 'Guest Customer',
            paymentDetails: payments
        };

        this.data.orders.unshift(newOrder);
        this.addAuditLog('FINANCIAL', `Completed sale #${txNumber} for $${total.toFixed(2)}`, cashierId, 'INFO', false);
        this.save();

        return { order: newOrder, alreadyProcessed: false };
    }

    getOrders() {
        return this.data.orders;
    }

    // Users & auth
    getUsers() {
        return this.data.users.map(publicUser);
    }

    getUserById(id) {
        const user = this.data.users.find(u => u.id === id && u.status === 'Active');
        return user ? publicUser(user) : null;
    }

    verifyPin(pin) {
        const value = String(pin ?? '').trim();
        if (!/^\d{4,8}$/.test(value)) return null;
        const matched = this.data.users.find(u => u.status === 'Active' && verifySecret(value, u.pinHash));
        return matched ? publicUser(matched) : null;
    }

    verifyPassword(email, password) {
        const matched = this.data.users.find(u => u.status === 'Active' && u.email.toLowerCase() === String(email).toLowerCase());
        if (!matched || !verifySecret(String(password ?? ''), matched.passwordHash)) return null;
        return publicUser(matched);
    }

    // Audit log
    addAuditLog(category, action, userId = 'SYSTEM', severity = 'INFO', persist = true) {
        const now = new Date();
        const entry = {
            id: `LOG-${crypto.randomUUID()}`,
            timestamp: now.toISOString(),
            time: now.toTimeString().split(' ')[0],
            category: cleanText(category, 30),
            action: cleanText(action, 500),
            userId: cleanText(userId, 40),
            severity: cleanText(severity, 10)
        };
        this.data.auditLogs.unshift(entry);
        if (this.data.auditLogs.length > 500) {
            this.data.auditLogs = this.data.auditLogs.slice(0, 500);
        }
        if (persist) this.save();
        return entry;
    }

    getAuditLogs() {
        return this.data.auditLogs;
    }
}

module.exports = new PosDatabase();
