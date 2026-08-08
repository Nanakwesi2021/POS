const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'pos_database.json');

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

// Initial Staff Profiles
const INITIAL_USERS = [
    { id: "EMP-901", name: "Sarah Jenkins", email: "sarah.jenkins@omnipos.io", role: "Admin", pin: "1234", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?w=500&auto=format&fit=crop&q=60" },
    { id: "EMP-902", name: "Marcus Vance", email: "marcus.vance@omnipos.io", role: "Manager", pin: "2345", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=500&auto=format&fit=crop&q=60" },
    { id: "EMP-903", name: "Emily Watson", email: "emily.watson@omnipos.io", role: "Cashier", pin: "3456", password: "password123", status: "Active", avatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=500&auto=format&fit=crop&q=60" }
];

class PosDatabase {
    constructor() {
        this.data = {
            products: [...INITIAL_PRODUCTS],
            users: [...INITIAL_USERS],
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
            version: 1
        };
        this.load();
    }

    load() {
        try {
            if (fs.existsSync(DB_FILE)) {
                const raw = fs.readFileSync(DB_FILE, 'utf8');
                this.data = JSON.parse(raw);
            } else {
                this.save();
            }
        } catch (e) {
            console.error("Failed to read DB file, resetting to initial seed:", e.message);
            this.save();
        }
    }

    save() {
        try {
            fs.writeFileSync(DB_FILE, JSON.stringify(this.data, null, 2), 'utf8');
        } catch (e) {
            console.error("Failed to write DB file:", e.message);
        }
    }

    // Products Engine
    getProducts() {
        return this.data.products;
    }

    getProductById(id) {
        return this.data.products.find(p => p.id === Number(id));
    }

    getProductBySku(sku) {
        return this.data.products.find(p => p.sku.toLowerCase() === String(sku).toLowerCase());
    }

    updateProduct(id, updates) {
        const product = this.getProductById(id);
        if (!product) return null;
        Object.assign(product, updates);
        this.save();
        return product;
    }

    bulkUpdateProducts(productsList) {
        let updatedCount = 0;
        productsList.forEach(item => {
            const product = this.getProductById(item.id);
            if (product) {
                if (typeof item.price === 'number' && item.price >= 0) product.price = item.price;
                if (typeof item.stock === 'number' && item.stock >= 0) product.stock = item.stock;
                updatedCount++;
            }
        });
        if (updatedCount > 0) this.save();
        return updatedCount;
    }

    // Orders & Idempotency Engine
    createOrder(orderData) {
        const txNumber = String(orderData.txId || orderData.txNumber || Math.floor(10000 + Math.random() * 90000));
        
        // Idempotency check: if order already exists, return existing order to avoid double-charge
        const existing = this.data.orders.find(o => String(o.txNumber) === txNumber || String(o.txId) === txNumber);
        if (existing) {
            return { order: existing, alreadyProcessed: true };
        }

        // Deduct inventory atomically
        if (Array.isArray(orderData.items)) {
            orderData.items.forEach(item => {
                const prod = this.data.products.find(p => p.id === item.id || p.name === item.name);
                if (prod) {
                    prod.stock = Math.max(0, prod.stock - (item.qty || item.quantity || 1));
                }
            });
        }

        const newOrder = {
            id: 'ORD-' + Math.random().toString(36).substring(2, 9).toUpperCase(),
            txNumber,
            txId: txNumber,
            date: orderData.date || new Date().toISOString().split('T')[0],
            createdAt: new Date().toISOString(),
            items: orderData.items || [],
            subtotal: Number(orderData.subtotal) || 0,
            discount: Number(orderData.discount) || 0,
            discountCode: orderData.discountCode || null,
            tax: Number(orderData.tax) || 0,
            total: Number(orderData.total) || 0,
            customer: orderData.customer || "Guest Customer",
            paymentDetails: orderData.paymentDetails || [{ method: "Cash", amount: Number(orderData.total) || 0 }]
        };

        this.data.orders.unshift(newOrder);
        this.addAuditLog("FINANCIAL", `Completed sale #${txNumber} for $${newOrder.total.toFixed(2)}`, orderData.cashierId || "EMP-901");
        this.save();

        return { order: newOrder, alreadyProcessed: false };
    }

    getOrders() {
        return this.data.orders;
    }

    // Users & Auth
    getUsers() {
        return this.data.users.map(({ pin, password, ...safeUser }) => safeUser);
    }

    verifyPin(pin, requiredRole = null) {
        const matched = this.data.users.find(u => u.pin === String(pin).trim() && u.status === "Active");
        if (!matched) return null;

        if (requiredRole && requiredRole === "Administrator" && (matched.role !== "Admin" && matched.role !== "Administrator")) {
            return null; // Insufficient role
        }

        const { pin: p, password: pass, ...userWithoutSecrets } = matched;
        return userWithoutSecrets;
    }

    // Audit Logging
    addAuditLog(category, action, userId = "SYSTEM", severity = "INFO") {
        const entry = {
            id: 'LOG-' + Math.random().toString(36).substring(2, 9).toUpperCase(),
            timestamp: new Date().toISOString(),
            time: new Date().toTimeString().split(' ')[0],
            category,
            action,
            userId,
            severity
        };
        this.data.auditLogs.unshift(entry);
        if (this.data.auditLogs.length > 500) {
            this.data.auditLogs = this.data.auditLogs.slice(0, 500);
        }
        this.save();
        return entry;
    }

    getAuditLogs() {
        return this.data.auditLogs;
    }
}

module.exports = new PosDatabase();
