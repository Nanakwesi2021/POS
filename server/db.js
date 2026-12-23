const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashSecret, verifySecret, hasRole, pinLookup, isCurrentLookup, DATA_DIR } = require('./security');
const { HttpError } = require('./errors');
const { SEED_PRODUCTS, SEED_USERS, SEED_PROMOTIONS, SEED_STORE } = require('./seed');

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUPS_KEPT = 14;
const SCHEMA_VERSION = 3;
const MAX_ITEMS_PER_ORDER = 500;
const MAX_QTY_PER_LINE = 10000;
const MAX_AUDIT_ENTRIES = 20000;
const PAYMENT_METHODS = ['Cash', 'Card', 'Mobile Money', 'QR', 'Gift Card', 'Store Credit', 'Loyalty Points', 'On Account'];
// Exchange credit is only created by the exchange flow, never sent by a register.
const REFUND_METHODS = ['Cash', 'Card', 'Mobile Money', 'QR', 'Gift Card', 'Store Credit', 'On Account'];
const MAX_OFFLINE_DAYS = 60;
const ROLES = ['Cashier', 'Manager', 'Admin'];
const STOCK_REASONS = ['received', 'count', 'damaged', 'theft', 'return', 'expired', 'other'];
const GENESIS_HASH = '0'.repeat(64);

// ---- helpers ----

const { cents, dollars, isMoney, cleanText, uid, today } = require('./util');

/** Rejects PINs that are easy to guess. */
function checkPinStrength(pin) {
    if (!/^\d{4,8}$/.test(pin)) throw new HttpError(400, 'PIN must be 4 to 8 digits');
    if (/^(\d)\1+$/.test(pin)) throw new HttpError(400, 'PIN cannot repeat one digit');
    const ascending = '01234567890123456789';
    const descending = '98765432109876543210';
    if (ascending.includes(pin) || descending.includes(pin)) throw new HttpError(400, 'PIN cannot be a run of consecutive digits');
}

function publicUser(user) {
    const { pinHash, pinLookup: _lookup, passwordHash, pin, password, tokenVersion, ...safe } = user;
    return safe;
}

function hashAuditEntry(entry) {
    const { hash, ...body } = entry;
    return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

class PosDatabase {
    /**
     * file: where this store's data lives. fresh: settings for a brand-new hosted store, which
     * starts with no demo products and one admin holding a one-time PIN.
     */
    constructor(file, { fresh = null } = {}) {
        this.file = file;
        this.fresh = fresh;
        this.data = this.seed();
        this.load();
        this.ensureBranches();
    }

    seed() {
        if (this.fresh) return this.freshSeed(this.fresh);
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
            customers: [],
            customerLedger: [],
            giftCards: [],
            suppliers: [],
            purchaseOrders: [],
            stockCounts: [],
            alerts: [],
            counters: { receipt: 0, refund: 0 }
        };
    }

    freshSeed({ storeName, currency, taxRate, adminName, adminEmail, adminPin }) {
        const base = { ...this, fresh: null };
        const data = PosDatabase.prototype.seed.call(base);
        data.store = { ...SEED_STORE, name: storeName, branchCode: 'MAIN', taxId: '', address: '', phone: '',
            currency: /^[A-Z]{3}$/.test(currency || '') ? currency : SEED_STORE.currency,
            taxRate: Number.isFinite(Number(taxRate)) && taxRate !== undefined && taxRate !== '' ? Math.min(50, Math.max(0, Number(taxRate))) : 0,
            receiptFooter: 'Thank you for shopping with us.' };
        data.products = [];
        data.promotions = [];
        data.users = [{ id: 'EMP-001', name: adminName, email: adminEmail || '', role: 'Admin', status: 'Active',
            pinHash: hashSecret(adminPin), mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString() }];
        return data;
    }

    load() {
        if (!fs.existsSync(this.file)) {
            this.addAuditLog('SYSTEM', 'Database created', 'SYSTEM', 'INFO', false);
            this.save();
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        } catch (e) {
            const backup = `${this.file}.corrupt-${Date.now()}`;
            fs.copyFileSync(this.file, backup);
            throw new Error(`Database file is unreadable (${e.message}). A copy was saved to ${backup}.`);
        }

        if (!parsed.version || parsed.version < SCHEMA_VERSION) {
            // Older files used a different catalog and staff list. Keep them, start a fresh store.
            const backup = this.file.replace(/\.json$/, `.v${parsed.version || 1}-backup-${Date.now()}.json`);
            fs.copyFileSync(this.file, backup);
            console.warn(`Older database format found. Saved it to ${backup} and created a new store.`);
            this.data = this.seed();
            this.addAuditLog('SYSTEM', `Upgraded database; previous file kept as ${path.basename(backup)}`, 'SYSTEM', 'WARN', false);
            this.save();
            return;
        }
        this.data = { ...this.seed(), ...parsed };
    }

    save() {
        this.backupDaily();
        const dir = path.dirname(this.file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        this.unsaved = true; // stays set if the disk is full, so a retried sale is written, not just remembered
        // flush: on the disk before the old file is replaced, so a power cut can't leave an empty one.
        fs.writeFileSync(tmp, JSON.stringify(this.data), { encoding: 'utf8', mode: 0o600, flush: true });
        fs.renameSync(tmp, this.file);
        this.unsaved = false;
    }

    /** Before the first write of each day, keeps a copy of yesterday's file (last 14 days). */
    backupDaily() {
        const day = today();
        if (this.backedUpOn === day || !fs.existsSync(this.file)) return;
        this.backedUpOn = day;
        const dir = path.join(BACKUP_DIR, path.basename(this.file, '.json'));
        const target = path.join(dir, `${day}.json`);
        if (fs.existsSync(target)) return;
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(this.file, target);
        fs.chmodSync(target, 0o600);
        fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse().slice(BACKUPS_KEPT)
            .forEach(f => fs.unlinkSync(path.join(dir, f)));
    }

    /** Runs fn; if it throws, every change it made in memory and on disk is undone. */
    transaction(fn) {
        const snapshot = JSON.stringify(this.data);
        try {
            return fn();
        } catch (err) {
            this.data = JSON.parse(snapshot);
            this.save();
            throw err;
        }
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
        text.forEach(k => {
            if (updates[k] === undefined) return;
            const value = cleanText(updates[k], 200);
            if (k === 'name' && !value) throw new HttpError(400, 'Store name is required');
            store[k] = value;
        });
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
        const list = includeInactive ? this.data.products : this.data.products.filter(p => p.active !== false);
        list.forEach(p => { if (p.bundle) this.refreshBundleStock(p); });
        return list;
    }

    getProductBySku(sku) {
        const key = String(sku ?? '').toLowerCase();
        return this.data.products.find(p => p.sku.toLowerCase() === key || (p.barcode && p.barcode === String(sku)));
    }

    getProductById(id) {
        return this.data.products.find(p => p.id === Number(id));
    }

    createProduct(input, actor, { deferSave = false } = {}) {
        const sku = cleanText(input.sku, 40).toUpperCase();
        const name = cleanText(input.name, 120);
        if (!/^[A-Z0-9-]{2,40}$/.test(sku)) throw new HttpError(400, 'SKU must be 2-40 letters, digits or dashes');
        if (!name) throw new HttpError(400, 'Product name is required');
        if (!isMoney(input.price)) throw new HttpError(400, 'Price must be a non-negative number');
        if (this.getProductBySku(sku)) throw new HttpError(409, `SKU ${sku} already exists`);
        this.checkBarcode(input.barcode);
        const stock = Number.isInteger(input.stock) && input.stock >= 0 ? input.stock : 0;
        const product = {
            id: Math.max(0, ...this.data.products.map(p => p.id)) + 1,
            sku,
            barcode: cleanText(input.barcode, 40) || null,
            name,
            category: cleanText(input.category, 60) || 'General',
            price: dollars(cents(input.price)),
            cost: isMoney(input.cost) ? dollars(cents(input.cost)) : 0,
            stock: 0,
            stockByBranch: Object.fromEntries(this.listBranches({ includeInactive: true }).map(b => [b.id, 0])),
            reorderLevel: Number.isInteger(input.reorderLevel) && input.reorderLevel >= 0 ? input.reorderLevel : 5,
            image: /^https:\/\//.test(input.image || '') ? String(input.image).slice(0, 2000) : '',
            active: true
        };
        this.applyPricingFields(product, input);
        if (product.bundle && stock > 0) throw new HttpError(400, 'Bundles have no stock of their own');
        this.data.products.push(product);
        if (stock > 0) {
            const branchId = this.branchFor(input.branchId, { strict: true });
            const balance = this.changeStock(product, branchId, stock);
            this.recordStockMovement(product, stock, 'received', 'Opening stock', actor, null, branchId, balance);
        }
        this.addAuditLog('INVENTORY', `Product created: ${product.name} (${sku})`, actor, 'INFO', false);
        if (!deferSave) this.save();
        return product;
    }

    /** Scanning a code must find one product, so a barcode can't repeat or match another SKU. */
    checkBarcode(raw, ownSku = null) {
        const code = cleanText(raw, 40);
        const other = code && this.data.products.find(p => p.sku !== ownSku && (p.barcode === code || p.sku.toLowerCase() === code.toLowerCase()));
        if (other) throw new HttpError(409, `${other.name} already uses the code ${code}`);
    }

    updateProduct(sku, updates, actor) {
        const product = this.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        // Check everything first, so a refused change leaves nothing half done.
        if (updates.barcode !== undefined) this.checkBarcode(updates.barcode, product.sku);
        if (updates.price !== undefined && !isMoney(updates.price)) throw new HttpError(400, 'Price must be a non-negative number');
        if (updates.cost !== undefined && !isMoney(updates.cost)) throw new HttpError(400, 'Cost must be a non-negative number');
        if (updates.reorderLevel !== undefined && (!Number.isInteger(updates.reorderLevel) || updates.reorderLevel < 0)) throw new HttpError(400, 'Reorder level must be a whole number');
        if (updates.supplierId && !this.getSupplier(updates.supplierId)) throw new HttpError(404, 'Supplier not found');
        const changes = [];
        if (updates.name !== undefined) { product.name = cleanText(updates.name, 120) || product.name; changes.push('name'); }
        if (updates.category !== undefined) { product.category = cleanText(updates.category, 60) || product.category; changes.push('category'); }
        if (updates.barcode !== undefined) { product.barcode = cleanText(updates.barcode, 40) || null; changes.push('barcode'); }
        if (updates.price !== undefined) {
            changes.push(`price ${product.price} -> ${dollars(cents(updates.price))}`);
            // Variants still at the parent's price follow it; ones priced separately keep their own.
            if (product.hasVariants) this.variantsOf(product.sku).forEach(v => { if (v.price === product.price) v.price = dollars(cents(updates.price)); });
            product.price = dollars(cents(updates.price));
        }
        if (updates.cost !== undefined) {
            product.cost = dollars(cents(updates.cost));
            changes.push('cost');
        }
        if (updates.reorderLevel !== undefined) {
            product.reorderLevel = updates.reorderLevel;
            changes.push('reorder level');
        }
        if (updates.active !== undefined) { product.active = Boolean(updates.active); changes.push(product.active ? 'reactivated' : 'archived'); }
        if (updates.supplierId !== undefined) {
            product.supplierId = updates.supplierId || null;
            changes.push('supplier');
        }
        this.applyPricingFields(product, updates, changes);
        // Stock is never set directly here: use adjustStock so every change has a reason.
        this.addAuditLog('INVENTORY', `Product ${product.sku} updated: ${changes.join(', ') || 'no changes'}`, actor, 'INFO', false);
        this.save();
        return product;
    }

    adjustStock(sku, delta, reason, note, actor, branch = null) {
        const product = this.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        if (product.bundle) throw new HttpError(409, 'Bundles have no stock of their own. Adjust the parts instead.');
        if (product.hasVariants) throw new HttpError(409, 'Adjust the stock of a specific size or colour');
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1e6) throw new HttpError(400, 'Adjustment must be a non-zero whole number');
        if (!STOCK_REASONS.includes(reason)) throw new HttpError(400, `Reason must be one of: ${STOCK_REASONS.join(', ')}`);
        const branchId = this.branchFor(branch, { strict: Boolean(branch) });
        const have = this.branchStock(product, branchId);
        if (have + delta < 0) throw new HttpError(409, `Only ${have} in stock`);
        const balance = this.changeStock(product, branchId, delta);
        const movement = this.recordStockMovement(product, delta, reason, cleanText(note, 200), actor, null, branchId, balance);
        const threshold = this.alertSettings().adjustmentUnits;
        if (reason === 'theft' || reason === 'damaged' || Math.abs(delta) >= threshold) {
            this.raiseAlert('stock_adjustment', `${product.name} (${product.sku}) adjusted by ${delta > 0 ? '+' : ''}${delta}: ${reason}${note ? ` (${cleanText(note, 80)})` : ''}`, actor, product.sku);
        }
        this.addAuditLog('INVENTORY', `Stock ${delta > 0 ? '+' : ''}${delta} ${product.sku} (${reason})`, actor, reason === 'theft' || reason === 'damaged' ? 'WARN' : 'INFO', false);
        this.save();
        return { product, movement };
    }

    recordStockMovement(product, delta, reason, note, actor, reference = null, branchId = 'MAIN', balance = null) {
        const movement = {
            id: uid('STK'),
            at: new Date().toISOString(),
            sku: product.sku,
            branchId,
            delta,
            balance: balance ?? this.branchStock(product, branchId),
            reason,
            note: note || '',
            reference,
            userId: actor
        };
        this.data.stockMovements.unshift(movement);
        if (this.data.stockMovements.length > 50000) this.data.stockMovements.length = 50000;
        return movement;
    }

    /** Puts sold goods back at the sale's branch. Bundles return as the parts they were sold with. */
    restock(item, qty, order, reason, note, actor) {
        const branchId = order.branchId || 'MAIN';
        const parts = item.bundle ? item.bundle.map(p => ({ sku: p.sku, qty: p.qty * qty })) : [{ sku: item.sku, qty }];
        parts.forEach(part => {
            const product = this.getProductBySku(part.sku);
            if (!product || product.bundle) return;
            const balance = this.changeStock(product, branchId, part.qty);
            this.recordStockMovement(product, part.qty, reason, note, actor, order.receiptNo, branchId, balance);
        });
    }

    getStockMovements(sku) {
        const list = this.data.stockMovements;
        return sku ? list.filter(m => m.sku === String(sku).toUpperCase()).slice(0, 500) : list.slice(0, 500);
    }

    /** Products at or below their reorder level, per branch. */
    lowStock(branchId = null) {
        const branches = branchId ? [this.branchFor(branchId)] : this.listBranches().map(b => b.id);
        const list = [];
        this.getProducts().filter(p => !p.bundle && !p.hasVariants).forEach(p => branches.forEach(b => {
            const stock = this.branchStock(p, b);
            if (stock <= p.reorderLevel) list.push({ ...p, stock, branchId: b });
        }));
        return list;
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
    quote(lines, promoCode, { customer = null } = {}) {
        if (!Array.isArray(lines) || lines.length === 0) throw new HttpError(400, 'Order items cannot be empty');
        if (lines.length > MAX_ITEMS_PER_ORDER) throw new HttpError(400, `An order may contain at most ${MAX_ITEMS_PER_ORDER} lines`);
        const priced = lines.map(line => {
            if (!line || typeof line !== 'object') throw new HttpError(400, 'Each item must be an object');
            const qty = line.qty ?? line.quantity ?? 1;
            if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) throw new HttpError(400, 'Item quantity must be a positive whole number');
            const product = line.sku ? this.getProductBySku(line.sku) : null;
            if (!product || product.active === false) throw new HttpError(422, `Unknown product ${cleanText(line.sku || line.name, 40)}`);
            if (product.hasVariants) throw new HttpError(422, `Choose a size or colour of ${product.name}`);
            if (product.bundle) this.refreshBundleStock(product);
            const { unit, rule } = this.unitPrice(product, qty, customer);
            return { sku: product.sku, name: product.name, price: dollars(unit), qty, lineTotal: dollars(unit * qty), ...(rule ? { priceRule: rule } : {}),
                ...(product.bundle ? { bundle: product.bundle } : {}), _unit: unit, _cost: cents(product.cost || 0) };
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
    createOrder(orderData, actor, { offline = false, exchangeCredit = 0, exchangeRef = null, online = null } = {}) {
        if (!orderData || typeof orderData !== 'object') throw new HttpError(400, 'Order must be an object');

        const providedId = orderData.txId ?? orderData.txNumber;
        const txId = providedId !== undefined && providedId !== null && String(providedId).trim()
            ? cleanText(providedId, 64)
            : uid('TX');
        const existing = this.data.orders.find(o => o.txId === txId);
        if (existing) {
            // A repeat has the same contents. Anything else is a different sale using an old id: say so, don't swallow it.
            const units = list => (Array.isArray(list) ? list : []).reduce((n, i) => n + (Number(i && (i.qty ?? i.quantity ?? 1)) || 0), 0);
            if (!online && (units(orderData.items) !== units(existing.items) || (isMoney(orderData.total) && Math.abs(cents(orderData.total) - cents(existing.total)) > 1))) {
                throw new HttpError(409, `This transaction id already belongs to sale ${existing.receiptNo}. Start a new sale.`, { code: 'TX_REUSED' });
            }
            if (this.unsaved) this.save();
            return { order: existing, alreadyProcessed: true };
        }

        const registerId = online ? 'ONLINE' : (cleanText(orderData.registerId, 40) || 'REG-01');
        const shift = online ? null : this.getOpenShift(registerId);
        if (!offline && !online && !shift) throw new HttpError(409, 'Open a shift on this register before taking sales', { code: 'NO_OPEN_SHIFT' });
        const seller = online ? null : this.getRawUser(actor);
        if (!offline && seller && seller.branchId && shift.branchId && seller.branchId !== shift.branchId) throw new HttpError(403, `You work at ${seller.branchId}. This register is at ${shift.branchId}.`);
        const soldAt = offline ? this.offlineSaleTime(orderData.soldAt) : null;

        const customer = orderData.customerId ? this.getCustomer(orderData.customerId) : null;
        if (orderData.customerId && !customer) throw new HttpError(404, 'Customer not found');
        const quote = this.quote(orderData.items, orderData.discountCode || null, { customer: online ? null : customer });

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

        const layaway = orderData.layaway === true || Boolean(online);
        if (layaway && !customer) throw new HttpError(400, 'A deposit sale needs a customer');
        if (layaway && offline) throw new HttpError(409, 'Deposit sales need a connection');

        const payments = online
            // Paid on the website: the money is with the online store's payment provider, not in a drawer.
            ? { list: online.paid ? [{ method: 'Online', amount: dollars(charged.total), reference: cleanText(online.paymentReference, 64) || null }] : [], change: 0, paid: online.paid ? charged.total : 0 }
            : this.validatePayments(orderData.paymentDetails, charged.total, { allowPartial: layaway, exchangeCredit });
        if (layaway && !online) {
            const minDeposit = Math.round(charged.total * (this.data.store.layawayMinDepositPercent ?? 20) / 100);
            if (payments.paid < minDeposit) throw new HttpError(422, `A deposit of at least ${dollars(minDeposit).toFixed(2)} is needed`);
        }
        this.checkTenders(payments.list, customer);
        this.checkIntents(payments.list, { offline });

        // Deduct stock at the shift's branch (deposit sales reserve it straight away).
        const branchId = shift ? (shift.branchId || 'MAIN') : this.branchFor(orderData.branchId, { strict: Boolean(online) });
        quote.lines.forEach(line => this.stockLines(line.sku, line.qty).forEach(({ product, qty }) => {
            const before = this.branchStock(product, branchId);
            const balance = this.changeStock(product, branchId, -qty, { clamp: true });
            this.recordStockMovement(product, balance - before, 'sale', line.sku !== product.sku ? `Bundle ${line.sku}` : '', actor, txId, branchId, balance);
            if (before < qty) {
                this.addAuditLog('INVENTORY', `Oversold ${product.sku}: sold ${qty}, had ${before}`, actor, 'WARN', false);
            }
        }));

        const receiptNo = this.nextNumber('receipt', 'R');
        const now = new Date().toISOString();
        this.markIntentsUsed(payments.list, receiptNo, { offline, actor });
        this.applyTenders(payments.list, customer, receiptNo, actor, -1);
        const balanceDue = charged.total - payments.paid;

        const order = {
            id: uid('ORD'),
            receiptNo,
            txId,
            registerId,
            branchId,
            shiftId: shift ? shift.id : null,
            cashierId: actor,
            createdAt: now,
            soldAt: soldAt ? soldAt.at : now,
            offline,
            items: quote.lines.map(({ _unit, _cost, ...l }) => ({ ...l, cost: dollars(_cost) })),
            subtotal: dollars(charged.subtotal),
            discount: dollars(charged.discount),
            discountCode: quote.discountCode,
            taxRate: quote.taxRate,
            tax: dollars(charged.tax),
            total: dollars(charged.total),
            payments: payments.list.map(p => ({ ...p, at: now, shiftId: shift ? shift.id : null })),
            change: dollars(payments.change),
            customer: customer ? customer.name : (cleanText(orderData.customer, 120) || 'Guest'),
            customerId: customer ? customer.id : null,
            refundedTotal: 0,
            balanceDue: dollars(Math.max(0, balanceDue)),
            status: online ? (online.fulfilment === 'ship' ? 'to_ship' : 'awaiting_pickup') : (layaway && balanceDue > 1 ? 'layaway' : 'completed'),
            ...(online ? { channel: 'online', externalId: online.externalId, fulfilment: online.fulfilment, shipTo: online.shipTo || null } : {}),
            exchangeOf: exchangeRef,
            pointsEarned: 0,
            flagged: Math.abs(variance) > 1,
            priceVariance: dollars(variance)
        };

        this.data.orders.unshift(order);
        if (order.status === 'completed') this.earnPoints(order, actor);
        if (order.flagged) {
            this.addAuditLog('FINANCIAL', `Offline sale ${order.receiptNo} charged ${order.total.toFixed(2)}; catalog price is ${dollars(quote._cents.total).toFixed(2)}`, actor, 'WARN', false);
            this.raiseAlert('price_variance', `Offline sale ${order.receiptNo} charged ${order.total.toFixed(2)} but the catalog price is ${dollars(quote._cents.total).toFixed(2)}`, actor, order.receiptNo);
        }
        if (offline) {
            if (soldAt.doubt) this.raiseAlert('offline_sale', `Offline sale ${order.receiptNo}: ${soldAt.doubt}`, actor, order.receiptNo);
            if (!shift && order.payments.some(p => p.method === 'Cash')) this.raiseAlert('offline_sale', `Offline sale ${order.receiptNo} took cash but no shift was open on ${registerId}, so no drawer count includes it`, actor, order.receiptNo);
        }
        if (charged.discount && charged.subtotal && charged.discount * 100 / charged.subtotal >= this.alertSettings().discountPercent) {
            this.raiseAlert('discount', `Sale ${order.receiptNo} had a ${Math.round(charged.discount * 100 / charged.subtotal)}% discount (${order.discount.toFixed(2)})`, actor, order.receiptNo);
        }
        this.addAuditLog('FINANCIAL', `Sale ${order.receiptNo} (${txId}) ${order.total.toFixed(2)}${order.status === 'layaway' ? `, deposit ${dollars(payments.paid).toFixed(2)}` : ''}`, actor, 'INFO', false);
        this.save();
        return { order, alreadyProcessed: false };
    }

    /**
     * When an offline sale happened, by the register's clock. A clock that is wrong must not lose the
     * sale or break the reports, so an impossible time becomes now and is flagged.
     */
    offlineSaleTime(raw) {
        const now = new Date();
        if (raw === undefined || raw === null || raw === '') return { at: now.toISOString(), doubt: null };
        const t = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : NaN;
        if (Number.isNaN(t)) return { at: now.toISOString(), doubt: 'the register sent no usable time, so the time it synced was used' };
        if (t > now.getTime() + 10 * 60 * 1000) return { at: now.toISOString(), doubt: `the register's clock was ahead (${new Date(t).toISOString().slice(0, 16)}), so the time it synced was used` };
        const old = now.getTime() - t > MAX_OFFLINE_DAYS * 86400000;
        return { at: new Date(t).toISOString(), doubt: old ? `it is dated more than ${MAX_OFFLINE_DAYS} days ago` : null };
    }

    /** Takes a further payment on a deposit (layaway) sale; completes it when fully paid. */
    addOrderPayment(idOrReceipt, list, registerId, actor) {
        return this.transaction(() => {
            const order = this.findOrder(idOrReceipt);
            if (!order) throw new HttpError(404, 'Sale not found');
            if (!['layaway', 'awaiting_pickup', 'ready', 'to_ship'].includes(order.status) || cents(order.balanceDue) <= 0) throw new HttpError(409, 'This sale has nothing left to pay');
            const shift = this.getOpenShift(cleanText(registerId, 40) || order.registerId);
            if (!shift) throw new HttpError(409, 'Open a shift before taking payments', { code: 'NO_OPEN_SHIFT' });
            const due = cents(order.balanceDue);
            const payments = this.validatePayments(list, due, { allowPartial: true });
            if (!payments.paid) throw new HttpError(400, 'Enter an amount');
            const customer = order.customerId ? this.getCustomer(order.customerId) : null;
            this.checkTenders(payments.list, customer);
            this.checkIntents(payments.list);
            this.markIntentsUsed(payments.list, order.receiptNo, { actor });
            this.applyTenders(payments.list, customer, order.receiptNo, actor, -1);
            const now = new Date().toISOString();
            payments.list.forEach(p => order.payments.push({ ...p, at: now, shiftId: shift.id }));
            order.change = dollars(cents(order.change || 0) + payments.change);
            order.balanceDue = dollars(due - payments.paid);
            if (cents(order.balanceDue) <= 1) {
                order.balanceDue = 0;
                // Online orders stay open until the goods are handed over.
                if (order.status === 'layaway') {
                    order.status = 'completed';
                    order.completedAt = now;
                    this.earnPoints(order, actor);
                }
            }
            this.addAuditLog('FINANCIAL', `Payment ${dollars(payments.paid).toFixed(2)} on ${order.receiptNo}; ${order.balanceDue.toFixed(2)} left`, actor, 'INFO', false);
            this.save();
            return { order, change: dollars(payments.change) };
        });
    }

    /**
     * Cancels a sale as if it never happened: same shift only, nothing refunded yet.
     * Stock, gift cards, store credit, points and account balances are all put back.
     */
    voidOrder(idOrReceipt, reason, actor, approvedBy) {
        const order = this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const why = cleanText(reason, 200);
        if (!why) throw new HttpError(400, 'A reason is required');
        if (!['completed', 'layaway'].includes(order.status)) throw new HttpError(409, `A ${order.status.replace('_', ' ')} sale can't be voided`);
        if (cents(order.refundedTotal || 0) > 0) throw new HttpError(409, 'Part of this sale was refunded. Refund the rest instead.');
        if (order.exchangeOf) throw new HttpError(409, 'Sales made in an exchange can\'t be voided. Refund them instead.');
        const shift = order.shiftId ? this.getShift(order.shiftId) : null;
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Only sales from the current open shift can be voided. Refund it instead.');
        if (order.payments.some(p => p.shiftId && p.shiftId !== order.shiftId)) throw new HttpError(409, 'Payments were taken in another shift. Refund it instead.');

        return this.transaction(() => {
            order.items.forEach(item => this.restock(item, item.qty, order, 'void', why, actor));
            const customer = order.customerId ? this.getCustomer(order.customerId) : null;
            this.applyTenders(order.payments, customer, order.receiptNo, actor, +1);
            if (order.pointsEarned && customer) this.ledger(customer, 'points', -order.pointsEarned, order.receiptNo, 'Sale voided', actor);
            order.status = 'voided';
            order.voidedAt = new Date().toISOString();
            order.voidedBy = actor;
            order.voidApprovedBy = approvedBy;
            order.voidReason = why;
            this.addAuditLog('FINANCIAL', `Sale ${order.receiptNo} of ${order.total.toFixed(2)} voided: ${why}. Approved by ${approvedBy}`, actor, 'WARN', false);
            this.raiseAlert('void', `Sale ${order.receiptNo} (${order.total.toFixed(2)}) was voided: ${why}`, actor, order.receiptNo);
            this.save();
            return { order };
        });
    }

    /**
     * Swaps items: the returned lines become credit towards new items. The customer pays
     * any difference, or gets it back by `balanceMethod`.
     */
    exchangeOrder(idOrReceipt, input, actor, approvedBy) {
        return this.transaction(() => {
            const original = this.findOrder(idOrReceipt);
            if (!original) throw new HttpError(404, 'Sale not found');
            const registerId = cleanText(input.registerId, 40) || original.registerId;
            if (!this.getOpenShift(registerId)) throw new HttpError(409, 'Open a shift before exchanges', { code: 'NO_OPEN_SHIFT' });
            if (!Array.isArray(input.items) || !input.items.length) throw new HttpError(400, 'Choose the new items');

            const { refund } = this.refundOrder(original.id, {
                lines: input.returnLines, reason: input.reason || 'Exchange', method: 'Exchange', restock: input.restock !== false, registerId
            }, actor, approvedBy, { exchange: true });

            const quote = this.quote(input.items, null, { customer: original.customerId ? this.getCustomer(original.customerId) : null });
            const creditCents = cents(refund.amount);
            const applied = Math.min(creditCents, quote._cents.total);
            const extraPaid = (Array.isArray(input.payments) ? input.payments : []).reduce((sum, p) => sum + (isMoney(p && p.amount) ? cents(p.amount) : 0), 0);
            if (quote._cents.total - applied > 1 && extraPaid + 1 < quote._cents.total - applied) {
                throw new HttpError(400, `Take ${dollars(quote._cents.total - applied).toFixed(2)} for the difference`);
            }
            const { order } = this.createOrder({
                txId: uid('EXC'), registerId, items: input.items,
                subtotal: quote.subtotal, discount: 0, tax: quote.tax, total: quote.total,
                paymentDetails: input.payments || [],
                customerId: input.customerId || original.customerId || undefined,
                customer: original.customer
            }, actor, { exchangeCredit: applied, exchangeRef: original.receiptNo });

            const leftover = creditCents - applied;
            if (leftover > 0) {
                const method = REFUND_METHODS.find(m => m.toLowerCase() === String(input.balanceMethod || 'Cash').toLowerCase());
                if (!method) throw new HttpError(400, 'Invalid method for the money owed back');
                const customer = order.customerId ? this.getCustomer(order.customerId) : null;
                this.checkRefundRoute(original, method, leftover);
                this.returnFunds(method, leftover, customer, input.reference, refund.refundNo, actor);
                refund.paidBack = { method, amount: dollars(leftover) };
            }
            refund.exchangeReceiptNo = order.receiptNo;
            this.addAuditLog('FINANCIAL', `Exchange on ${original.receiptNo}: credit ${refund.amount.toFixed(2)}, new sale ${order.receiptNo} ${order.total.toFixed(2)}`, actor, 'INFO', false);
            this.save();
            return { refund, order, owedBack: dollars(leftover) };
        });
    }

    publicQuote(quote) {
        const { _cents, lines, ...rest } = quote;
        return { ...rest, lines: lines.map(({ _unit, _cost, ...l }) => l) };
    }

    validatePayments(list, totalCents, { allowPartial = false, exchangeCredit = 0 } = {}) {
        const owed = totalCents - exchangeCredit;
        const raw = Array.isArray(list) && list.length ? list.slice(0, 10)
            : (allowPartial || owed <= 0 ? [] : [{ method: 'Cash', amount: dollars(owed) }]);
        const payments = raw.map(p => {
            if (!p || typeof p !== 'object') throw new HttpError(400, 'Invalid payment');
            const method = PAYMENT_METHODS.find(m => m.toLowerCase() === String(p.method || '').toLowerCase());
            if (!method) throw new HttpError(400, `Payment method must be one of: ${PAYMENT_METHODS.join(', ')}`);
            if (!isMoney(p.amount)) throw new HttpError(400, 'Payment amount must be a non-negative number');
            // Card data never reaches this server: only a processor reference may be stored.
            const reference = cleanText(p.reference, 64) || null;
            if (method === 'Gift Card' && !reference) throw new HttpError(400, 'Enter the gift card number');
            return { method, amount: dollars(cents(p.amount)), reference };
        }).filter(p => cents(p.amount) > 0);
        if (exchangeCredit > 0) payments.unshift({ method: 'Exchange', amount: dollars(exchangeCredit), reference: null });
        const paid = payments.reduce((s, p) => s + cents(p.amount), 0);
        if (!allowPartial && paid + 1 < totalCents) throw new HttpError(400, 'Payments do not cover the total');
        const change = Math.max(0, paid - totalCents);
        const cashPaid = payments.filter(p => p.method === 'Cash').reduce((s, p) => s + cents(p.amount), 0);
        if (change > 1 && change > cashPaid) throw new HttpError(400, 'Only cash payments can be over the total');
        return { list: payments, change, paid: Math.min(paid, totalCents) };
    }

    getOrders({ from, to, limit = 200 } = {}) {
        const list = this.data.orders.filter(o => (!from || o.soldAt.slice(0, 10) >= from) && (!to || o.soldAt.slice(0, 10) <= to));
        return list.slice(0, Math.max(1, Math.min(Number(limit) || 200, 1000)));
    }

    findOrder(idOrReceipt) {
        const key = String(idOrReceipt);
        return this.data.orders.find(o => o.id === key || o.receiptNo === key || o.txId === key);
    }

    // =====================================================================
    // Refunds
    // =====================================================================

    refundOrder(idOrReceipt, input, actor, approvedBy, { exchange = false } = {}) {
        const order = this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const reason = cleanText(input.reason, 200);
        if (!reason) throw new HttpError(400, 'A refund reason is required');
        if (order.status === 'voided') throw new HttpError(409, 'This sale was voided');
        if (order.status === 'layaway') throw new HttpError(409, 'Collect the balance before refunding a deposit sale');
        if (['awaiting_pickup', 'ready', 'to_ship'].includes(order.status)) throw new HttpError(409, 'This online order hasn\'t been handed over. Cancel it instead.');
        if (order.status === 'cancelled') throw new HttpError(409, 'This order was cancelled');
        const method = exchange ? 'Exchange' : REFUND_METHODS.find(m => m.toLowerCase() === String(input.method || 'Cash').toLowerCase());
        if (!method) throw new HttpError(400, `Refund method must be one of: ${REFUND_METHODS.join(', ')}`);
        const customer = order.customerId ? this.getCustomer(order.customerId) : null;
        if (['Store Credit', 'On Account'].includes(method) && !customer) throw new HttpError(400, `${method === 'On Account' ? 'An account refund' : 'Store credit'} needs a customer on the sale`);
        if (method === 'Gift Card' && !cleanText(input.reference, 64)) throw new HttpError(400, 'Enter the gift card to refund to');
        if (!Array.isArray(input.lines) || input.lines.length === 0) throw new HttpError(400, 'Choose at least one item to refund');

        const shift = this.getOpenShift(cleanText(input.registerId, 40) || order.registerId);
        if (method === 'Cash' && !shift) throw new HttpError(409, 'Open a shift before giving cash refunds', { code: 'NO_OPEN_SHIFT' });

        const already = {};
        this.data.refunds.filter(r => r.orderId === order.id).forEach(r => r.lines.forEach(l => { already[l.sku] = (already[l.sku] || 0) + l.qty; }));

        let refundSubtotal = 0;
        const lines = input.lines.map(req => {
            const sold = order.items.find(i => i.sku === String((req && req.sku) || '').toUpperCase());
            if (!sold) throw new HttpError(400, `Item ${cleanText(req && req.sku, 40)} is not on this sale`);
            const qty = req.qty;
            // The same item can be on several lines of the sale, or listed twice in this request.
            const soldQty = order.items.reduce((n, i) => n + (i.sku === sold.sku ? i.qty : 0), 0);
            const remaining = soldQty - (already[sold.sku] || 0);
            if (!Number.isInteger(qty) || qty < 1) throw new HttpError(400, 'Refund quantity must be a positive whole number');
            if (qty > remaining) throw new HttpError(409, `Only ${remaining} of ${sold.sku} can still be refunded`);
            already[sold.sku] = (already[sold.sku] || 0) + qty;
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
        if (finalAmount <= 0) throw new HttpError(409, 'Nothing left to refund on this sale');
        if (!exchange) this.checkRefundRoute(order, method, finalAmount);

        lines.forEach(line => {
            if (!line.restock) return;
            const sold = order.items.find(i => i.sku === line.sku);
            this.restock(sold || line, line.qty, order, 'return', reason, actor);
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
        if (method !== 'Exchange') this.returnFunds(method, finalAmount, customer, input.reference, refund.refundNo, actor);
        // Take back the loyalty points earned on the refunded share.
        if (order.pointsEarned && customer) {
            const points = Math.min(customer.loyaltyPoints, Math.floor(order.pointsEarned * finalAmount / (cents(order.total) || 1)));
            if (points > 0) { this.ledger(customer, 'points', -points, refund.refundNo, 'Refund', actor); refund.pointsReversed = points; }
        }
        this.data.refunds.unshift(refund);
        order.refundedTotal = dollars(alreadyRefunded + finalAmount);
        order.status = cents(order.refundedTotal) >= cents(order.total) ? 'refunded' : 'partially_refunded';
        this.addAuditLog('FINANCIAL', `Refund ${refund.refundNo} of ${refund.amount.toFixed(2)} on ${order.receiptNo} (${method}): ${reason}. Approved by ${approvedBy}`, actor, 'WARN', false);
        if (method !== 'Exchange' && finalAmount >= cents(this.alertSettings().refundAmount)) {
            this.raiseAlert('refund', `Refund ${refund.refundNo} of ${refund.amount.toFixed(2)} on ${order.receiptNo}: ${reason}`, actor, refund.refundNo);
        }
        this.save();
        return { refund, order };
    }

    /**
     * What was bought on account was never paid for, so it comes off the account rather than out of
     * the drawer; and no more can come off the account than was put on it by this sale.
     */
    checkRefundRoute(order, method, amountCents) {
        const sum = (list, f) => list.reduce((s, x) => s + cents(f(x)), 0);
        const onAccount = sum(order.payments.filter(p => p.method === 'On Account'), p => p.amount);
        if (!onAccount && method !== 'On Account') return;
        const refunds = this.data.refunds.filter(r => r.orderId === order.id);
        const toAccount = sum(refunds, r => (r.method === 'On Account' ? r.amount : (r.paidBack && r.paidBack.method === 'On Account' ? r.paidBack.amount : 0)));
        const elsewhere = sum(refunds, r => (r.method === 'Exchange' ? (r.paidBack && r.paidBack.method !== 'On Account' ? r.paidBack.amount : 0) : (r.method === 'On Account' ? 0 : r.amount)));
        const left = method === 'On Account' ? onAccount - toAccount : cents(order.total) - onAccount - elsewhere;
        if (amountCents <= left + 1) return;
        throw new HttpError(409, method === 'On Account'
            ? `Only ${dollars(Math.max(0, left)).toFixed(2)} of this sale is on the customer's account`
            : `This sale was bought on account. ${left > 0 ? `Up to ${dollars(left).toFixed(2)} can be paid back; refund the rest` : 'Refund it'} to the customer's account.`, { code: 'REFUND_TO_ACCOUNT' });
    }

    /** Plain-text receipt for WhatsApp, SMS or email. */
    receiptText(idOrReceipt) {
        const order = this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const store = this.data.store;
        const cur = store.currency || '';
        const money = n => `${cur} ${Number(n).toFixed(2)}`;
        const lines = [
            store.name,
            store.address || null,
            store.taxId ? `Tax ID ${store.taxId}` : null,
            '',
            `Receipt ${order.receiptNo}`,
            new Date(order.soldAt).toLocaleString('en-GB'),
            order.customer && order.customer !== 'Guest' ? `Customer: ${order.customer}` : null,
            '',
            ...order.items.map(i => `${i.qty} x ${i.name}  ${money(i.lineTotal)}`),
            '',
            `Subtotal  ${money(order.subtotal)}`,
            order.discount ? `Discount${order.discountCode ? ` (${order.discountCode})` : ''}  -${money(order.discount)}` : null,
            `Tax ${order.taxRate}%  ${money(order.tax)}`,
            `TOTAL  ${money(order.total)}`,
            ...order.payments.map(p => `${p.method}  ${money(p.amount)}`),
            order.change ? `Change  ${money(order.change)}` : null,
            order.balanceDue ? `Balance due  ${money(order.balanceDue)}` : null,
            order.pointsEarned ? `Points earned: ${order.pointsEarned}` : null,
            order.status === 'voided' ? 'VOIDED' : null,
            '',
            store.receiptFooter || ''
        ];
        return lines.filter(l => l !== null).join('\n').trim();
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

    openShift(registerId, openingFloat, actor, branch = null) {
        const reg = cleanText(registerId, 40);
        if (!/^[A-Za-z0-9-]{1,40}$/.test(reg)) throw new HttpError(400, 'Invalid register id');
        const branchId = this.branchFor(branch, { strict: Boolean(branch) });
        const user = this.getRawUser(actor);
        if (user && user.branchId && user.branchId !== branchId) throw new HttpError(403, `You work at ${user.branchId}. Ask a manager to change your branch.`);
        if (!isMoney(openingFloat)) throw new HttpError(400, 'Opening float must be a non-negative amount');
        if (this.getOpenShift(reg)) throw new HttpError(409, 'This register already has an open shift');
        const shift = {
            id: uid('SHF'),
            registerId: reg,
            branchId,
            openedBy: actor,
            openedAt: new Date().toISOString(),
            openingFloat: dollars(cents(openingFloat)),
            cashMovements: [],
            status: 'open'
        };
        this.data.shifts.unshift(shift);
        this.addAuditLog('CASH', `Shift opened on ${reg} (${branchId}) with float ${shift.openingFloat.toFixed(2)}`, actor, 'INFO', false);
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
        const live = this.data.orders.filter(o => !['voided', 'cancelled'].includes(o.status));
        const orders = live.filter(o => o.shiftId === shift.id);
        const refunds = this.data.refunds.filter(r => r.shiftId === shift.id);
        const byMethod = {};
        let cashSales = 0;
        // Payments count in the shift they were taken in (deposit sales can be paid off later).
        live.forEach(o => o.payments.forEach(p => {
            if ((p.shiftId || o.shiftId) !== shift.id) return;
            byMethod[p.method] = (byMethod[p.method] || 0) + cents(p.amount);
            if (p.method === 'Cash') cashSales += cents(p.amount);
        }));
        // Change handed back comes out of the drawer.
        const changeGiven = orders.reduce((s, o) => s + cents(o.change || 0), 0);
        if (byMethod.Cash !== undefined) byMethod.Cash -= changeGiven;
        const cashRefunds = refunds.reduce((s, r) => s + (r.method === 'Cash' ? cents(r.amount) : 0)
            + (r.paidBack && r.paidBack.method === 'Cash' ? cents(r.paidBack.amount) : 0), 0);
        const paidIn = shift.cashMovements.filter(m => m.type === 'in').reduce((s, m) => s + cents(m.amount), 0);
        const paidOut = shift.cashMovements.filter(m => m.type === 'out').reduce((s, m) => s + cents(m.amount), 0);
        const expectedCashCents = cents(shift.openingFloat) + cashSales - changeGiven - cashRefunds + paidIn - paidOut;
        // Exchanges count as a refund of the returned items plus a new sale.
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
                voidsCount: this.data.orders.filter(o => o.status === 'voided' && o.shiftId === shift.id).length,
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
                movements: shift.cashMovements,
                // Gift cards sold and account repayments taken by card, Mobile Money or QR.
                otherTakings: shift.otherTakings || []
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
        if (Math.abs(variance) >= this.alertSettings().varianceAmount) {
            this.raiseAlert('cash_variance', `Shift on ${shift.registerId} closed ${variance < 0 ? 'short' : 'over'} by ${Math.abs(variance).toFixed(2)}`, actor, shift.id);
        }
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

    salesSummary({ from, to, branchId = null }) {
        const inBranch = o => !branchId || (o.branchId || 'MAIN') === branchId;
        const all = this.data.orders.filter(o => (!from || o.soldAt.slice(0, 10) >= from) && (!to || o.soldAt.slice(0, 10) <= to) && inBranch(o));
        const orders = all.filter(o => !['voided', 'cancelled'].includes(o.status));
        const branchOf = Object.fromEntries(this.data.orders.map(o => [o.receiptNo, o.branchId || 'MAIN']));
        const refunds = this.getRefunds({ from, to }).filter(r => !branchId || branchOf[r.receiptNo] === branchId);
        const byBranch = {};
        orders.forEach(o => {
            const b = byBranch[o.branchId || 'MAIN'] || (byBranch[o.branchId || 'MAIN'] = { branchId: o.branchId || 'MAIN', count: 0, sales: 0 });
            b.count++; b.sales += cents(o.total);
        });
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
            branchId: branchId || null,
            byBranch: Object.values(byBranch).map(b => ({ ...b, name: (this.getBranch(b.branchId) || {}).name || b.branchId, sales: dollars(b.sales) })).sort((a, b) => b.sales - a.sales),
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
            voidsCount: all.length - orders.length,
            openDeposits: dollars(orders.filter(o => o.status === 'layaway').reduce((s, o) => s + cents(o.balanceDue), 0)),
            byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, dollars(v)])),
            byCashier: Object.values(byCashier).map(c => ({ ...c, name: names[c.cashierId] || c.cashierId, sales: dollars(c.sales) })).sort((a, b) => b.sales - a.sales),
            byHour: byHour.filter(h => h.count).map(h => ({ ...h, sales: dollars(h.sales) })),
            topProducts: Object.values(products).sort((a, b) => b.sales - a.sales).slice(0, 10).map(p => ({ ...p, sales: dollars(p.sales) })),
            lowStock: this.lowStock(branchId).map(p => ({ sku: p.sku, name: p.name, stock: p.stock, branchId: p.branchId, reorderLevel: p.reorderLevel }))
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
        const key = pinLookup(pin, this.pinSalt());
        return this.data.users.some(u => u.id !== exceptId && u.status === 'Active' && this.pinMatches(u, pin, key));
    }

    /** Per-store, so the same PIN looks different in two stores. */
    pinSalt() {
        if (!this.data.pinSalt) this.data.pinSalt = crypto.randomBytes(16).toString('hex');
        return this.data.pinSalt;
    }

    /** Slow check only for people the quick lookup points at, or who have no lookup yet. */
    pinMatches(user, pin, key) {
        if (isCurrentLookup(user.pinLookup) && user.pinLookup !== key) return false;
        return verifySecret(pin, user.pinHash);
    }

    setPin(user, pin) {
        user.pinHash = hashSecret(pin);
        user.pinLookup = pinLookup(pin, this.pinSalt());
    }

    verifyPin(pin) {
        const value = String(pin ?? '').trim();
        if (!/^\d{4,8}$/.test(value)) return null;
        const key = pinLookup(value, this.pinSalt());
        const user = this.data.users.find(u => u.status === 'Active' && this.pinMatches(u, value, key)) || null;
        if (user && user.pinLookup !== key) user.pinLookup = key; // saved with the sign-in's audit entry
        return user;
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
            branchId: input.branchId ? this.branchFor(input.branchId, { strict: true }) : null,
            pinHash: '', mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString()
        };
        this.setPin(user, pin);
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
        if (updates.email !== undefined) {
            const email = cleanText(updates.email, 120).toLowerCase();
            if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Email is not valid');
            if (email && this.data.users.some(u => u.id !== id && (u.email || '').toLowerCase() === email)) throw new HttpError(409, 'Email already in use');
            user.email = email;
            changes.push('email');
        }
        if (updates.branchId !== undefined) {
            // null = can work at any branch.
            user.branchId = updates.branchId ? this.branchFor(updates.branchId, { strict: true }) : null;
            changes.push(`branch ${user.branchId || 'any'}`);
        }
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
                // Someone else may have taken this PIN meanwhile, and two people sharing one would sign in
                // as each other. If that can't be ruled out, the PIN stops working until an admin resets it.
                const taken = !isCurrentLookup(user.pinLookup)
                    || this.data.users.some(u => u.id !== id && u.status === 'Active' && (!isCurrentLookup(u.pinLookup) || u.pinLookup === user.pinLookup));
                if (taken) { user.pinHash = ''; user.pinLookup = null; changes.push('needs a new PIN'); }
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
        this.setPin(user, pin);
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
        this.setPin(user, pin);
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
        if (this.data.auditLogs.length > MAX_AUDIT_ENTRIES + 500) this.archiveAudit();
        if (persist) this.save();
        return entry;
    }

    /** Moves the oldest entries to a file that is only ever added to, so filling the log can't erase it. */
    archiveAudit() {
        const old = this.data.auditLogs.slice(MAX_AUDIT_ENTRIES).reverse();
        const file = this.file.replace(/\.json$/, '') + '.audit-archive.jsonl';
        fs.appendFileSync(file, old.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
        this.data.auditLogs.length = MAX_AUDIT_ENTRIES;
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

// Feature modules add their methods to the database.
require('./modules/customers').install(PosDatabase.prototype);
require('./modules/purchasing').install(PosDatabase.prototype);
require('./modules/insights').install(PosDatabase.prototype);
require('./modules/branches').install(PosDatabase.prototype);
require('./modules/pricing').install(PosDatabase.prototype);
require('./modules/payments').install(PosDatabase.prototype);
require('./modules/online').install(PosDatabase.prototype);

module.exports = { PosDatabase, publicUser, REFUND_METHODS, PAYMENT_METHODS, STOCK_REASONS };
