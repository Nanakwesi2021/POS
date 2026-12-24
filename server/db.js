/*
 * One store's business rules: catalog, sales, refunds, shifts, reports, staff and the audit log.
 *
 * A PosDatabase lives for one unit of work (storage/index.js). It reads records from the unit and
 * changes them as plain objects; the unit saves every change together, or none if anything throws.
 * So a method may throw halfway: nothing it did is kept. Methods that look into the growing
 * tables (sales, customers, shifts...) are async; the catalog and settings are already at hand.
 */
const { hashSecret, verifySecret, hasRole, pinLookup, isCurrentLookup } = require('./security');
const { HttpError } = require('./errors');
const { nextEntry, chainChecker } = require('./audit');
const { LIVE, between, centsOf } = require('./storage/sql');

const MAX_ITEMS_PER_ORDER = 500;
const MAX_QTY_PER_LINE = 10000;
const PAYMENT_METHODS = ['Cash', 'Card', 'Mobile Money', 'QR', 'Gift Card', 'Store Credit', 'Loyalty Points', 'On Account'];
// Exchange credit is only created by the exchange flow, never sent by a register.
const REFUND_METHODS = ['Cash', 'Card', 'Mobile Money', 'QR', 'Gift Card', 'Store Credit', 'On Account'];
const MAX_OFFLINE_DAYS = 60;
const ROLES = ['Cashier', 'Manager', 'Admin'];
const STOCK_REASONS = ['received', 'count', 'damaged', 'theft', 'return', 'expired', 'other'];
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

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

class PosDatabase {
    constructor(unit) {
        this.unit = unit;
        /** Settings, counters and the end of the audit chain. */
        this.state = unit.state;
        /** Whole catalog lists. To look one record up, prefer the find methods: they copy less. */
        this.lists = {};
        for (const name of ['products', 'promotions', 'users', 'branches', 'suppliers', 'apiKeys']) {
            Object.defineProperty(this.lists, name, { get: () => unit.list(name).all() });
        }
    }

    /** A growing table: orders, refunds, customers and so on. See HistoryTable. */
    table(name) {
        return this.unit.table(name);
    }

    nextNumber(counter, prefix) {
        this.state.counters[counter] = (this.state.counters[counter] || 0) + 1;
        return `${prefix}-${String(this.state.counters[counter]).padStart(6, '0')}`;
    }

    /** Marks an approval as used. False if it already was. */
    async spendApproval(id, expiresAt) {
        const { rowCount } = await this.unit.client.query('INSERT INTO used_approvals VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, expiresAt]);
        return rowCount === 1;
    }

    // =====================================================================
    // Store settings
    // =====================================================================

    getStore() {
        return this.state.store;
    }

    updateStore(updates, actor) {
        const store = this.state.store;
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
        this.addAuditLog('CONFIG', 'Store settings updated', actor);
        return store;
    }

    // =====================================================================
    // Catalog and stock
    // =====================================================================

    getProducts({ includeInactive = false } = {}) {
        const list = includeInactive ? this.lists.products : this.lists.products.filter(p => p.active !== false);
        list.forEach(p => { if (p.bundle) this.refreshBundleStock(p); });
        return list;
    }

    getProductBySku(sku) {
        const key = String(sku ?? '').toLowerCase();
        return this.unit.list('products').find(p => p.sku.toLowerCase() === key || (p.barcode && p.barcode === String(sku)));
    }

    getProductById(id) {
        return this.unit.list('products').find(p => p.id === Number(id));
    }

    createProduct(input, actor) {
        const sku = cleanText(input.sku, 40).toUpperCase();
        const name = cleanText(input.name, 120);
        if (!/^[A-Z0-9-]{2,40}$/.test(sku)) throw new HttpError(400, 'SKU must be 2-40 letters, digits or dashes');
        if (!name) throw new HttpError(400, 'Product name is required');
        if (!isMoney(input.price)) throw new HttpError(400, 'Price must be a non-negative number');
        if (this.getProductBySku(sku)) throw new HttpError(409, `SKU ${sku} already exists`);
        this.checkBarcode(input.barcode);
        const stock = Number.isInteger(input.stock) && input.stock >= 0 ? input.stock : 0;
        const product = {
            id: Math.max(0, ...this.lists.products.map(p => p.id)) + 1,
            sku,
            barcode: cleanText(input.barcode, 40) || null,
            name,
            category: cleanText(input.category, 60) || 'General',
            price: dollars(cents(input.price)),
            cost: isMoney(input.cost) ? dollars(cents(input.cost)) : 0,
            stock: 0,
            stockByBranch: Object.fromEntries(this.listBranches({ includeInactive: true }).map(b => [b.id, 0])),
            reorderLevel: Number.isInteger(input.reorderLevel) && input.reorderLevel >= 0 ? input.reorderLevel : 5,
            image: /^https:\/\//.test(input.image || '') ? cleanText(input.image, 2000) : '',
            active: true
        };
        this.applyPricingFields(product, input);
        if (product.bundle && stock > 0) throw new HttpError(400, 'Bundles have no stock of their own');
        this.lists.products.push(product);
        if (stock > 0) {
            const branchId = this.branchFor(input.branchId, { strict: true });
            const balance = this.changeStock(product, branchId, stock);
            this.recordStockMovement(product, stock, 'received', 'Opening stock', actor, null, branchId, balance);
        }
        this.addAuditLog('INVENTORY', `Product created: ${product.name} (${sku})`, actor);
        return product;
    }

    /** Scanning a code must find one product, so a barcode can't repeat or match another SKU. */
    checkBarcode(raw, ownSku = null) {
        const code = cleanText(raw, 40);
        const other = code && this.lists.products.find(p => p.sku !== ownSku && (p.barcode === code || p.sku.toLowerCase() === code.toLowerCase()));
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
        this.addAuditLog('INVENTORY', `Product ${product.sku} updated: ${changes.join(', ') || 'no changes'}`, actor);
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
        this.addAuditLog('INVENTORY', `Stock ${delta > 0 ? '+' : ''}${delta} ${product.sku} (${reason})`, actor, reason === 'theft' || reason === 'damaged' ? 'WARN' : 'INFO');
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
        return this.table('stockMovements').add(movement);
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

    async getStockMovements(sku) {
        return this.table('stockMovements').where(sku ? 'sku = ?' : 'true', sku ? [String(sku).toUpperCase()] : [], { limit: 500 });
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
        return this.lists.promotions;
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
        const idx = this.lists.promotions.findIndex(p => p.code === code);
        if (idx >= 0) this.lists.promotions[idx] = promo;
        else this.lists.promotions.push(promo);
        this.addAuditLog('CONFIG', `Promotion ${code} saved (${promo.type} ${promo.value}, ${promo.active ? 'active' : 'inactive'})`, actor);
        return promo;
    }

    /** Returns the discount in cents a code gives on a subtotal, or throws why it can't be used. */
    promoDiscountCents(code, subtotalCents) {
        const promo = this.lists.promotions.find(p => p.code === String(code || '').toUpperCase());
        if (!promo || !promo.active) throw new HttpError(404, 'Promo code not recognised');
        if (promo.expiresOn && promo.expiresOn < today()) throw new HttpError(410, 'Promo code has expired');
        if (promo.minSubtotal && subtotalCents < cents(promo.minSubtotal)) {
            throw new HttpError(422, `Promo code needs a subtotal of at least ${promo.minSubtotal.toFixed(2)}`);
        }
        let discount = promo.type === 'percent' ? Math.round(subtotalCents * promo.value / 100) : cents(promo.value);
        const cap = Math.round(subtotalCents * (this.state.store.maxDiscountPercent ?? 100) / 100);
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
        const taxRate = Number(this.state.store.taxRate) || 0;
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
    async createOrder(orderData, actor, { offline = false, exchangeCredit = 0, exchangeRef = null, online = null } = {}) {
        if (!orderData || typeof orderData !== 'object') throw new HttpError(400, 'Order must be an object');

        const providedId = orderData.txId ?? orderData.txNumber;
        const txId = providedId !== undefined && providedId !== null && String(providedId).trim()
            ? cleanText(providedId, 64)
            : uid('TX');
        const existing = await this.table('orders').first('tx_id = ?', [txId]);
        if (existing) {
            // A repeat has the same contents. Anything else is a different sale using an old id: say so, don't swallow it.
            const units = list => (Array.isArray(list) ? list : []).reduce((n, i) => n + (Number(i && (i.qty ?? i.quantity ?? 1)) || 0), 0);
            if (!online && (units(orderData.items) !== units(existing.items) || (isMoney(orderData.total) && Math.abs(cents(orderData.total) - cents(existing.total)) > 1))) {
                throw new HttpError(409, `This transaction id already belongs to sale ${existing.receiptNo}. Start a new sale.`, { code: 'TX_REUSED' });
            }
            return { order: existing, alreadyProcessed: true };
        }

        const registerId = online ? 'ONLINE' : (cleanText(orderData.registerId, 40) || 'REG-01');
        const shift = online ? null : await this.getOpenShift(registerId);
        if (!offline && !online && !shift) throw new HttpError(409, 'Open a shift on this register before taking sales', { code: 'NO_OPEN_SHIFT' });
        const seller = online ? null : this.getRawUser(actor);
        if (!offline && seller && seller.branchId && shift.branchId && seller.branchId !== shift.branchId) throw new HttpError(403, `You work at ${seller.branchId}. This register is at ${shift.branchId}.`);
        const soldAt = offline ? this.offlineSaleTime(orderData.soldAt) : null;

        const customer = orderData.customerId ? await this.getCustomer(orderData.customerId) : null;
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
            const minDeposit = Math.round(charged.total * (this.state.store.layawayMinDepositPercent ?? 20) / 100);
            if (payments.paid < minDeposit) throw new HttpError(422, `A deposit of at least ${dollars(minDeposit).toFixed(2)} is needed`);
        }
        await this.checkTenders(payments.list, customer);
        await this.checkIntents(payments.list, { offline });

        // Deduct stock at the shift's branch (deposit sales reserve it straight away).
        const branchId = shift ? (shift.branchId || 'MAIN') : this.branchFor(orderData.branchId, { strict: Boolean(online) });
        quote.lines.forEach(line => this.stockLines(line.sku, line.qty).forEach(({ product, qty }) => {
            const before = this.branchStock(product, branchId);
            const balance = this.changeStock(product, branchId, -qty, { clamp: true });
            this.recordStockMovement(product, balance - before, 'sale', line.sku !== product.sku ? `Bundle ${line.sku}` : '', actor, txId, branchId, balance);
            if (before < qty) {
                this.addAuditLog('INVENTORY', `Oversold ${product.sku}: sold ${qty}, had ${before}`, actor, 'WARN');
            }
        }));

        const receiptNo = this.nextNumber('receipt', 'R');
        const now = new Date().toISOString();
        await this.markIntentsUsed(payments.list, receiptNo, { offline, actor });
        await this.applyTenders(payments.list, customer, receiptNo, actor, -1);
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

        this.table('orders').add(order);
        if (order.status === 'completed') await this.earnPoints(order, actor);
        if (order.flagged) {
            this.addAuditLog('FINANCIAL', `Offline sale ${order.receiptNo} charged ${order.total.toFixed(2)}; catalog price is ${dollars(quote._cents.total).toFixed(2)}`, actor, 'WARN');
            this.raiseAlert('price_variance', `Offline sale ${order.receiptNo} charged ${order.total.toFixed(2)} but the catalog price is ${dollars(quote._cents.total).toFixed(2)}`, actor, order.receiptNo);
        }
        if (offline) {
            if (soldAt.doubt) this.raiseAlert('offline_sale', `Offline sale ${order.receiptNo}: ${soldAt.doubt}`, actor, order.receiptNo);
            if (!shift && order.payments.some(p => p.method === 'Cash')) this.raiseAlert('offline_sale', `Offline sale ${order.receiptNo} took cash but no shift was open on ${registerId}, so no drawer count includes it`, actor, order.receiptNo);
        }
        if (charged.discount && charged.subtotal && charged.discount * 100 / charged.subtotal >= this.alertSettings().discountPercent) {
            this.raiseAlert('discount', `Sale ${order.receiptNo} had a ${Math.round(charged.discount * 100 / charged.subtotal)}% discount (${order.discount.toFixed(2)})`, actor, order.receiptNo);
        }
        this.addAuditLog('FINANCIAL', `Sale ${order.receiptNo} (${txId}) ${order.total.toFixed(2)}${order.status === 'layaway' ? `, deposit ${dollars(payments.paid).toFixed(2)}` : ''}`, actor);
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
    async addOrderPayment(idOrReceipt, list, registerId, actor) {
        const order = await this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        if (!['layaway', 'awaiting_pickup', 'ready', 'to_ship'].includes(order.status) || cents(order.balanceDue) <= 0) throw new HttpError(409, 'This sale has nothing left to pay');
        const shift = await this.getOpenShift(cleanText(registerId, 40) || order.registerId);
        if (!shift) throw new HttpError(409, 'Open a shift before taking payments', { code: 'NO_OPEN_SHIFT' });
        const due = cents(order.balanceDue);
        const payments = this.validatePayments(list, due, { allowPartial: true });
        if (!payments.paid) throw new HttpError(400, 'Enter an amount');
        const customer = order.customerId ? await this.getCustomer(order.customerId) : null;
        await this.checkTenders(payments.list, customer);
        await this.checkIntents(payments.list);
        await this.markIntentsUsed(payments.list, order.receiptNo, { actor });
        await this.applyTenders(payments.list, customer, order.receiptNo, actor, -1);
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
                await this.earnPoints(order, actor);
            }
        }
        this.addAuditLog('FINANCIAL', `Payment ${dollars(payments.paid).toFixed(2)} on ${order.receiptNo}; ${order.balanceDue.toFixed(2)} left`, actor);
        return { order, change: dollars(payments.change) };
    }

    /**
     * Cancels a sale as if it never happened: same shift only, nothing refunded yet.
     * Stock, gift cards, store credit, points and account balances are all put back.
     */
    async voidOrder(idOrReceipt, reason, actor, approvedBy) {
        const order = await this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const why = cleanText(reason, 200);
        if (!why) throw new HttpError(400, 'A reason is required');
        if (!['completed', 'layaway'].includes(order.status)) throw new HttpError(409, `A ${order.status.replace('_', ' ')} sale can't be voided`);
        if (cents(order.refundedTotal || 0) > 0) throw new HttpError(409, 'Part of this sale was refunded. Refund the rest instead.');
        if (order.exchangeOf) throw new HttpError(409, 'Sales made in an exchange can\'t be voided. Refund them instead.');
        const shift = order.shiftId ? await this.getShift(order.shiftId) : null;
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Only sales from the current open shift can be voided. Refund it instead.');
        if (order.payments.some(p => p.shiftId && p.shiftId !== order.shiftId)) throw new HttpError(409, 'Payments were taken in another shift. Refund it instead.');

        order.items.forEach(item => this.restock(item, item.qty, order, 'void', why, actor));
        const customer = order.customerId ? await this.getCustomer(order.customerId) : null;
        await this.applyTenders(order.payments, customer, order.receiptNo, actor, +1);
        if (order.pointsEarned && customer) this.ledger(customer, 'points', -order.pointsEarned, order.receiptNo, 'Sale voided', actor);
        order.status = 'voided';
        order.voidedAt = new Date().toISOString();
        order.voidedBy = actor;
        order.voidApprovedBy = approvedBy;
        order.voidReason = why;
        this.addAuditLog('FINANCIAL', `Sale ${order.receiptNo} of ${order.total.toFixed(2)} voided: ${why}. Approved by ${approvedBy}`, actor, 'WARN');
        await this.checkRefundPattern(this.raiseAlert('void', `Sale ${order.receiptNo} (${order.total.toFixed(2)}) was voided: ${why}`, actor, order.receiptNo));
        return { order };
    }

    /**
     * Swaps items: the returned lines become credit towards new items. The customer pays
     * any difference, or gets it back by `balanceMethod`.
     */
    async exchangeOrder(idOrReceipt, input, actor, approvedBy) {
        const original = await this.findOrder(idOrReceipt);
        if (!original) throw new HttpError(404, 'Sale not found');
        const registerId = cleanText(input.registerId, 40) || original.registerId;
        if (!await this.getOpenShift(registerId)) throw new HttpError(409, 'Open a shift before exchanges', { code: 'NO_OPEN_SHIFT' });
        if (!Array.isArray(input.items) || !input.items.length) throw new HttpError(400, 'Choose the new items');

        const { refund } = await this.refundOrder(original.id, {
            lines: input.returnLines, reason: input.reason || 'Exchange', method: 'Exchange', restock: input.restock !== false, registerId
        }, actor, approvedBy, { exchange: true });

        const quote = this.quote(input.items, null, { customer: original.customerId ? await this.getCustomer(original.customerId) : null });
        const creditCents = cents(refund.amount);
        const applied = Math.min(creditCents, quote._cents.total);
        const extraPaid = (Array.isArray(input.payments) ? input.payments : []).reduce((sum, p) => sum + (isMoney(p && p.amount) ? cents(p.amount) : 0), 0);
        if (quote._cents.total - applied > 1 && extraPaid + 1 < quote._cents.total - applied) {
            throw new HttpError(400, `Take ${dollars(quote._cents.total - applied).toFixed(2)} for the difference`);
        }
        const { order } = await this.createOrder({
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
            const customer = order.customerId ? await this.getCustomer(order.customerId) : null;
            await this.checkRefundRoute(original, method, leftover);
            await this.returnFunds(method, leftover, customer, input.reference, refund.refundNo, actor);
            refund.paidBack = { method, amount: dollars(leftover) };
        }
        refund.exchangeReceiptNo = order.receiptNo;
        this.addAuditLog('FINANCIAL', `Exchange on ${original.receiptNo}: credit ${refund.amount.toFixed(2)}, new sale ${order.receiptNo} ${order.total.toFixed(2)}`, actor);
        return { refund, order, owedBack: dollars(leftover) };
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

    async getOrders({ from, to, limit = 200 } = {}) {
        const range = between('sold_day', from, to);
        return this.table('orders').where(range.sql, range.params, { limit: Math.max(1, Math.min(Number(limit) || 200, 1000)) });
    }

    async findOrder(idOrReceipt) {
        const key = String(idOrReceipt);
        return this.table('orders').first('id = ? OR receipt_no = ? OR tx_id = ?', [key, key, key]);
    }

    // =====================================================================
    // Refunds
    // =====================================================================

    async refundOrder(idOrReceipt, input, actor, approvedBy, { exchange = false } = {}) {
        const order = await this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const reason = cleanText(input.reason, 200);
        if (!reason) throw new HttpError(400, 'A refund reason is required');
        if (order.status === 'voided') throw new HttpError(409, 'This sale was voided');
        if (order.status === 'layaway') throw new HttpError(409, 'Collect the balance before refunding a deposit sale');
        if (['awaiting_pickup', 'ready', 'to_ship'].includes(order.status)) throw new HttpError(409, 'This online order hasn\'t been handed over. Cancel it instead.');
        if (order.status === 'cancelled') throw new HttpError(409, 'This order was cancelled');
        const method = exchange ? 'Exchange' : REFUND_METHODS.find(m => m.toLowerCase() === String(input.method || 'Cash').toLowerCase());
        if (!method) throw new HttpError(400, `Refund method must be one of: ${REFUND_METHODS.join(', ')}`);
        const customer = order.customerId ? await this.getCustomer(order.customerId) : null;
        if (['Store Credit', 'On Account'].includes(method) && !customer) throw new HttpError(400, `${method === 'On Account' ? 'An account refund' : 'Store credit'} needs a customer on the sale`);
        if (method === 'Gift Card' && !cleanText(input.reference, 64)) throw new HttpError(400, 'Enter the gift card to refund to');
        if (!Array.isArray(input.lines) || input.lines.length === 0) throw new HttpError(400, 'Choose at least one item to refund');

        const shift = await this.getOpenShift(cleanText(input.registerId, 40) || order.registerId);
        if (method === 'Cash' && !shift) throw new HttpError(409, 'Open a shift before giving cash refunds', { code: 'NO_OPEN_SHIFT' });

        const already = {};
        (await this.refundsOf(order)).forEach(r => r.lines.forEach(l => { already[l.sku] = (already[l.sku] || 0) + l.qty; }));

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
        if (!exchange) await this.checkRefundRoute(order, method, finalAmount);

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
        if (method !== 'Exchange') await this.returnFunds(method, finalAmount, customer, input.reference, refund.refundNo, actor);
        // Take back the loyalty points earned on the refunded share.
        if (order.pointsEarned && customer) {
            const points = Math.min(customer.loyaltyPoints, Math.floor(order.pointsEarned * finalAmount / (cents(order.total) || 1)));
            if (points > 0) { this.ledger(customer, 'points', -points, refund.refundNo, 'Refund', actor); refund.pointsReversed = points; }
        }
        this.table('refunds').add(refund);
        order.refundedTotal = dollars(alreadyRefunded + finalAmount);
        order.status = cents(order.refundedTotal) >= cents(order.total) ? 'refunded' : 'partially_refunded';
        this.addAuditLog('FINANCIAL', `Refund ${refund.refundNo} of ${refund.amount.toFixed(2)} on ${order.receiptNo} (${method}): ${reason}. Approved by ${approvedBy}`, actor, 'WARN');
        if (method !== 'Exchange' && finalAmount >= cents(this.alertSettings().refundAmount)) {
            await this.checkRefundPattern(this.raiseAlert('refund', `Refund ${refund.refundNo} of ${refund.amount.toFixed(2)} on ${order.receiptNo}: ${reason}`, actor, refund.refundNo));
        }
        return { refund, order };
    }

    /**
     * What was bought on account was never paid for, so it comes off the account rather than out of
     * the drawer; and no more can come off the account than was put on it by this sale.
     */
    async checkRefundRoute(order, method, amountCents) {
        const sum = (list, f) => list.reduce((s, x) => s + cents(f(x)), 0);
        const onAccount = sum(order.payments.filter(p => p.method === 'On Account'), p => p.amount);
        if (!onAccount && method !== 'On Account') return;
        const refunds = await this.refundsOf(order);
        const toAccount = sum(refunds, r => (r.method === 'On Account' ? r.amount : (r.paidBack && r.paidBack.method === 'On Account' ? r.paidBack.amount : 0)));
        const elsewhere = sum(refunds, r => (r.method === 'Exchange' ? (r.paidBack && r.paidBack.method !== 'On Account' ? r.paidBack.amount : 0) : (r.method === 'On Account' ? 0 : r.amount)));
        const left = method === 'On Account' ? onAccount - toAccount : cents(order.total) - onAccount - elsewhere;
        if (amountCents <= left + 1) return;
        throw new HttpError(409, method === 'On Account'
            ? `Only ${dollars(Math.max(0, left)).toFixed(2)} of this sale is on the customer's account`
            : `This sale was bought on account. ${left > 0 ? `Up to ${dollars(left).toFixed(2)} can be paid back; refund the rest` : 'Refund it'} to the customer's account.`, { code: 'REFUND_TO_ACCOUNT' });
    }

    /** Plain-text receipt for WhatsApp, SMS or email. */
    async receiptText(idOrReceipt) {
        const order = await this.findOrder(idOrReceipt);
        if (!order) throw new HttpError(404, 'Sale not found');
        const store = this.state.store;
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

    async getRefunds({ from, to } = {}) {
        const range = between('created_day', from, to);
        return this.table('refunds').where(range.sql, range.params);
    }

    async refundsOf(order) {
        return this.table('refunds').where('order_id = ?', [order.id]);
    }

    // =====================================================================
    // Shifts and cash drawer
    // =====================================================================

    async getOpenShift(registerId) {
        return this.table('shifts').first("register_id = ? AND status = 'open'", [registerId]);
    }

    async getShift(id) {
        return this.table('shifts').get(id);
    }

    async openShift(registerId, openingFloat, actor, branch = null) {
        const reg = cleanText(registerId, 40);
        if (!/^[A-Za-z0-9-]{1,40}$/.test(reg)) throw new HttpError(400, 'Invalid register id');
        const branchId = this.branchFor(branch, { strict: Boolean(branch) });
        const user = this.getRawUser(actor);
        if (user && user.branchId && user.branchId !== branchId) throw new HttpError(403, `You work at ${user.branchId}. Ask a manager to change your branch.`);
        if (!isMoney(openingFloat)) throw new HttpError(400, 'Opening float must be a non-negative amount');
        if (await this.getOpenShift(reg)) throw new HttpError(409, 'This register already has an open shift');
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
        this.table('shifts').add(shift);
        this.addAuditLog('CASH', `Shift opened on ${reg} (${branchId}) with float ${shift.openingFloat.toFixed(2)}`, actor);
        return shift;
    }

    async addCashMovement(shiftId, type, amount, reason, actor) {
        const shift = await this.getShift(shiftId);
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Shift is not open');
        if (!['in', 'out'].includes(type)) throw new HttpError(400, 'Type must be in or out');
        if (!isMoney(amount) || cents(amount) === 0) throw new HttpError(400, 'Amount must be greater than zero');
        const why = cleanText(reason, 200);
        if (!why) throw new HttpError(400, 'A reason is required');
        if (type === 'out' && cents(amount) > (await this.shiftTotals(shift)).expectedCashCents) {
            throw new HttpError(409, 'Not enough cash in the drawer');
        }
        const movement = { id: uid('CSH'), at: new Date().toISOString(), type, amount: dollars(cents(amount)), reason: why, userId: actor };
        shift.cashMovements.push(movement);
        this.addAuditLog('CASH', `Cash ${type === 'in' ? 'paid in' : 'paid out'} ${movement.amount.toFixed(2)} on ${shift.registerId}: ${why}`, actor, type === 'out' ? 'WARN' : 'INFO');
        return movement;
    }

    async shiftTotals(shift) {
        const all = await this.table('orders').where('shift_ids @> ARRAY[?]::text[]', [shift.id]);
        const live = all.filter(o => !['voided', 'cancelled'].includes(o.status));
        const orders = live.filter(o => o.shiftId === shift.id);
        const refunds = await this.table('refunds').where('shift_id = ?', [shift.id]);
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
                voidsCount: all.filter(o => o.status === 'voided' && o.shiftId === shift.id).length,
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

    async shiftReport(shiftId) {
        const shift = await this.getShift(shiftId);
        if (!shift) throw new HttpError(404, 'Shift not found');
        return (await this.shiftTotals(shift)).report;
    }

    async closeShift(shiftId, countedCash, note, actor) {
        const shift = await this.getShift(shiftId);
        if (!shift || shift.status !== 'open') throw new HttpError(409, 'Shift is not open');
        if (!isMoney(countedCash)) throw new HttpError(400, 'Counted cash must be a non-negative amount');
        shift.countedCash = dollars(cents(countedCash));
        shift.closedAt = new Date().toISOString();
        shift.closedBy = actor;
        shift.closeNote = cleanText(note, 300);
        shift.status = 'closed';
        const { report } = await this.shiftTotals(shift);
        shift.zReport = report;
        const variance = report.cash.variance;
        if (Math.abs(variance) >= this.alertSettings().varianceAmount) {
            this.raiseAlert('cash_variance', `Shift on ${shift.registerId} closed ${variance < 0 ? 'short' : 'over'} by ${Math.abs(variance).toFixed(2)}`, actor, shift.id);
        }
        this.addAuditLog('CASH', `Shift closed on ${shift.registerId}: expected ${report.cash.expected.toFixed(2)}, counted ${shift.countedCash.toFixed(2)}, variance ${variance.toFixed(2)}`, actor, Math.abs(variance) >= 1 ? 'WARN' : 'INFO');
        return report;
    }

    async listShifts(limit = 50) {
        return (await this.table('shifts').where('true', [], { limit })).map(s => ({
            id: s.id, registerId: s.registerId, status: s.status, openedAt: s.openedAt, openedBy: s.openedBy,
            closedAt: s.closedAt || null, closedBy: s.closedBy || null,
            variance: s.zReport ? s.zReport.cash.variance : null, netSales: s.zReport ? s.zReport.netSales : null
        }));
    }

    // =====================================================================
    // Reports
    // =====================================================================

    /** Added up inside the database, so a year of sales doesn't have to be read into the server. */
    async salesSummary({ from, to, branchId = null }) {
        const range = between('sold_day', from, to);
        const where = `store_id = $1 AND ${range.sql}${branchId ? ' AND branch_id = ?' : ''}`;
        const params = [...range.params, ...(branchId ? [branchId] : [])];
        const orders = this.table('orders');
        const n = v => Number(v || 0);

        const groups = await orders.sql(`
            WITH sale AS (
                SELECT branch_id, orders.status, d."cashierId" AS cashier, d.flagged,
                    extract(hour FROM d."soldAt" AT TIME ZONE ?::text)::int AS hour,
                    ${centsOf('d.total')} AS total, ${centsOf('d.discount')} AS discount, ${centsOf('d.tax')} AS tax,
                    ${centsOf('coalesce(d.change, 0)')} AS change, ${centsOf('coalesce(d."balanceDue", 0)')} AS due
                FROM orders, json_to_record(doc) AS d("cashierId" text, flagged boolean, "soldAt" timestamptz, total numeric, discount numeric,
                    tax numeric, change numeric, "balanceDue" numeric)
                WHERE ${where} AND orders.${LIVE})
            SELECT grouping(branch_id, cashier, hour) AS kind, branch_id, cashier, hour, count(*) AS count, sum(total) AS total,
                sum(discount) AS discount, sum(tax) AS tax, sum(change) AS change,
                count(*) FILTER (WHERE flagged) AS flagged, sum(due) FILTER (WHERE status = 'layaway') AS deposits
            FROM sale GROUP BY GROUPING SETS ((), (branch_id), (cashier), (hour))`, [TIME_ZONE, ...params]);
        const [all] = groups.filter(g => g.kind === 7);
        const byBranch = groups.filter(g => g.kind === 3);
        const byCashier = groups.filter(g => g.kind === 5);
        const byHour = groups.filter(g => g.kind === 6);

        const methods = await orders.sql(`SELECT p.method, sum(${centsOf('p.amount')}) AS amount
            FROM orders, json_to_recordset(doc->'payments') AS p(method text, amount numeric) WHERE ${where} AND ${LIVE} GROUP BY 1`, params);
        const byMethod = Object.fromEntries(methods.map(m => [m.method, n(m.amount)]));
        if (n(all.change)) byMethod.Cash = (byMethod.Cash || 0) - n(all.change);

        const products = await orders.sql(`SELECT i.sku, max(i.name) AS name, sum(i.qty) AS qty,
                sum(${centsOf('i.price')} * i.qty) AS sales, sum(${centsOf('coalesce(i.cost, 0)')} * i.qty) AS cost
            FROM orders, json_to_recordset(doc->'items') AS i(sku text, name text, qty numeric, price numeric, cost numeric) WHERE ${where} AND ${LIVE} GROUP BY 1 ORDER BY sales DESC, sku`, params);
        const cost = products.reduce((sum, p) => sum + n(p.cost), 0);

        const voidsCount = await orders.count(`${range.sql}${branchId ? ' AND branch_id = ?' : ''} AND NOT (${LIVE})`, params);

        const refundRange = between('r.created_day', from, to);
        const [refunds] = await this.table('refunds').sql(`SELECT count(*) AS count, sum(${centsOf("r.doc->>'amount'")}) AS amount, sum(${centsOf("r.doc->>'tax'")}) AS tax
            FROM refunds r${branchId ? ' JOIN orders o ON o.store_id = r.store_id AND o.id = r.order_id AND o.branch_id = ?' : ''}
            WHERE r.store_id = $1 AND ${refundRange.sql}`, [...(branchId ? [branchId] : []), ...refundRange.params]);

        const gross = n(all.total);
        const net = gross - n(refunds.amount);
        const tax = n(all.tax) - n(refunds.tax);
        const salesCount = n(all.count);
        const bySales = (a, b) => b.sales - a.sales;
        return {
            from: from || null,
            to: to || null,
            branchId: branchId || null,
            byBranch: byBranch.map(b => ({ branchId: b.branch_id, count: n(b.count), sales: dollars(n(b.total)), name: (this.getBranch(b.branch_id) || {}).name || b.branch_id })).sort(bySales),
            salesCount,
            grossSales: dollars(gross),
            discounts: dollars(n(all.discount)),
            refundsCount: n(refunds.count),
            refunds: dollars(n(refunds.amount)),
            netSales: dollars(net),
            tax: dollars(tax),
            averageSale: salesCount ? dollars(gross / salesCount) : 0,
            estimatedGrossMargin: dollars(net - tax - cost),
            flaggedSales: n(all.flagged),
            voidsCount,
            openDeposits: dollars(n(all.deposits)),
            byMethod: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, dollars(v)])),
            byCashier: byCashier.map(c => ({ cashierId: c.cashier, count: n(c.count), sales: dollars(n(c.total)), name: this.userName(c.cashier) })).sort(bySales),
            byHour: byHour.map(h => ({ hour: h.hour, sales: dollars(n(h.total)), count: n(h.count) })).sort((a, b) => a.hour - b.hour),
            topProducts: products.slice(0, 10).map(p => ({ sku: p.sku, name: p.name, qty: n(p.qty), sales: dollars(n(p.sales)) })),
            lowStock: this.lowStock(branchId).map(p => ({ sku: p.sku, name: p.name, stock: p.stock, branchId: p.branchId, reorderLevel: p.reorderLevel }))
        };
    }

    // =====================================================================
    // Staff and sign-in
    // =====================================================================

    getUsers() {
        return this.lists.users.map(publicUser);
    }

    getRawUser(id) {
        return this.lists.users.find(u => u.id === id) || null;
    }

    pinInUse(pin, exceptId) {
        const key = pinLookup(pin, this.pinSalt());
        return this.lists.users.some(u => u.id !== exceptId && u.status === 'Active' && this.pinMatches(u, pin, key));
    }

    /** Per-store, so the same PIN looks different in two stores. */
    pinSalt() {
        return this.state.pinSalt;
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
        const user = this.lists.users.find(u => u.status === 'Active' && this.pinMatches(u, value, key)) || null;
        if (user && user.pinLookup !== key) user.pinLookup = key; // saved with the sign-in's audit entry
        return user;
    }

    verifyPassword(email, password) {
        const user = this.lists.users.find(u => u.status === 'Active' && u.passwordHash && u.email.toLowerCase() === String(email).toLowerCase());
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
        if (email && this.lists.users.some(u => u.email.toLowerCase() === email)) throw new HttpError(409, 'Email already in use');
        checkPinStrength(pin);
        if (this.pinInUse(pin)) throw new HttpError(409, 'That PIN is already used by someone else');
        const nextNum = Math.max(900, ...this.lists.users.map(u => Number(String(u.id).replace(/\D/g, '')) || 0)) + 1;
        const user = {
            id: `EMP-${nextNum}`, name, email, role, status: 'Active',
            branchId: input.branchId ? this.branchFor(input.branchId, { strict: true }) : null,
            pinHash: '', mustChangePin: true, tokenVersion: 0, createdAt: new Date().toISOString()
        };
        this.setPin(user, pin);
        this.lists.users.push(user);
        this.addAuditLog('SECURITY', `Staff created: ${name} (${user.id}, ${role})`, actor);
        return publicUser(user);
    }

    updateUser(id, updates, actor) {
        const user = this.getRawUser(id);
        if (!user) throw new HttpError(404, 'Staff member not found');
        const activeAdmins = this.lists.users.filter(u => u.role === 'Admin' && u.status === 'Active');
        const losesAdmin = user.role === 'Admin' && user.status === 'Active'
            && ((updates.role !== undefined && updates.role !== 'Admin') || (updates.status !== undefined && updates.status !== 'Active'));
        if (losesAdmin && activeAdmins.length <= 1) throw new HttpError(409, 'At least one active Admin is required');
        const changes = [];
        if (updates.name !== undefined) { user.name = cleanText(updates.name, 80) || user.name; changes.push('name'); }
        if (updates.email !== undefined) {
            const email = cleanText(updates.email, 120).toLowerCase();
            if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Email is not valid');
            if (email && this.lists.users.some(u => u.id !== id && (u.email || '').toLowerCase() === email)) throw new HttpError(409, 'Email already in use');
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
                    || this.lists.users.some(u => u.id !== id && u.status === 'Active' && (!isCurrentLookup(u.pinLookup) || u.pinLookup === user.pinLookup));
                if (taken) { user.pinHash = ''; user.pinLookup = null; changes.push('needs a new PIN'); }
                user.mustChangePin = true;
            }
            changes.push(`status ${user.status} -> ${updates.status}`);
            user.status = updates.status;
            user.tokenVersion++;
        }
        this.addAuditLog('SECURITY', `Staff ${id} updated: ${changes.join(', ') || 'no changes'}`, actor);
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
        this.addAuditLog('SECURITY', `PIN reset for ${user.name} (${id})`, actor, 'WARN');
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
        this.addAuditLog('SECURITY', `${user.name} changed their PIN`, id);
        return user;
    }

    revokeSessions(id, actor) {
        const user = this.getRawUser(id);
        if (!user) throw new HttpError(404, 'Staff member not found');
        user.tokenVersion++;
        this.addAuditLog('SECURITY', `Signed-in sessions revoked for ${user.name}`, actor);
    }

    canAct(user, role) {
        return Boolean(user && user.status === 'Active' && hasRole(user.role, role));
    }

    // =====================================================================
    // Tamper-evident audit log (hash chain)
    // =====================================================================

    addAuditLog(category, action, userId = 'SYSTEM', severity = 'INFO') {
        return this.table('auditLogs').add(nextEntry(this.state, category, action, userId, severity));
    }

    async getAuditLogs(limit = 500) {
        return this.table('auditLogs').where('true', [], { limit });
    }

    /** Recomputes every hash; any edited, removed or reordered entry breaks the chain. */
    async verifyAuditChain() {
        const chain = chainChecker();
        const entries = this.state.audit.seq;
        for await (const page of this.table('auditLogs').pages('true', [], { oldestFirst: true })) {
            for (const entry of page) {
                const broken = chain.check(entry);
                if (broken) return { valid: false, entries, ...broken };
            }
        }
        if (chain.end.hash !== this.state.audit.hash) return { valid: false, entries: chain.entries, brokenAt: chain.end.seq + 1, problem: 'the newest entries are missing' };
        return { valid: true, entries: chain.entries, latestHash: chain.end.hash };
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
