/*
 * Alerts for unusual activity, and CSV exports for accountants.
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');
const { cents, dollars, cleanText } = require('../util');
const { maskCode } = require('./customers');

const DEFAULT_ALERTS = { refundAmount: 100, discountPercent: 20, adjustmentUnits: 10, varianceAmount: 5, refundsPerCashierPerDay: 3 };
const MAX_ALERTS = 5000;

/** Stops spreadsheet apps running a cell as a formula (CSV injection). */
function csvCell(value) {
    let s = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(columns, rows) {
    return [columns.map(c => csvCell(c[0])).join(','), ...rows.map(r => columns.map(c => csvCell(c[1](r))).join(','))].join('\r\n') + '\r\n';
}

const methods = {
    alertSettings() {
        return { ...DEFAULT_ALERTS, ...(this.data.store.alerts || {}) };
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
        this.data.alerts.unshift(alert);
        if (this.data.alerts.length > MAX_ALERTS) this.data.alerts.length = MAX_ALERTS;

        // Several refunds by one person in a day is a pattern worth a second alert.
        if (type === 'refund' || type === 'void') {
            const day = alert.at.slice(0, 10);
            const count = this.data.refunds.filter(r => r.userId === userId && r.createdAt.slice(0, 10) === day && r.method !== 'Exchange').length
                + this.data.orders.filter(o => o.voidedBy === userId && (o.voidedAt || '').slice(0, 10) === day).length;
            const limit = this.alertSettings().refundsPerCashierPerDay;
            if (count === limit + 1) {
                this.data.alerts.unshift({ ...alert, id: `ALR-${crypto.randomUUID()}`, type: 'pattern', message: `${this.userName(userId)} has made ${count} refunds or voids today` });
            }
        }
        return alert;
    },

    userName(id) {
        const u = this.data.users.find(x => x.id === id);
        return u ? u.name : id;
    },

    /** Stored alerts plus live ones worked out now (low stock, expiring batches, overdue accounts). */
    listAlerts({ includeAcknowledged = false } = {}) {
        const stored = this.data.alerts.filter(a => includeAcknowledged || !a.acknowledged).slice(0, 300)
            .map(a => ({ ...a, userName: this.userName(a.userId) }));
        const live = [];
        const several = this.listBranches().length > 1;
        this.lowStock().forEach(p => live.push({ type: 'low_stock', message: `${p.name} (${p.sku}): ${p.stock} left${several ? ` at ${p.branchId}` : ''}, reorder at ${p.reorderLevel}`, reference: p.sku }));
        this.expiringBatches(30).forEach(b => live.push({
            type: b.expired ? 'expired' : 'expiring',
            message: `${b.name} batch ${b.batch}: ${b.qty} ${b.expired ? 'expired' : 'expire'} on ${b.expiresOn}`,
            reference: b.sku
        }));
        this.data.customers.filter(c => cents(c.accountBalance) > cents(c.creditLimit) && c.creditLimit >= 0 && cents(c.accountBalance) > 0)
            .forEach(c => live.push({ type: 'over_limit', message: `${c.name} owes ${c.accountBalance.toFixed(2)}, over their ${c.creditLimit.toFixed(2)} limit`, reference: c.id }));
        return { alerts: stored, live, settings: this.alertSettings() };
    },

    acknowledgeAlert(id, actor) {
        const alert = this.data.alerts.find(a => a.id === id);
        if (!alert) throw new HttpError(404, 'Alert not found');
        alert.acknowledged = true;
        alert.acknowledgedBy = actor;
        alert.acknowledgedAt = new Date().toISOString();
        this.addAuditLog('SECURITY', `Alert reviewed: ${alert.message}`, actor, 'INFO', false);
        this.save();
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
        this.data.store.alerts = next;
        this.addAuditLog('CONFIG', `Alert thresholds changed: ${JSON.stringify(next)}`, actor, 'WARN', false);
        this.save();
        return next;
    },

    // ------------------------------------------------------------ CSV exports
    exportCsv(kind, { from, to }) {
        const inRange = d => (!from || d.slice(0, 10) >= from) && (!to || d.slice(0, 10) <= to);
        const name = id => this.userName(id);
        switch (kind) {
            case 'sales':
                return toCsv([
                    ['Receipt', o => o.receiptNo], ['Date', o => o.soldAt], ['Register', o => o.registerId], ['Cashier', o => name(o.cashierId)],
                    ['Customer', o => o.customer], ['Customer ID', o => o.customerId || ''], ['Status', o => o.status],
                    ['Subtotal', o => o.subtotal.toFixed(2)], ['Discount', o => o.discount.toFixed(2)], ['Promo', o => o.discountCode || ''],
                    ['Tax', o => o.tax.toFixed(2)], ['Total', o => o.total.toFixed(2)], ['Refunded', o => (o.refundedTotal || 0).toFixed(2)],
                    ['Balance due', o => (o.balanceDue || 0).toFixed(2)],
                    ['Payments', o => o.payments.map(p => `${p.method} ${p.amount.toFixed(2)}`).join('; ')],
                    ['Cost of goods', o => dollars(o.items.reduce((s, i) => s + cents(i.cost || 0) * i.qty, 0)).toFixed(2)],
                    ['Offline', o => (o.offline ? 'yes' : 'no')], ['Price flagged', o => (o.flagged ? 'yes' : 'no')]
                ], this.data.orders.filter(o => inRange(o.soldAt)));
            case 'sale-lines': {
                const rows = [];
                this.data.orders.filter(o => inRange(o.soldAt) && !['voided', 'cancelled'].includes(o.status)).forEach(o => o.items.forEach(i => rows.push({ o, i })));
                return toCsv([
                    ['Receipt', r => r.o.receiptNo], ['Date', r => r.o.soldAt], ['SKU', r => r.i.sku], ['Product', r => r.i.name],
                    ['Qty', r => r.i.qty], ['Unit price', r => r.i.price.toFixed(2)], ['Line total', r => r.i.lineTotal.toFixed(2)],
                    ['Unit cost', r => (r.i.cost || 0).toFixed(2)]
                ], rows);
            }
            case 'refunds':
                return toCsv([
                    ['Refund', r => r.refundNo], ['Date', r => r.createdAt], ['Receipt', r => r.receiptNo], ['By', r => name(r.userId)],
                    ['Approved by', r => name(r.approvedBy)], ['Method', r => r.method], ['Reason', r => r.reason],
                    ['Subtotal', r => r.subtotal.toFixed(2)], ['Discount', r => r.discount.toFixed(2)], ['Tax', r => r.tax.toFixed(2)],
                    ['Amount', r => r.amount.toFixed(2)], ['Paid back', r => (r.paidBack ? `${r.paidBack.method} ${r.paidBack.amount.toFixed(2)}` : '')],
                    ['Items', r => r.lines.map(l => `${l.sku} x${l.qty}`).join('; ')]
                ], this.data.refunds.filter(r => inRange(r.createdAt)));
            case 'stock':
                return toCsv([
                    ['SKU', p => p.sku], ['Barcode', p => p.barcode || ''], ['Product', p => p.name], ['Category', p => p.category],
                    ['Price', p => p.price.toFixed(2)], ['Unit cost', p => (p.cost || 0).toFixed(2)], ['On hand', p => p.stock],
                    ['Stock value at cost', p => dollars(cents(p.cost || 0) * Math.max(0, p.stock)).toFixed(2)], ['Reorder level', p => p.reorderLevel],
                    ['By branch', p => Object.entries(p.stockByBranch || {}).map(([b, n]) => `${b}: ${n}`).join('; ')],
                    ['Batches', p => (p.batches || []).map(b => `${b.branchId || 'MAIN'} ${b.batch} x${b.qty}${b.expiresOn ? ` exp ${b.expiresOn}` : ''}`).join('; ')],
                    ['Active', p => (p.active === false ? 'no' : 'yes')]
                ], this.data.products);
            case 'stock-movements':
                return toCsv([
                    ['Date', m => m.at], ['Branch', m => m.branchId || 'MAIN'], ['SKU', m => m.sku], ['Change', m => m.delta], ['Balance', m => m.balance], ['Reason', m => m.reason],
                    ['Note', m => m.note], ['Reference', m => m.reference || ''], ['By', m => name(m.userId)]
                ], this.data.stockMovements.filter(m => inRange(m.at)));
            case 'customers':
                return toCsv([
                    ['ID', c => c.id], ['Name', c => c.name], ['Phone', c => c.phone || ''], ['Email', c => c.email || ''],
                    ['Loyalty points', c => c.loyaltyPoints], ['Store credit', c => c.storeCredit.toFixed(2)],
                    ['Owes on account', c => c.accountBalance.toFixed(2)], ['Credit limit', c => c.creditLimit.toFixed(2)], ['Since', c => c.createdAt]
                ], this.data.customers);
            case 'gift-cards':
                return toCsv([
                    ['Card', g => maskCode(g.code)], ['Issued', g => g.issuedAt], ['Paid by', g => g.paidBy], ['Initial', g => g.initial.toFixed(2)],
                    ['Balance', g => g.balance.toFixed(2)], ['Expires', g => g.expiresOn || ''], ['Active', g => (g.active ? 'yes' : 'no')]
                ], this.data.giftCards);
            case 'shifts':
                return toCsv([
                    ['Shift', s => s.id], ['Register', s => s.registerId], ['Opened', s => s.openedAt], ['Opened by', s => name(s.openedBy)],
                    ['Closed', s => s.closedAt || ''], ['Closed by', s => (s.closedBy ? name(s.closedBy) : '')],
                    ['Net sales', s => (s.zReport ? s.zReport.netSales.toFixed(2) : '')], ['Expected cash', s => (s.zReport ? s.zReport.cash.expected.toFixed(2) : '')],
                    ['Counted cash', s => (s.countedCash ?? '')], ['Variance', s => (s.zReport ? s.zReport.cash.variance.toFixed(2) : '')]
                ], this.data.shifts.filter(s => inRange(s.openedAt)));
            default:
                throw new HttpError(404, 'Unknown export');
        }
    }
};

function install(proto) {
    Object.assign(proto, methods);
}

module.exports = { install, csvCell };
