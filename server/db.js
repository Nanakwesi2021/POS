const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashSecret, verifySecret, hasRole, DATA_DIR } = require('./security');
const { HttpError } = require('./errors');
const { SEED_PRODUCTS, SEED_USERS, SEED_PROMOTIONS, SEED_STORE } = require('./seed');

const DB_FILE = process.env.OMNIPOS_DB_FILE || path.join(DATA_DIR, 'pos_database.json');
const SCHEMA_VERSION = 3;
const MAX_ITEMS_PER_ORDER = 500;
const MAX_QTY_PER_LINE = 10000;
const MAX_AUDIT_ENTRIES = 20000;
const PAYMENT_METHODS = ['Cash', 'Card', 'Mobile Money', 'Gift Card'];
const ROLES = ['Cashier', 'Manager', 'Admin'];
const STOCK_REASONS = ['received', 'count', 'damaged', 'theft', 'return', 'other'];
const GENESIS_HASH = '0'.repeat(64);

// ---- helpers ----

// All money is handled in integer cents to avoid floating-point drift.
const cents = value => Math.round(Number(value) * 100);
const dollars = c => Math.round(c) / 100;

function isMoney(value) {
    const n = Number(value);
    return value !== null && value !== '' && Number.isFinite(n) && n >= 0 && n < 1e9;
}

function cleanText(value, max = 200) {
    return String(value ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
}

function uid(prefix) {
    return `${prefix}-${crypto.randomUUID()}`;
}

function today() {
    return new Date().toISOString().slice(0, 10);
}

/** Rejects PINs that are easy to guess. */
function checkPinStrength(pin) {
    if (!/^\d{4,8}$/.test(pin)) throw new HttpError(400, 'PIN must be 4 to 8 digits');
    if (/^(\d)\1+$/.test(pin)) throw new HttpError(400, 'PIN cannot repeat one digit');
    const ascending = '01234567890123456789';
    const descending = '98765432109876543210';
    if (ascending.includes(pin) || descending.includes(pin)) throw new HttpError(400, 'PIN cannot be a run of consecutive digits');
}

function publicUser(user) {
    const { pinHash, passwordHash, pin, password, tokenVersion, ...safe } = user;
    return safe;
}

function hashAuditEntry(entry) {
    const { hash, ...body } = entry;
    return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

class PosDatabase {
    constructor() {
        this.data = this.seed();
        this.load();
    }

    seed() {
        const users = SEED_USERS.map(u => {
            const { pin, ...rest } = u;
            return { ...rest, pinHash: hashSecret(pin), mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString() };
        });
        return {
            version: SCHEMA_VERSION,
            store: { ...SEED_STORE },
            products: SEED_PRODUCTS.map(p => ({ ...p, active: true })),
            promotions: SEED_PROMOTIONS.map(p => ({ ...p })),
            users,
            orders: [],
            refunds: [],
            shifts: [],
            stockMovements: [],
            auditLogs: [],
            counters: { receipt: 0, refund: 0 }
        };
    }

    load() {
        if (!fs.existsSync(DB_FILE)) {
            this.addAuditLog('SYSTEM', 'Database created', 'SYSTEM', 'INFO', false);
            this.save();
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (e) {
            const backup = `${DB_FILE}.corrupt-${Date.now()}`;
            fs.copyFileSync(DB_FILE, backup);
            throw new Error(`Database file is unreadable (${e.message}). A copy was saved to ${backup}.`);
        }

        if (!parsed.version || parsed.version < SCHEMA_VERSION) {
            // Older files used a different catalog and staff list. Keep them, start a fresh store.
            const backup = DB_FILE.replace(/\.json$/, `.v${parsed.version || 1}-backup-${Date.now()}.json`);
            fs.copyFileSync(DB_FILE, backup);
            console.warn(`Older database format found. Saved it to ${backup} and created a new store.`);
            this.data = this.seed();
            this.addAuditLog('SYSTEM', `Upgraded database; previous file kept as ${path.basename(backup)}`, 'SYSTEM', 'WARN', false);
            this.save();
            return;
        }
        this.data = { ...this.seed(), ...parsed };
    }

    save() {
        const dir = path.dirname(DB_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = `${DB_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, DB_FILE);
    }

    nextNumber(counter, prefix) {
        this.data.counters[counter] = (this.data.counters[counter] || 0) + 1;
        return `${prefix}-${String(this.data.counters[counter]).padStart(6, '0')}`;
    }

    // =====================================================================
    // Store settings
    // =====================================================================

    getStore() {
        return this.data.store;
    }

    updateStore(updates, actor) {
        const store = this.data.store;
        const text = ['name', 'branchCode', 'taxId', 'address', 'phone', 'receiptFooter'];
        text.forEach(k => { if (updates[k] !== undefined) store[k] = cleanText(updates[k], 200); });
        if (updates.taxRate !== undefined) {
            const rate = Number(updates.taxRate);
            if (!Number.isFinite(rate) || rate < 0 || rate > 50) throw new HttpError(400, 'Tax rate must be between 0 and 50');
            store.taxRate = rate;
        }
        if (updates.maxDiscountPercent !== undefined) {
            const max = Number(updates.maxDiscountPercent);
            if (!Number.isFinite(max) || max < 0 || max > 100) throw new HttpError(400, 'Max discount must be between 0 and 100');
            store.maxDiscountPercent = max;
        }
        if (updates.currency !== undefined) {
            if (!/^[A-Z]{3}$/.test(updates.currency)) throw new HttpError(400, 'Currency must be a 3-letter code');
            store.currency = updates.currency;
        }
        this.addAuditLog('CONFIG', 'Store settings updated', actor, 'INFO', false);
        this.save();
        return store;
    }

    // =====================================================================
    // Catalog and stock
    // =====================================================================

    getProducts({ includeInactive = false } = {}) {
        return includeInactive ? this.data.products : this.data.products.filter(p => p.active !== false);
    }

    getProductBySku(sku) {
        const key = String(sku ?? '').toLowerCase();
        return this.data.products.find(p => p.sku.toLowerCase() === key || (p.barcode && p.barcode === String(sku)));
    }

    getProductById(id) {
        return this.data.products.find(p => p.id === Number(id));
    }

    createProduct(input, actor) {
        const sku = cleanText(input.sku, 40).toUpperCase();
        const name = cleanText(input.name, 120);
        if (!/^[A-Z0-9-]{2,40}$/.test(sku)) throw new HttpError(400, 'SKU must be 2-40 letters, digits or dashes');
        if (!name) throw new HttpError(400, 'Product name is required');
        if (!isMoney(input.price)) throw new HttpError(400, 'Price must be a non-negative number');
        if (this.getProductBySku(sku)) throw new HttpError(409, `SKU ${sku} already exists`);
        const stock = Number.isInteger(input.stock) && input.stock >= 0 ? input.stock : 0;
        const product = {
            id: Math.max(0, ...this.data.products.map(p => p.id)) + 1,
            sku,
            barcode: cleanText(input.barcode, 40) || null,
            name,
            category: cleanText(input.category, 60) || 'General',
            price: dollars(cents(input.price)),
            cost: isMoney(input.cost) ? dollars(cents(input.cost)) : 0,
            stock,
            reorderLevel: Number.isInteger(input.reorderLevel) && input.reorderLevel >= 0 ? input.reorderLevel : 5,
            image: /^https:\/\//.test(input.image || '') ? String(input.image).slice(0, 2000) : '',
            active: true
        };
        this.data.products.push(product);
        if (stock > 0) this.recordStockMovement(product, stock, 'received', 'Opening stock', actor);
        this.addAuditLog('INVENTORY', `Product created: ${product.name} (${sku})`, actor, 'INFO', false);
        this.save();
        return product;
    }

    updateProduct(sku, updates, actor) {
        const product = this.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        const changes = [];
        if (updates.name !== undefined) { product.name = cleanText(updates.name, 120) || product.name; changes.push('name'); }
        if (updates.category !== undefined) { product.category = cleanText(updates.category, 60) || product.category; changes.push('category'); }
        if (updates.barcode !== undefined) { product.barcode = cleanText(updates.barcode, 40) || null; changes.push('barcode'); }
        if (updates.price !== undefined) {
            if (!isMoney(updates.price)) throw new HttpError(400, 'Price must be a non-negative number');
            changes.push(`price ${product.price} -> ${dollars(cents(updates.price))}`);
            product.price = dollars(cents(updates.price));
        }
        if (updates.cost !== undefined) {
            if (!isMoney(updates.cost)) throw new HttpError(400, 'Cost must be a non-negative number');
            product.cost = dollars(cents(updates.cost));
            changes.push('cost');
        }
        if (updates.reorderLevel !== undefined) {
            if (!Number.isInteger(updates.reorderLevel) || updates.reorderLevel < 0) throw new HttpError(400, 'Reorder level must be a whole number');
            product.reorderLevel = updates.reorderLevel;
            changes.push('reorder level');
        }
        if (updates.active !== undefined) { product.active = Boolean(updates.active); changes.push(product.active ? 'reactivated' : 'archived'); }
        // Stock is never set directly here: use adjustStock so every change has a reason.
        this.addAuditLog('INVENTORY', `Product ${product.sku} updated: ${changes.join(', ') || 'no changes'}`, actor, 'INFO', false);
        this.save();
        return product;
    }

    adjustStock(sku, delta, reason, note, actor) {
        const product = this.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1e6) throw new HttpError(400, 'Adjustment must be a non-zero whole number');
        if (!STOCK_REASONS.includes(reason)) throw new HttpError(400, `Reason must be one of: ${STOCK_REASONS.join(', ')}`);
        if (product.stock + delta < 0) throw new HttpError(409, `Only ${product.stock} in stock`);
        product.stock += delta;
        const movement = this.recordStockMovement(product, delta, reason, cleanText(note, 200), actor);
        this.addAuditLog('INVENTORY', `Stock ${delta > 0 ? '+' : ''}${delta} ${product.sku} (${reason})`, actor, reason === 'theft' || reason === 'damaged' ? 'WARN' : 'INFO', false);
        this.save();
        return { product, movement };
    }

    recordStockMovement(product, delta, reason, note, actor, reference = null) {
        const movement = {
            id: uid('STK'),
            at: new Date().toISOString(),
            sku: product.sku,
            delta,
            balance: product.stock,
            reason,
            note: note || '',
            reference,
            userId: actor
        };
        this.data.stockMovements.unshift(movement);
        if (this.data.stockMovements.length > 50000) this.data.stockMovements.length = 50000;
        return movement;
    }

    getStockMovements(sku) {
        const list = this.data.stockMovements;
        return sku ? list.filter(m => m.sku === String(sku).toUpperCase()).slice(0, 500) : list.slice(0, 500);
    }

    lowStock() {
        return this.getProducts().filter(p => p.stock <= p.reorderLevel);
    }

    // =====================================================================
    // Promotions and pricing
    // =====================================================================

    getPromotions() {
        return this.data.promotions;
    }

    upsertPromotion(input, actor) {
        const code = cleanText(input.code, 30).toUpperCase();
        if (!/^[A-Z0-9]{3,30}$/.test(code)) throw new HttpError(400, 'Code must be 3-30 letters or digits');
        if (!['percent', 'fixed'].includes(input.type)) throw new HttpError(400, 'Type must be percent or fixed');
        const value = Number(input.value);
        if (!Number.isFinite(value) || value <= 0 || (input.type === 'percent' && value > 100)) throw new HttpError(400, 'Invalid discount value');
        const promo = {
            code,
            type: input.type,
            value,
            active: input.active !== false,
            description: cleanText(input.description, 120),
            minSubtotal: isMoney(input.minSubtotal) ? Number(input.minSubtotal) : 0,
            expiresOn: /^\d{4}-\d{2}-\d{2}$/.test(input.expiresOn || '') ? input.expiresOn : null
        };
        const idx = this.data.promotions.findIndex(p => p.code === code);
        if (idx >= 0) this.data.promotions[idx] = promo;
        else this.data.promotions.push(promo);
        this.addAuditLog('CONFIG', `Promotion ${code} saved (${promo.type} ${promo.value}, ${promo.active ? 'active' : 'inactive'})`, actor, 'INFO', false);
        this.save();
        return promo;
    }

    /** Returns the discount in cents a code gives on a subtotal, or throws why it can't be used. */
    promoDiscountCents(code, subtotalCents) {
        const promo = this.data.promotions.find(p => p.code === String(code || '').toUpperCase());
        if (!promo || !promo.active) throw new HttpError(404, 'Promo code not recognised');
        if (promo.expiresOn && promo.expiresOn < today()) throw new HttpError(410, 'Promo code has expired');
        if (promo.minSubtotal && subtotalCents < cents(promo.minSubtotal)) {
            throw new HttpError(422, `Promo code needs a subtotal of at least ${promo.minSubtotal.toFixed(2)}`);
        }
        let discount = promo.type === 'percent' ? Math.round(subtotalCents * promo.value / 100) : cents(promo.value);
        const cap = Math.round(subtotalCents * (this.data.store.maxDiscountPercent ?? 100) / 100);
        discount = Math.min(discount, cap, subtotalCents);
        return { promo, discount };
    }

    /**
     * Prices a cart from the catalog. `lines` are [{ sku, qty }]. This is the single
     * source of truth for what a sale should cost.
     */
    quote(lines, promoCode) {
        if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'Order items cannot be empty');
        if (lines.length > MAX_ITEMS_PER_ORDER) throw new HttpError(400, `An order may contain at most ${MAX_ITEMS_PER_ORDER} lines`);
        const priced = lines.map(line => {
            if (!line || typeof line !== 'object') throw new HttpError(400, 'Each item must be an object');
            const qty = line.qty ?? line.quantity ?? 1;
            if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) throw new HttpError(400, 'Item quantity must be a positive whole number');
            const product = line.sku ? this.getProductBySku(line.sku) : null;
            if (!product || product.active === false) throw new HttpError(422, `Unknown product ${cleanText(line.sku || line.name, 40)}`);
            const unit = cents(product.price);
            return { sku: product.sku, name: product.name, price: dollars(unit), qty, lineTotal: dollars(unit * qty), _unit: unit, _cost: cents(product.cost || 0) };
        });
        const subtotal = priced.reduce((sum, l) => sum + l._unit * l.qty, 0);
        let discount = 0;
        let promo = null;
        if (promoCode) {
            const result = this.promoDiscountCents(promoCode, subtotal);
            discount = result.discount;
            promo = result.promo.code;
        }
        const taxRate = Number(this.data.store.taxRate) || 0;
        const tax = Math.round((subtotal - discount) * taxRate / 100);
        const total = subtotal - discount + tax;
        return {
            lines: priced,
            subtotal: dollars(subtotal),
            discount: dollars(discount),
            discountCode: promo,
            taxRate,
            tax: dollars(tax),
            total: dollars(total),
            _cents: { subtotal, discount, tax, total }
        };
    }

    // =====================================================================
    // Sales
    // =====================================================================

    /**
     * Records a sale. Live sales must be priced exactly as the catalog says and need an
     * open shift. Offline sales (replayed later) are kept even if prices changed since,
     * but the difference is flagged for review.
     */
    createOrder(orderData, actor, { offline = false } = {}) {
        if (!orderData || typeof orderData !== 'object') throw new HttpError(400, 'Order must be an object');

        const providedId = orderData.txId ?? orderData.txNumber;
        const txId = providedId !== undefined && providedId !== null && String(providedId).trim()
            ? cleanText(providedId, 64)
            : uid('TX');
        const existing = this.data.orders.find(o => o.txId === txId);
        if (existing) return { order: existing, alreadyProcessed: true };

        const registerId = cleanText(orderData.registerId, 40) || 'REG-01';
        const shift = this.getOpenShift(registerId);
        if (!offline && !shift) throw new HttpError(409, 'Open a shift on this register before taking sales', { code: 'NO_OPEN_SHIFT' });

        const quote = this.quote(orderData.items, orderData.discountCode || null);

        // What the register charged. Must add up, whatever the catalog says.
        const charged = {};
        for (const field of ['subtotal', 'discount', 'tax', 'total']) {
            const v = orderData[field] ?? 0;
            if (!isMoney(v)) throw new HttpError(400, `${field} must be a non-negative number`);
            charged[field] = cents(v);
        }
        if (Math.abs(charged.subtotal - charged.discount + charged.tax - charged.total) > 2) {
            throw new HttpError(400, 'Order total does not match subtotal - discount + tax');
        }
        const variance = charged.total - quote._cents.total;
        if (!offline && Math.abs(variance) > 1) {
            throw new HttpError(409, 'Prices changed. Refresh the catalog and try again.', { code: 'PRICE_MISMATCH', expected: this.publicQuote(quote) });
        }

        const payments = this.validatePayments(orderData.paymentDetails, charged.total);

        // Deduct stock by SKU.
        quote.lines.forEach(line => {
            const product = this.getProductBySku(line.sku);
            const before = product.stock;
            product.stock = Math.max(0, product.stock - line.qty);
            this.recordStockMovement(product, product.stock - before, 'sale', '', actor, txId);
            if (before < line.qty) {
                this.addAuditLog('INVENTORY', `Oversold ${product.sku}: sold ${line.qty}, had ${before}`, actor, 'WARN', false);
            }
        });

        const order = {
            id: uid('ORD'),
            receiptNo: this.nextNumber('receipt', 'R'),
            txId,
            registerId,
            shiftId: shift ? shift.id : null,
            cashierId: actor,
            createdAt: new Date().toISOString(),
            soldAt: !offline ? new Date().toISOString() : (cleanText(orderData.soldAt, 40) || new Date().toISOString()),
            offline,
            items: quote.lines.map(({ _unit, _cost, ...l }) => ({ ...l, cost: dollars(_cost) })),
            subtotal: dollars(charged.subtotal),
            discount: dollars(charged.discount),
            discountCode: quote.discountCode,
            taxRate: quote.taxRate,
            tax: dollars(charged.tax),
            total: dollars(charged.total),
            payments: payments.list,
            change: dollars(payments.change),
            customer: cleanText(orderData.customer, 120) || 'Guest',
            refundedTotal: 0,
            status: 'completed',
            flagged: Math.abs(variance) > 1,
            priceVariance: dollars(variance)
        };

        this.data.orders.unshift(order);
        if (order.flagged) {
            this.addAuditLog('FINANCIAL', `Offline sale ${order.receiptNo} charged ${order.total.toFixed(2)}; catalog price is ${dollars(quote._cents.total).toFixed(2)}`, actor, 'WARN', false);
        }
        this.addAuditLog('FINANCIAL', `Sale ${order.receiptNo} (${txId}) ${order.total.toFixed(2)}`, actor, 'INFO', false);
        this.save();
        return { order, alreadyProcessed: false };
    }

    publicQuote(quote) {
        const { _cents, lines, ...rest } = quote;
        return { ...rest, lines: lines.map(({ _unit, _cost, ...l }) => l) };
    }

    validatePayments(list, totalCents) {
        const raw = Array.isArray(list) && list.length ? list.slice(0, 10) : [{ method: 'Cash', amount: dollars(totalCents) }];
        const payments = raw.map(p => {
            if (!p || typeof p !== 'object') throw new HttpError(400, 'Invalid payment');
            const method = PAYMENT_METHODS.find(m => m.toLowerCase() === String(p.method || '').toLowerCase());
            if (!method) throw new HttpError(400, `Payment method must be one of: ${PAYMENT_METHODS.join(', ')}`);
            if (!isMoney(p.amount)) throw new HttpError(400, 'Payment amount must be a non-negative number');
            // Card data never reaches this server: only a processor reference may be stored.
            return { method, amount: dollars(cents(p.amount)), reference: cleanText(p.reference, 64) || null };
        });
        const paid = payments.reduce((s, p) => s + cents(p.amount), 0);
        if (paid + 1 < totalCents) throw new HttpError(400, 'Payments do not cover the total');
        const change = paid - totalCents;
        const cashPaid = payments.filter(p => p.method === 'Cash').reduce((s, p) => s + cents(p.amount), 0);
        if (change > 1 && change > cashPaid) throw new HttpError(400, 'Only cash payments can be over the total');
        return { list: payments, change: Math.max(0, change) };
    }

    getOrders({ from, to, limit = 200 } = {}) {
        return this.data.orders
            .filter(o => (!from || o.soldAt.slice(0, 10) >= from) && (!to || o.soldAt.slice(0, 10) <= to))
            .slice(0, Math.min(Number(limit) || 200, 1000));
    }

    findOrder(idOrReceipt) {
        const key = String(idOrReceipt);
        return this.data.orders.find(o => o.id === key || o.receiptNo === key || o.txId === key);
    }

    // =====================================================================
    // Refunds
    // =====================================================================

    refundOrder(idOrReceipt, input, actor, approvedBy) {
        const order = this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const reason = cleanText(input.reason, 200);
        if (!reason) throw new HttpError(400, 'A refund reason is required');
        const method = PAYMENT_METHODS.find(m => m.toLowerCase() === String(input.method || 'Cash').toLowerCase());
        if (!method) throw new HttpError(400, 'Invalid refund method');
        if (!Array.isArray(input.lines) || input.lines.length === 0) throw new HttpError(400, 'Choose at least one item to refund');

        const shift = this.getOpenShift(cleanText(input.registerId, 40) || order.registerId);
        if (method === 'Cash' && !shift) throw new HttpError(409, 'Open a shift before giving cash refunds', { code: 'NO_OPEN_SHIFT' });

        const already = {};
        this.data.refunds.filter(r => r.orderId === order.id).forEach(r => r.lines.forEach(l => { already[l.sku] = (already[l.sku] || 0) + l.qty; }));

        let refundSubtotal = 0;
        const lines = input.lines.map(req => {
            const sold = order.items.find(i => i.sku === String(req.sku || '').toUpperCase());
            if (!sold) throw new HttpError(400, `Item ${cleanText(req.sku, 40)} is not on this sale`);
            const qty = req.qty;
            const remaining = sold.qty - (already[sold.sku] || 0);
            if (!Number.isInteger(qty) || qty < 1) throw new HttpError(400, 'Refund quantity must be a positive whole number');
            if (qty > remaining) throw new HttpError(409, `Only ${remaining} of ${sold.sku} can still be refunded`);
            refundSubtotal += cents(sold.price) * qty;
            return { sku: sold.sku, name: sold.name, price: sold.price, qty, restock: input.restock !== false };
        });

        // Refund the same share of discount and tax the customer originally paid.
        const orderSub = cents(order.subtotal) || 1;
        const discountShare = Math.round(cents(order.discount) * refundSubtotal / orderSub);
        const taxShare = Math.round(cents(order.tax) * refundSubtotal / orderSub);
        const amount = refundSubtotal - discountShare + taxShare;
        const alreadyRefunded = cents(order.refundedTotal || 0);
        const refundable = cents(order.total) - alreadyRefunded;
        const finalAmount = Math.min(amount, refundable);

        lines.forEach(line => {
            if (!line.restock) return;
            const product = this.getProductBySku(line.sku);
            if (!product) return;
            product.stock += line.qty;
            this.recordStockMovement(product, line.qty, 'return', reason, actor, order.receiptNo);
        });

        const refund = {
            id: uid('RFD'),
            refundNo: this.nextNumber('refund', 'RF'),
            orderId: order.id,
            receiptNo: order.receiptNo,
            shiftId: shift ? shift.id : null,
            registerId: shift ? shift.registerId : order.registerId,
            createdAt: new Date().toISOString(),
            userId: actor,
            approvedBy,
            method,
            reason,
            lines,
            subtotal: dollars(refundSubtotal),
            discount: dollars(discountShare),
            tax: dollars(taxShare),
            amount: dollars(finalAmount)
        };
        this.data.refunds.unshift(refund);
        order.refundedTotal = dollars(alreadyRefunded + finalAmount);
        order.status = cents(order.refundedTotal) >= cents(order.total) ? 'refunded' : 'partially_refunded';
        this.addAuditLog('FINANCIAL', `Refund ${refund.refundNo} of ${refund.amount.toFixed(2)} on ${order.receiptNo} (${method}): ${reason}. Approved by ${approvedBy}`, actor, 'WARN', false);
        this.save();
        return { refund, order };
    }

    getRefunds({ from, to } = {}) {
        return this.data.refunds.filter(r => (!from || r.createdAt.slice(0, 10) >= from) && (!to || r.createdAt.slice(0, 10) <= to));
    }

    // =====================================================================
    // Shifts and cash drawer
    // =====================================================================

    getOpenShift(registerId) {
        return this.data.shifts.find(s => s.registerId === registerId && s.status === 'open') || null;
    }

    getShift(id) {
        return this.data.shifts.find(s => s.id === id) || null;
    }

    openShift(registerId, openingFloat, actor) {
        const reg = cleanText(registerId, 40);
        if (!/^[A-Za-z0-9-]{1,40}$/.test(reg)) throw new HttpError(400, 'Invalid register id');
        if (!isMoney(openingFloat)) throw new HttpError(400, 'Opening float must be a non-negative amount');
        if (this.getOpenShift(reg)) throw new HttpError(409, 'This register already has an open shift');
        const shift = {
            id: uid('SHF'),
            registerId: reg,
            openedBy: actor,
            openedAt: new Date().toISOString(),
            openingFloat: dollars(cents(openingFloat)),
            cashMovements: [],
            status: 'open'
        };
        this.data.shifts.unshift(shift);
        this.addAuditLog('CASH', `Shift opened on ${reg} with float ${shift.openingFloat.toFixed(2)}`, actor, 'INFO', false);
        this.save();
        return shift;
    }

    addCashMovement(shiftId, type, amount, reason, actor) {
        const shift = this.getShift(shiftId);
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Shift is not open');
        if (!['in', 'out'].includes(type)) throw new HttpError(400, 'Type must be in or out');
        if (!isMoney(amount) || cents(amount) === 0) throw new HttpError(400, 'Amount must be greater than zero');
        const why = cleanText(reason, 200);
        if (!why) throw new HttpError(400, 'A reason is required');
        if (type === 'out' && cents(amount) > this.shiftTotals(shift).expectedCashCents) {
            throw new HttpError(409, 'Not enough cash in the drawer');
        }
        const movement = { id: uid('CSH'), at: new Date().toISOString(), type, amount: dollars(cents(amount)), reason: why, userId: actor };
        shift.cashMovements.push(movement);
        this.addAuditLog('CASH', `Cash ${type === 'in' ? 'paid in' : 'paid out'} ${movement.amount.toFixed(2)} on ${shift.registerId}: ${why}`, actor, type === 'out' ? 'WARN' : 'INFO', false);
        this.save();
        return movement;
    }

    shiftTotals(shift) {
        const orders = this.data.orders.filter(o => o.shiftId === shift.id);
        const refunds = this.data.refunds.filter(r => r.shiftId === shift.id);
        const byMethod = {};
        let cashSales = 0;
        orders.forEach(o => o.payments.forEach(p => {
            byMethod[p.method] = (byMethod[p.method] || 0) + cents(p.amount);
            if (p.method === 'Cash') cashSales += cents(p.amount);
        }));
        // Change handed back comes out of the drawer.
        const changeGiven = orders.reduce((s, o) => s + cents(o.change || 0), 0);
        if (byMethod.Cash !== undefined) byMethod.Cash -= changeGiven;
        const cashRefunds = refunds.filter(r => r.method === 'Cash').reduce((s, r) => s + cents(r.amount), 0);
        const paidIn = shift.cashMovements.filter(m => m.type === 'in').reduce((s, m) => s + cents(m.amount), 0);
        const paidOut = shift.cashMovements.filter(m => m.type === 'out').reduce((s, m) => s + cents(m.amount), 0);
        const expectedCashCents = cents(shift.openingFloat) + cashSales - changeGiven - cashRefunds + paidIn - paidOut;
        const gross = orders.reduce((s, o) => s + cents(o.total), 0);
        const refundTotal = refunds.reduce((s, r) => s + cents(r.amount), 0);
        return {
            expectedCashCents,
            report: {
                shiftId: shift.id,
                registerId: shift.registerId,
                openedAt: shift.openedAt,
                openedBy: shift.openedBy,
                closedAt: shift.closedAt || null,
                closedBy: shift.closedBy || null,
                salesCount: orders.length,
                grossSales: dollars(gross),
                discounts: dollars(orders.reduce((s, o) => s + cents(o.discount), 0)),
                tax: dollars(orders.reduce((s, o) => s + cents(o.tax), 0)),
                refundsCount: refunds.length,
                refunds: dollars(refundTotal),
                netSales: dollars(gross - refundTotal),
                byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, dollars(v)])),
                cash: {
                    openingFloat: shift.openingFloat,
                    cashSales: dollars(cashSales - changeGiven),
                    cashRefunds: dollars(cashRefunds),
                    paidIn: dollars(paidIn),
                    paidOut: dollars(paidOut),
                    expected: dollars(expectedCashCents),
                    counted: shift.countedCash ?? null,
                    variance: shift.countedCash !== undefined ? dollars(cents(shift.countedCash) - expectedCashCents) : null
                },
                movements: shift.cashMovements
            }
        };
    }

    shiftReport(shiftId) {
        const shift = this.getShift(shiftId);
        if (!shift) throw new HttpError(404, 'Shift not found');
        return this.shiftTotals(shift).report;
    }

    closeShift(shiftId, countedCash, note, actor) {
        const shift = this.getShift(shiftId);
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Shift is not open');
        if (!isMoney(countedCash)) throw new HttpError(400, 'Counted cash must be a non-negative amount');
        shift.countedCash = dollars(cents(countedCash));
        shift.closedAt = new Date().toISOString();
        shift.closedBy = actor;
        shift.closeNote = cleanText(note, 300);
        shift.status = 'closed';
        const report = this.shiftTotals(shift).report;
        shift.zReport = report;
        const variance = report.cash.variance;
        this.addAuditLog('CASH', `Shift closed on ${shift.registerId}: expected ${report.cash.expected.toFixed(2)}, counted ${shift.countedCash.toFixed(2)}, variance ${variance.toFixed(2)}`, actor, Math.abs(variance) >= 1 ? 'WARN' : 'INFO', false);
        this.save();
        return report;
    }

    listShifts(limit = 50) {
        return this.data.shifts.slice(0, limit).map(s => ({
            id: s.id, registerId: s.registerId, status: s.status, openedAt: s.openedAt, openedBy: s.openedBy,
            closedAt: s.closedAt || null, closedBy: s.closedBy || null,
            variance: s.zReport ? s.zReport.cash.variance : null, netSales: s.zReport ? s.zReport.netSales : null
        }));
    }

    // =====================================================================
    // Reports
    // =====================================================================

    salesSummary({ from, to }) {
        const orders = this.getOrders({ from, to, limit: 1e9 });
        const refunds = this.getRefunds({ from, to });
        const sum = (list, f) => list.reduce((s, x) => s + cents(f(x)), 0);
        const gross = sum(orders, o => o.total);
        const refundTotal = sum(refunds, r => r.amount);
        const byMethod = {};
        const byCashier = {};
        const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0, count: 0 }));
        const products = {};
        let cost = 0;
        orders.forEach(o => {
            o.payments.forEach(p => { byMethod[p.method] = (byMethod[p.method] || 0) + cents(p.amount); });
            if (o.change) byMethod.Cash = (byMethod.Cash || 0) - cents(o.change);
            const c = byCashier[o.cashierId] || (byCashier[o.cashierId] = { cashierId: o.cashierId, count: 0, sales: 0 });
            c.count++; c.sales += cents(o.total);
            const h = new Date(o.soldAt).getHours();
            byHour[h].count++; byHour[h].sales += cents(o.total);
            o.items.forEach(i => {
                const p = products[i.sku] || (products[i.sku] = { sku: i.sku, name: i.name, qty: 0, sales: 0 });
                p.qty += i.qty; p.sales += cents(i.price) * i.qty;
                cost += cents(i.cost || 0) * i.qty;
            });
        });
        const names = Object.fromEntries(this.data.users.map(u => [u.id, u.name]));
        const net = gross - refundTotal;
        const tax = sum(orders, o => o.tax) - sum(refunds, r => r.tax);
        return {
            from: from || null,
            to: to || null,
            salesCount: orders.length,
            grossSales: dollars(gross),
            discounts: dollars(sum(orders, o => o.discount)),
            refundsCount: refunds.length,
            refunds: dollars(refundTotal),
            netSales: dollars(net),
            tax: dollars(tax),
            averageSale: orders.length ? dollars(gross / orders.length) : 0,
            estimatedGrossMargin: dollars(net - tax - cost),
            flaggedSales: orders.filter(o => o.flagged).length,
            byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, dollars(v)])),
            byCashier: Object.values(byCashier).map(c => ({ ...c, name: names[c.cashierId] || c.cashierId, sales: dollars(c.sales) })).sort((a, b) => b.sales - a.sales),
            byHour: byHour.filter(h => h.count).map(h => ({ ...h, sales: dollars(h.sales) })),
            topProducts: Object.values(products).sort((a, b) => b.sales - a.sales).slice(0, 10).map(p => ({ ...p, sales: dollars(p.sales) })),
            lowStock: this.lowStock().map(p => ({ sku: p.sku, name: p.name, stock: p.stock, reorderLevel: p.reorderLevel }))
        };
    }

    // =====================================================================
    // Staff and sign-in
    // =====================================================================

    getUsers() {
        return this.data.users.map(publicUser);
    }

    getRawUser(id) {
        return this.data.users.find(u => u.id === id) || null;
    }

    pinInUse(pin, exceptId) {
        return this.data.users.some(u => u.id !== exceptId && u.status === 'Active' && verifySecret(pin, u.pinHash));
    }

    verifyPin(pin) {
        const value = String(pin ?? '').trim();
        if (!/^\d{4,8}$/.test(value)) return null;
        return this.data.users.find(u => u.status === 'Active' && verifySecret(value, u.pinHash)) || null;
    }

    verifyPassword(email, password) {
        const user = this.data.users.find(u => u.status === 'Active' && u.passwordHash && u.email.toLowerCase() === String(email).toLowerCase());
        return user && verifySecret(String(password ?? ''), user.passwordHash) ? user : null;
    }

    createUser(input, actor) {
        const name = cleanText(input.name, 80);
        const email = cleanText(input.email, 120).toLowerCase();
        const role = ROLES.includes(input.role) ? input.role : null;
        const pin = String(input.pin ?? '');
        if (!name) throw new HttpError(400, 'Name is required');
        if (!role) throw new HttpError(400, `Role must be one of: ${ROLES.join(', ')}`);
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Email is not valid');
        if (email && this.data.users.some(u => u.email.toLowerCase() === email)) throw new HttpError(409, 'Email already in use');
        checkPinStrength(pin);
        if (this.pinInUse(pin)) throw new HttpError(409, 'That PIN is already used by someone else');
        const nextNum = Math.max(900, ...this.data.users.map(u => Number(String(u.id).replace(/\D/g, '')) || 0)) + 1;
        const user = {
            id: `EMP-${nextNum}`, name, email, role, status: 'Active',
            pinHash: hashSecret(pin), mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString()
        };
        this.data.users.push(user);
        this.addAuditLog('SECURITY', `Staff created: ${name} (${user.id}, ${role})`, actor, 'INFO', false);
        this.save();
        return publicUser(user);
    }

    updateUser(id, updates, actor) {
        const user = this.getRawUser(id);
        if (!user) throw new HttpError(404, 'Staff member not found');
        const activeAdmins = this.data.users.filter(u => u.role === 'Admin' && u.status === 'Active');
        const losesAdmin = user.role === 'Admin' && user.status === 'Active'
            && ((updates.role !== undefined && updates.role !== 'Admin') || (updates.status !== undefined && updates.status !== 'Active'));
        if (losesAdmin && activeAdmins.length <= 1) throw new HttpError(409, 'At least one active Admin is required');
        const changes = [];
        if (updates.name !== undefined) { user.name = cleanText(updates.name, 80) || user.name; changes.push('name'); }
        if (updates.email !== undefined) { user.email = cleanText(updates.email, 120).toLowerCase(); changes.push('email'); }
        if (updates.role !== undefined) {
            if (!ROLES.includes(updates.role)) throw new HttpError(400, 'Invalid role');
            if (id === actor && updates.role !== user.role) throw new HttpError(409, 'You cannot change your own role');
            changes.push(`role ${user.role} -> ${updates.role}`);
            user.role = updates.role;
            user.tokenVersion++;
        }
        if (updates.status !== undefined) {
            if (!['Active', 'Inactive'].includes(updates.status)) throw new HttpError(400, 'Invalid status');
            if (id === actor && updates.status !== 'Active') throw new HttpError(409, 'You cannot deactivate yourself');
            if (updates.status === 'Active' && user.status !== 'Active') {
                // Reactivating must not create two active staff sharing a PIN, so require a new one.
                user.mustChangePin = true;
            }
            changes.push(`status ${user.status} -> ${updates.status}`);
            user.status = updates.status;
            user.tokenVersion++;
        }
        this.addAuditLog('SECURITY', `Staff ${id} updated: ${changes.join(', ') || 'no changes'}`, actor, 'INFO', false);
        this.save();
        return publicUser(user);
    }

    resetPin(id, newPin, actor) {
        const user = this.getRawUser(id);
        if (!user) throw new HttpError(404, 'Staff member not found');
        const pin = String(newPin ?? '');
        checkPinStrength(pin);
        if (this.pinInUse(pin, id)) throw new HttpError(409, 'That PIN is already used by someone else');
        user.pinHash = hashSecret(pin);
        user.mustChangePin = true;
        user.tokenVersion++;
        this.addAuditLog('SECURITY', `PIN reset for ${user.name} (${id})`, actor, 'WARN', false);
        this.save();
        return publicUser(user);
    }

    changeOwnPin(id, currentPin, newPin) {
        const user = this.getRawUser(id);
        if (!user || user.status !== 'Active') throw new HttpError(401, 'Not signed in');
        if (!verifySecret(String(currentPin ?? ''), user.pinHash)) throw new HttpError(403, 'Current PIN is wrong');
        const pin = String(newPin ?? '');
        if (pin === String(currentPin)) throw new HttpError(400, 'Choose a different PIN');
        checkPinStrength(pin);
        if (this.pinInUse(pin, id)) throw new HttpError(409, 'That PIN is not available. Choose another.');
        user.pinHash = hashSecret(pin);
        user.mustChangePin = false;
        user.tokenVersion++;
        this.addAuditLog('SECURITY', `${user.name} changed their PIN`, id, 'INFO', false);
        this.save();
        return user;
    }

    revokeSessions(id, actor) {
        const user = this.getRawUser(id);
        if (!user) throw new HttpError(404, 'Staff member not found');
        user.tokenVersion++;
        this.addAuditLog('SECURITY', `Signed-in sessions revoked for ${user.name}`, actor, 'INFO', false);
        this.save();
    }

    canAct(user, role) {
        return Boolean(user && user.status === 'Active' && hasRole(user.role, role));
    }

    // =====================================================================
    // Tamper-evident audit log (hash chain)
    // =====================================================================

    addAuditLog(category, action, userId = 'SYSTEM', severity = 'INFO', persist = true) {
        const now = new Date();
        const prev = this.data.auditLogs[0];
        const entry = {
            id: uid('LOG'),
            seq: prev ? prev.seq + 1 : 1,
            timestamp: now.toISOString(),
            category: cleanText(category, 30),
            action: cleanText(action, 500),
            userId: cleanText(userId, 40),
            severity: cleanText(severity, 10),
            prevHash: prev ? prev.hash : GENESIS_HASH
        };
        entry.hash = hashAuditEntry(entry);
        this.data.auditLogs.unshift(entry);
        if (this.data.auditLogs.length > MAX_AUDIT_ENTRIES) this.data.auditLogs.length = MAX_AUDIT_ENTRIES;
        if (persist) this.save();
        return entry;
    }

    getAuditLogs(limit = 500) {
        return this.data.auditLogs.slice(0, limit);
    }

    /** Recomputes every hash; any edited, removed or reordered entry breaks the chain. */
    verifyAuditChain() {
        const logs = this.data.auditLogs;
        for (let i = logs.length - 1; i >= 0; i--) {
            const entry = logs[i];
            if (hashAuditEntry(entry) !== entry.hash) return { valid: false, entries: logs.length, brokenAt: entry.seq, problem: 'entry was modified' };
            const older = logs[i + 1];
            if (older && (entry.prevHash !== older.hash || entry.seq !== older.seq + 1)) {
                return { valid: false, entries: logs.length, brokenAt: entry.seq, problem: 'entries missing or reordered' };
            }
        }
        return { valid: true, entries: logs.length, latestHash: logs[0] ? logs[0].hash : GENESIS_HASH };
    }
}

module.exports = new PosDatabase();
module.exports.PAYMENT_METHODS = PAYMENT_METHODS;
module.exports.STOCK_REASONS = STOCK_REASONS;
