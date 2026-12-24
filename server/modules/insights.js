/*
 * Alerts for unusual activity, and CSV exports for accountants.
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');
const { cents, dollars, cleanText } = require('../util');
const { maskCode } = require('./customers');
const { between, LIVE } = require('../storage/sql');

const DEFAULT_ALERTS = { refundAmount: 100, discountPercent: 20, adjustmentUnits: 10, varianceAmount: 5, refundsPerCashierPerDay: 3 };

/** Stops spreadsheet apps running a cell as a formula (CSV injection). */
function csvCell(value) {
    let s = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csvRows = (columns, rows) => rows.map(r => `${columns.map(c => csvCell(c[1](r))).join(',')}\r\n`).join('');
const toCsv = (columns, rows) => `${columns.map(c => csvCell(c[0])).join(',')}\r\n${csvRows(columns, rows)}`;

const methods = {
    alertSettings() {
        return { ...DEFAULT_ALERTS, ...(this.state.store.alerts || {}) };
    },

    raiseAlert(type, message, userId, reference) {
        const alert = {
            id: `ALR-${crypto.randomUUID()}`,
            at: new Date().toISOString(),
            type,
            message: cleanText(message, 300),
            userId,
            reference: reference || null,
            acknowledged: false
        };
        return this.table('alerts').add(alert);
    },

    /** Several refunds by one person in a day is a pattern worth a second alert. */
    async checkRefundPattern(alert) {
        const day = alert.at.slice(0, 10);
        const refunds = await this.table('refunds').where('user_id = ? AND created_day = ?', [alert.userId, day]);
        const count = refunds.filter(r => r.method !== 'Exchange').length
            + await this.table('orders').count('voided_by = ? AND voided_day = ?', [alert.userId, day]);
        if (count !== this.alertSettings().refundsPerCashierPerDay + 1) return;
        this.table('alerts').add({ ...alert, id: `ALR-${crypto.randomUUID()}`, type: 'pattern', message: `${this.userName(alert.userId)} has made ${count} refunds or voids today` });
    },

    userName(id) {
        const u = this.lists.users.find(x => x.id === id);
        return u ? u.name : id;
    },

    /** Stored alerts plus live ones worked out now (low stock, expiring batches, overdue accounts). */
    async listAlerts({ includeAcknowledged = false } = {}) {
        const stored = (await this.table('alerts').where(includeAcknowledged ? 'true' : 'NOT acknowledged', [], { limit: 300 }))
            .map(a => ({ ...a, userName: this.userName(a.userId) }));
        const live = [];
        const several = this.listBranches().length > 1;
        this.lowStock().forEach(p => live.push({ type: 'low_stock', message: `${p.name} (${p.sku}): ${p.stock} left${several ? ` at ${p.branchId}` : ''}, reorder at ${p.reorderLevel}`, reference: p.sku }));
        this.expiringBatches(30).forEach(b => live.push({
            type: b.expired ? 'expired' : 'expiring',
            message: `${b.name} batch ${b.batch}: ${b.qty} ${b.expired ? 'expired' : 'expire'} on ${b.expiresOn}`,
            reference: b.sku
        }));
        (await this.table('customers').where('owes > 0 AND owes > credit_limit AND credit_limit >= 0', [], { oldestFirst: true }))
            .forEach(c => live.push({ type: 'over_limit', message: `${c.name} owes ${c.accountBalance.toFixed(2)}, over their ${c.creditLimit.toFixed(2)} limit`, reference: c.id }));
        return { alerts: stored, live, settings: this.alertSettings() };
    },

    async acknowledgeAlert(id, actor) {
        const alert = await this.table('alerts').get(id);
        if (!alert) throw new HttpError(404, 'Alert not found');
        alert.acknowledged = true;
        alert.acknowledgedBy = actor;
        alert.acknowledgedAt = new Date().toISOString();
        this.addAuditLog('SECURITY', `Alert reviewed: ${alert.message}`, actor);
        return alert;
    },

    updateAlertSettings(input, actor) {
        const next = this.alertSettings();
        Object.keys(DEFAULT_ALERTS).forEach(k => {
            if (input[k] === undefined) return;
            const v = Number(input[k]);
            if (!Number.isFinite(v) || v < 0 || v > 1e7) throw new HttpError(400, `${k} must be a non-negative number`);
            next[k] = v;
        });
        this.state.store.alerts = next;
        this.addAuditLog('CONFIG', `Alert thresholds changed: ${JSON.stringify(next)}`, actor, 'WARN');
        return next;
    },

    // ------------------------------------------------------------ CSV exports
    async exportCsv(kind, { from, to }) {
        const name = id => this.userName(id);
        // Written a page at a time, so a big shop's export doesn't hold every record at once.
        const table = async (collection, column, columns, { rowsOf = r => [r], where = null, oldestFirst = false } = {}) => {
            const { sql, params } = between(column, from, to);
            const parts = [toCsv(columns, [])];
            for await (const page of this.table(collection).pages(where ? `${sql} AND ${where}` : sql, params, { oldestFirst })) parts.push(csvRows(columns, page.flatMap(rowsOf)));
            return parts.join('');
        };
        switch (kind) {
            case 'sales':
                return table('orders', 'sold_day', [
                    ['Receipt', o => o.receiptNo], ['Date', o => o.soldAt], ['Register', o => o.registerId], ['Cashier', o => name(o.cashierId)],
                    ['Customer', o => o.customer], ['Customer ID', o => o.customerId || ''], ['Status', o => o.status],
                    ['Subtotal', o => o.subtotal.toFixed(2)], ['Discount', o => o.discount.toFixed(2)], ['Promo', o => o.discountCode || ''],
                    ['Tax', o => o.tax.toFixed(2)], ['Total', o => o.total.toFixed(2)], ['Refunded', o => (o.refundedTotal || 0).toFixed(2)],
                    ['Balance due', o => (o.balanceDue || 0).toFixed(2)],
                    ['Payments', o => o.payments.map(p => `${p.method} ${p.amount.toFixed(2)}`).join('; ')],
                    ['Cost of goods', o => dollars(o.items.reduce((s, i) => s + cents(i.cost || 0) * i.qty, 0)).toFixed(2)],
                    ['Offline', o => (o.offline ? 'yes' : 'no')], ['Price flagged', o => (o.flagged ? 'yes' : 'no')]
                ]);
            case 'sale-lines':
                return table('orders', 'sold_day', [
                    ['Receipt', r => r.o.receiptNo], ['Date', r => r.o.soldAt], ['SKU', r => r.i.sku], ['Product', r => r.i.name],
                    ['Qty', r => r.i.qty], ['Unit price', r => r.i.price.toFixed(2)], ['Line total', r => r.i.lineTotal.toFixed(2)],
                    ['Unit cost', r => (r.i.cost || 0).toFixed(2)]
                ], { rowsOf: o => o.items.map(i => ({ o, i })), where: LIVE });
            case 'refunds':
                return table('refunds', 'created_day', [
                    ['Refund', r => r.refundNo], ['Date', r => r.createdAt], ['Receipt', r => r.receiptNo], ['By', r => name(r.userId)],
                    ['Approved by', r => name(r.approvedBy)], ['Method', r => r.method], ['Reason', r => r.reason],
                    ['Subtotal', r => r.subtotal.toFixed(2)], ['Discount', r => r.discount.toFixed(2)], ['Tax', r => r.tax.toFixed(2)],
                    ['Amount', r => r.amount.toFixed(2)], ['Paid back', r => (r.paidBack ? `${r.paidBack.method} ${r.paidBack.amount.toFixed(2)}` : '')],
                    ['Items', r => r.lines.map(l => `${l.sku} x${l.qty}`).join('; ')]
                ]);
            case 'stock':
                return toCsv([
                    ['SKU', p => p.sku], ['Barcode', p => p.barcode || ''], ['Product', p => p.name], ['Category', p => p.category],
                    ['Price', p => p.price.toFixed(2)], ['Unit cost', p => (p.cost || 0).toFixed(2)], ['On hand', p => p.stock],
                    ['Stock value at cost', p => dollars(cents(p.cost || 0) * Math.max(0, p.stock)).toFixed(2)], ['Reorder level', p => p.reorderLevel],
                    ['By branch', p => Object.entries(p.stockByBranch || {}).map(([b, n]) => `${b}: ${n}`).join('; ')],
                    ['Batches', p => (p.batches || []).map(b => `${b.branchId || 'MAIN'} ${b.batch} x${b.qty}${b.expiresOn ? ` exp ${b.expiresOn}` : ''}`).join('; ')],
                    ['Active', p => (p.active === false ? 'no' : 'yes')]
                ], this.getProducts({ includeInactive: true }));
            case 'stock-movements':
                return table('stockMovements', 'day', [
                    ['Date', m => m.at], ['Branch', m => m.branchId || 'MAIN'], ['SKU', m => m.sku], ['Change', m => m.delta], ['Balance', m => m.balance], ['Reason', m => m.reason],
                    ['Note', m => m.note], ['Reference', m => m.reference || ''], ['By', m => name(m.userId)]
                ]);
            case 'customers':
                return table('customers', null, [
                    ['ID', c => c.id], ['Name', c => c.name], ['Phone', c => c.phone || ''], ['Email', c => c.email || ''],
                    ['Loyalty points', c => c.loyaltyPoints], ['Store credit', c => c.storeCredit.toFixed(2)],
                    ['Owes on account', c => c.accountBalance.toFixed(2)], ['Credit limit', c => c.creditLimit.toFixed(2)], ['Since', c => c.createdAt]
                ], { oldestFirst: true });
            case 'gift-cards':
                return table('giftCards', null, [
                    ['Card', g => maskCode(g.code)], ['Issued', g => g.issuedAt], ['Paid by', g => g.paidBy], ['Initial', g => g.initial.toFixed(2)],
                    ['Balance', g => g.balance.toFixed(2)], ['Expires', g => g.expiresOn || ''], ['Active', g => (g.active ? 'yes' : 'no')]
                ], { oldestFirst: true });
            case 'shifts':
                return table('shifts', 'opened_day', [
                    ['Shift', s => s.id], ['Register', s => s.registerId], ['Opened', s => s.openedAt], ['Opened by', s => name(s.openedBy)],
                    ['Closed', s => s.closedAt || ''], ['Closed by', s => (s.closedBy ? name(s.closedBy) : '')],
                    ['Net sales', s => (s.zReport ? s.zReport.netSales.toFixed(2) : '')], ['Expected cash', s => (s.zReport ? s.zReport.cash.expected.toFixed(2) : '')],
                    ['Counted cash', s => (s.countedCash ?? '')], ['Variance', s => (s.zReport ? s.zReport.cash.variance.toFixed(2) : '')]
                ]);
            default:
                throw new HttpError(404, 'Unknown export');
        }
    }
};

function install(proto) {
    Object.assign(proto, methods);
}

module.exports = { install, csvCell };
