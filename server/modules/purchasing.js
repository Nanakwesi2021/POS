/*
 * Suppliers, purchase orders, goods receiving with batch/expiry, stock counts and
 * reorder suggestions.
 */
const { HttpError } = require('../errors');
const { cents, dollars, isMoney, cleanText, uid, today, addDays, DATE } = require('../util');

const PO_OPEN = ['draft', 'ordered', 'partially_received'];
const SALES_WINDOW_DAYS = 30;
const COVER_DAYS = 14;

const methods = {
    // ------------------------------------------------------------ suppliers
    getSupplier(id) {
        return this.data.suppliers.find(s => s.id === String(id)) || null;
    },

    listSuppliers() {
        return this.data.suppliers.filter(s => s.active !== false);
    },

    saveSupplier(id, input, actor) {
        const existing = id ? this.getSupplier(id) : null;
        if (id && !existing) throw new HttpError(404, 'Supplier not found');
        const name = cleanText(input.name ?? (existing && existing.name), 120);
        if (!name) throw new HttpError(400, 'Supplier name is required');
        const lead = input.leadTimeDays ?? (existing ? existing.leadTimeDays : 7);
        if (!Number.isInteger(lead) || lead < 0 || lead > 365) throw new HttpError(400, 'Lead time must be 0 to 365 days');
        const email = cleanText(input.email ?? (existing && existing.email), 120);
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Email looks wrong');
        const supplier = existing || { id: this.nextNumber('supplier', 'SUP'), createdAt: new Date().toISOString(), active: true };
        Object.assign(supplier, {
            name,
            contact: cleanText(input.contact ?? supplier.contact, 120),
            phone: cleanText(input.phone ?? supplier.phone, 30),
            email,
            leadTimeDays: lead,
            notes: cleanText(input.notes ?? supplier.notes, 500)
        });
        if (input.active !== undefined) supplier.active = Boolean(input.active);
        if (!existing) this.data.suppliers.push(supplier);
        this.addAuditLog('PURCHASING', `Supplier ${supplier.id} ${existing ? 'updated' : 'added'}: ${name}`, actor, 'INFO', false);
        this.save();
        return supplier;
    },

    // ------------------------------------------------------------ purchase orders
    getPurchaseOrder(id) {
        return this.data.purchaseOrders.find(p => p.id === String(id) || p.poNo === String(id)) || null;
    },

    listPurchaseOrders(status) {
        return this.data.purchaseOrders.filter(p => !status || p.status === status).slice(0, 300);
    },

    cleanPoLines(lines) {
        if (!Array.isArray(lines) || !lines.length) throw new HttpError(400, 'Add at least one item');
        if (lines.length > 500) throw new HttpError(400, 'At most 500 lines');
        const seen = new Set();
        return lines.map(l => {
            const product = l && this.getProductBySku(l.sku);
            if (!product) throw new HttpError(422, `Unknown product ${cleanText(l && l.sku, 40)}`);
            if (product.bundle) throw new HttpError(409, `${product.name} is a bundle: order its parts instead`);
            if (product.hasVariants) throw new HttpError(409, `Choose a size or colour of ${product.name}`);
            if (seen.has(product.sku)) throw new HttpError(400, `${product.sku} is listed twice`);
            seen.add(product.sku);
            if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 1e6) throw new HttpError(400, 'Quantities must be positive whole numbers');
            const cost = l.cost !== undefined ? l.cost : product.cost;
            if (!isMoney(cost)) throw new HttpError(400, 'Unit cost must be a non-negative number');
            return { sku: product.sku, name: product.name, qty: l.qty, cost: dollars(cents(cost)), received: 0 };
        });
    },

    createPurchaseOrder(input, actor) {
        const supplier = this.getSupplier(input.supplierId);
        if (!supplier) throw new HttpError(404, 'Supplier not found');
        const po = {
            id: uid('PO'),
            poNo: this.nextNumber('purchaseOrder', 'PO'),
            supplierId: supplier.id,
            supplierName: supplier.name,
            branchId: this.branchFor(input.branchId, { strict: Boolean(input.branchId) }),
            status: 'draft',
            lines: this.cleanPoLines(input.lines),
            notes: cleanText(input.notes, 500),
            createdAt: new Date().toISOString(),
            createdBy: actor,
            expectedOn: null,
            receipts: []
        };
        po.total = dollars(po.lines.reduce((s, l) => s + cents(l.cost) * l.qty, 0));
        this.data.purchaseOrders.unshift(po);
        this.addAuditLog('PURCHASING', `${po.poNo} drafted for ${supplier.name}: ${po.total.toFixed(2)}`, actor, 'INFO', false);
        this.save();
        return po;
    },

    updatePurchaseOrder(id, input, actor) {
        const po = this.getPurchaseOrder(id);
        if (!po) throw new HttpError(404, 'Purchase order not found');
        if (input.lines !== undefined) {
            if (po.status !== 'draft') throw new HttpError(409, 'Only draft orders can be edited');
            po.lines = this.cleanPoLines(input.lines);
            po.total = dollars(po.lines.reduce((s, l) => s + cents(l.cost) * l.qty, 0));
        }
        if (input.notes !== undefined) po.notes = cleanText(input.notes, 500);
        if (input.status === 'ordered') {
            if (po.status !== 'draft') throw new HttpError(409, 'Only draft orders can be sent');
            po.status = 'ordered';
            po.orderedAt = new Date().toISOString();
            po.expectedOn = addDays(today(), (this.getSupplier(po.supplierId) || {}).leadTimeDays ?? 7);
        } else if (input.status === 'cancelled') {
            if (!['draft', 'ordered'].includes(po.status)) throw new HttpError(409, 'Orders with goods received can\'t be cancelled');
            po.status = 'cancelled';
        } else if (input.status !== undefined) {
            throw new HttpError(400, 'Status can be set to ordered or cancelled');
        }
        this.addAuditLog('PURCHASING', `${po.poNo} ${input.status || 'updated'}`, actor, 'INFO', false);
        this.save();
        return po;
    },

    /**
     * Books goods in against an order. Each line may carry a batch/lot number and an expiry
     * date. Stock rises, cost becomes a weighted average, and the order tracks what's left.
     */
    receivePurchaseOrder(id, input, actor) {
        const po = this.getPurchaseOrder(id);
        if (!po) throw new HttpError(404, 'Purchase order not found');
        if (!['ordered', 'partially_received'].includes(po.status)) throw new HttpError(409, 'Mark the order as sent before receiving goods');
        if (!Array.isArray(input.lines) || !input.lines.length) throw new HttpError(400, 'Enter what arrived');
        return this.transaction(() => {
            const received = [];
            input.lines.forEach(l => {
                const line = po.lines.find(x => x.sku === String(l.sku || '').toUpperCase());
                if (!line) throw new HttpError(400, `${cleanText(l.sku, 40)} is not on ${po.poNo}`);
                if (!Number.isInteger(l.qty) || l.qty < 0) throw new HttpError(400, 'Received quantities must be whole numbers');
                if (l.qty === 0) return;
                if (l.qty > line.qty - line.received) throw new HttpError(409, `Only ${line.qty - line.received} of ${line.sku} are still expected`);
                if (l.expiresOn && !DATE.test(l.expiresOn)) throw new HttpError(400, 'Expiry must be YYYY-MM-DD');
                const product = this.getProductBySku(line.sku);
                const unitCost = l.cost !== undefined ? l.cost : line.cost;
                if (!isMoney(unitCost)) throw new HttpError(400, 'Unit cost must be a non-negative number');
                // Weighted average cost across what's on hand and what arrived.
                const onHand = Math.max(0, product.stock);
                product.cost = dollars(Math.round((cents(product.cost || 0) * onHand + cents(unitCost) * l.qty) / (onHand + l.qty)));
                const branchId = po.branchId || 'MAIN';
                const batch = cleanText(l.batch, 40);
                if (batch || l.expiresOn) {
                    product.batches = product.batches || [];
                    product.batches.push({ batch: batch || po.poNo, expiresOn: l.expiresOn || null, qty: l.qty, branchId, receivedAt: new Date().toISOString(), poNo: po.poNo });
                }
                const balance = this.changeStock(product, branchId, l.qty);
                line.received += l.qty;
                this.recordStockMovement(product, l.qty, 'received', batch ? `Batch ${batch}` : '', actor, po.poNo, branchId, balance);
                received.push({ sku: line.sku, qty: l.qty, batch: batch || null, expiresOn: l.expiresOn || null, cost: dollars(cents(unitCost)) });
            });
            if (!received.length) throw new HttpError(400, 'Nothing was received');
            po.receipts.push({ at: new Date().toISOString(), userId: actor, lines: received, note: cleanText(input.note, 200) });
            po.status = po.lines.every(l => l.received >= l.qty) ? 'received' : 'partially_received';
            this.addAuditLog('PURCHASING', `Goods received on ${po.poNo}: ${received.map(r => `${r.sku} ×${r.qty}`).join(', ')}`, actor, 'INFO', false);
            this.save();
            return po;
        });
    },

    // ------------------------------------------------------------ batches and expiry
    /** Keeps each branch's batch quantities within its stock, using up the earliest expiry first. */
    trimBatches(product, branchId = null) {
        if (!Array.isArray(product.batches) || !product.batches.length) return;
        if (!branchId) {
            [...new Set(product.batches.map(b => b.branchId || 'MAIN'))].forEach(id => this.trimBatches(product, id));
            return;
        }
        const mine = product.batches.filter(b => (b.branchId || 'MAIN') === branchId);
        let excess = mine.reduce((s, b) => s + b.qty, 0) - Math.max(0, this.branchStock(product, branchId));
        if (excess <= 0) return;
        const order = [...mine].sort((a, b) => (a.expiresOn || '9999').localeCompare(b.expiresOn || '9999'));
        for (const b of order) {
            if (excess <= 0) break;
            const take = Math.min(b.qty, excess);
            b.qty -= take;
            excess -= take;
        }
        product.batches = product.batches.filter(b => b.qty > 0);
    },

    expiringBatches(withinDays = 30) {
        const limit = addDays(today(), withinDays);
        const list = [];
        this.getProducts().forEach(p => (p.batches || []).forEach(b => {
            if (b.expiresOn && b.expiresOn <= limit && b.qty > 0) {
                list.push({ sku: p.sku, name: p.name, batch: b.batch, branchId: b.branchId || 'MAIN', expiresOn: b.expiresOn, qty: b.qty, expired: b.expiresOn < today() });
            }
        }));
        return list.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
    },

    // ------------------------------------------------------------ stock counts
    /** A full or partial stock take. Differences become 'count' adjustments. */
    recordStockCount(input, actor) {
        if (!Array.isArray(input.lines) || !input.lines.length) throw new HttpError(400, 'Enter at least one counted item');
        const branchId = this.branchFor(input.branchId, { strict: Boolean(input.branchId) });
        return this.transaction(() => {
            const lines = input.lines.slice(0, 5000).map(l => {
                const product = l && this.getProductBySku(l.sku);
                if (!product) throw new HttpError(422, `Unknown product ${cleanText(l && l.sku, 40)}`);
                if (!Number.isInteger(l.counted) || l.counted < 0) throw new HttpError(400, 'Counts must be whole numbers');
                const expected = this.branchStock(product, branchId);
                const variance = l.counted - expected;
                if (variance !== 0) this.adjustStock(product.sku, variance, 'count', cleanText(input.note, 120) || 'Stock count', actor, branchId);
                return { sku: product.sku, name: product.name, expected, counted: l.counted, variance, valueVariance: dollars(variance * cents(product.cost || 0)) };
            });
            const count = {
                id: this.nextNumber('stockCount', 'CNT'),
                branchId,
                at: new Date().toISOString(),
                userId: actor,
                note: cleanText(input.note, 200),
                lines,
                itemsCounted: lines.length,
                itemsWithVariance: lines.filter(l => l.variance).length,
                valueVariance: dollars(lines.reduce((s, l) => s + cents(l.valueVariance), 0))
            };
            this.data.stockCounts.unshift(count);
            this.addAuditLog('INVENTORY', `Stock count ${count.id}: ${count.itemsWithVariance} of ${count.itemsCounted} items differed, value ${count.valueVariance.toFixed(2)}`, actor, count.itemsWithVariance ? 'WARN' : 'INFO', false);
            this.save();
            return count;
        });
    },

    // ------------------------------------------------------------ reorder suggestions
    /**
     * How much to order: average daily sales over the last 30 days, times the supplier's lead
     * time plus two weeks of cover, minus stock on hand and already on order.
     */
    reorderSuggestions() {
        const since = addDays(today(), -SALES_WINDOW_DAYS);
        const sold = {};
        this.data.orders.filter(o => !['voided', 'cancelled'].includes(o.status) && o.soldAt.slice(0, 10) >= since)
            .forEach(o => o.items.forEach(i => { sold[i.sku] = (sold[i.sku] || 0) + i.qty; }));
        const onOrder = {};
        this.data.purchaseOrders.filter(p => PO_OPEN.includes(p.status))
            .forEach(p => p.lines.forEach(l => { onOrder[l.sku] = (onOrder[l.sku] || 0) + (l.qty - l.received); }));

        return this.getProducts().filter(p => !p.bundle && !p.hasVariants).map(p => {
            const supplier = p.supplierId ? this.getSupplier(p.supplierId) : null;
            const lead = supplier ? supplier.leadTimeDays : 7;
            const perDay = (sold[p.sku] || 0) / SALES_WINDOW_DAYS;
            const daysLeft = perDay > 0 ? Math.floor(p.stock / perDay) : null;
            const target = Math.max(Math.ceil(perDay * (lead + COVER_DAYS)), p.reorderLevel * 2);
            const suggested = Math.max(0, target - p.stock - (onOrder[p.sku] || 0));
            const urgent = p.stock <= p.reorderLevel || (daysLeft !== null && daysLeft <= lead);
            return {
                sku: p.sku, name: p.name, stock: p.stock, reorderLevel: p.reorderLevel,
                soldLast30Days: sold[p.sku] || 0, perDay: Math.round(perDay * 100) / 100, daysLeft,
                onOrder: onOrder[p.sku] || 0, suggestedQty: suggested, urgent,
                supplierId: supplier ? supplier.id : null, cost: p.cost || 0
            };
        }).filter(s => s.suggestedQty > 0 && (s.urgent || s.daysLeft !== null))
          .sort((a, b) => (b.urgent - a.urgent) || ((a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9)));
    }
};

function install(proto) {
    Object.assign(proto, methods);
}

module.exports = { install };
