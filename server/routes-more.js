/*
 * Routes for customers, gift cards, deposits, voids, exchanges, purchasing, alerts and exports.
 */
const { hasRole, recordFailure } = require('./security');
const { HttpError } = require('./errors');
const { dateRange, approver, throttle } = require('./route-helpers');
const { maskCode } = require('./modules/customers');
const stores = require('./stores');

/**
 * Cash goes into a drawer that gets counted, and M-Pesa can be confirmed. Nothing here checks a card
 * or QR payment, so a manager vouches for it before it becomes a gift card or clears a debt.
 */
function vouched(ctx) {
    const method = ctx.db.takingMethod(ctx.body.method);
    if (method === 'Cash' || (method === 'Mobile Money' && ctx.db.mpesaRequired())) return true;
    return Boolean(approver(ctx, 'Manager'));
}

const inventoryChanged = ctx => ctx.broadcast('INVENTORY_UPDATED', { products: ctx.db.getProducts() });

/** Gift card numbers are bearer credentials: only the last four digits go back to registers. */
function publicCard(card) {
    const { code, history, ...rest } = card;
    return { ...rest, code: maskCode(code), history: history.slice(0, 20) };
}

module.exports = [
    // ---------------------------------------------------------------- customers
    ['GET', /^\/api\/v1\/customers$/, null, ctx => ({ customers: ctx.db.listCustomers(ctx.url.searchParams.get('q')) })],
    ['POST', /^\/api\/v1\/customers$/, null, ctx => ({ status: 201, customer: ctx.db.createCustomer(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/customers\/([\w-]+)$/, null, (ctx, id) => ctx.db.customerHistory(id)],
    ['PUT', /^\/api\/v1\/customers\/([\w-]+)$/, null, (ctx, id) => ({
        customer: ctx.db.updateCustomer(id, ctx.body, ctx.auth.sub, { canSetLimit: hasRole(ctx.auth.role, 'Manager') })
    })],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/store-credit$/, 'Manager', (ctx, id) => ctx.db.adjustStoreCredit(id, ctx.body.amount, ctx.body.reason, ctx.auth.sub)],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/repayments$/, null, (ctx, id) => {
        if (!vouched(ctx)) return undefined;
        return { status: 201, ...ctx.db.recordRepayment(id, ctx.body, ctx.auth.sub) };
    }],

    // ---------------------------------------------------------------- gift cards
    ['POST', /^\/api\/v1\/gift-cards$/, null, ctx => {
        if (!vouched(ctx)) return undefined;
        const card = ctx.db.issueGiftCard(ctx.body, ctx.auth.sub);
        // The full number is shown once, at issue, so it can be printed for the customer.
        return { status: 201, giftCard: { ...publicCard(card), number: card.code } };
    }],
    ['POST', /^\/api\/v1\/gift-cards\/balance$/, null, ctx => {
        // Card numbers are bearer values: wrong guesses count like wrong PINs and lock the client out.
        const key = throttle(ctx.req, 'giftcard');
        try {
            return { giftCard: publicCard(ctx.db.usableGiftCard(ctx.body.code)) };
        } catch (err) {
            if (err.status === 404) recordFailure(key);
            throw err;
        }
    }],

    // ---------------------------------------------------------------- deposits, voids, exchanges, receipts
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/payments$/, null, (ctx, id) => ({ status: 201, ...ctx.db.addOrderPayment(id, ctx.body.payments, ctx.body.registerId, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/void$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = ctx.db.voidOrder(id, ctx.body.reason, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return result;
    }],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/exchange$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = ctx.db.exchangeOrder(id, ctx.body, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return { status: 201, ...result };
    }],
    ['GET', /^\/api\/v1\/orders\/([\w-]+)\/receipt-text$/, null, (ctx, id) => ({ text: ctx.db.receiptText(id) })],

    // ---------------------------------------------------------------- suppliers and purchasing
    ['GET', /^\/api\/v1\/suppliers$/, 'Manager', ctx => ({ suppliers: ctx.db.listSuppliers() })],
    ['POST', /^\/api\/v1\/suppliers$/, 'Manager', ctx => ({ status: 201, supplier: ctx.db.saveSupplier(null, ctx.body, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/suppliers\/([\w-]+)$/, 'Manager', (ctx, id) => ({ supplier: ctx.db.saveSupplier(id, ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders$/, 'Manager', ctx => ({ purchaseOrders: ctx.db.listPurchaseOrders(ctx.url.searchParams.get('status')) })],
    ['POST', /^\/api\/v1\/purchase-orders$/, 'Manager', ctx => ({ status: 201, purchaseOrder: ctx.db.createPurchaseOrder(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', (ctx, id) => {
        const po = ctx.db.getPurchaseOrder(id);
        if (!po) throw new HttpError(404, 'Purchase order not found');
        return { purchaseOrder: po };
    }],
    ['PUT', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', (ctx, id) => ({ purchaseOrder: ctx.db.updatePurchaseOrder(id, ctx.body, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/purchase-orders\/([\w-]+)\/receive$/, 'Manager', (ctx, id) => {
        const po = ctx.db.receivePurchaseOrder(id, ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { purchaseOrder: po };
    }],
    ['GET', /^\/api\/v1\/reorder-suggestions$/, 'Manager', ctx => ({ suggestions: ctx.db.reorderSuggestions() })],
    ['GET', /^\/api\/v1\/stock-counts$/, 'Manager', ctx => ({ counts: ctx.db.data.stockCounts.slice(0, 50) })],
    ['POST', /^\/api\/v1\/stock-counts$/, 'Manager', ctx => {
        const count = ctx.db.recordStockCount(ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { status: 201, count };
    }],
    ['GET', /^\/api\/v1\/expiring$/, 'Manager', ctx => ({ batches: ctx.db.expiringBatches(Math.min(Number(ctx.url.searchParams.get('days')) || 30, 365)) })],

    // ---------------------------------------------------------------- branches and transfers
    ['GET', /^\/api\/v1\/branches$/, null, ctx => ({ branches: ctx.db.listBranches({ includeInactive: hasRole(ctx.auth.role, 'Admin') }) })],
    ['POST', /^\/api\/v1\/branches$/, 'Admin', ctx => {
        const limit = (stores.PLANS[ctx.auth.store.plan] || stores.PLANS.basic).branches;
        return { status: 201, branch: ctx.db.createBranch(ctx.body, ctx.auth.sub, limit) };
    }],
    ['PUT', /^\/api\/v1\/branches\/([\w-]+)$/, 'Admin', (ctx, id) => ({ branch: ctx.db.updateBranch(id, ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/stock-matrix$/, 'Manager', ctx => ctx.db.stockMatrix()],
    ['GET', /^\/api\/v1\/transfers$/, 'Manager', ctx => ({ transfers: ctx.db.listTransfers() })],
    ['POST', /^\/api\/v1\/transfers$/, 'Manager', ctx => {
        const transfer = ctx.db.createTransfer(ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { status: 201, transfer };
    }],
    ['POST', /^\/api\/v1\/transfers\/([\w-]+)\/(receive|cancel)$/, 'Manager', (ctx, id, action) => {
        const transfer = ctx.db.finishTransfer(id, action, ctx.auth.sub);
        inventoryChanged(ctx);
        return { transfer };
    }],

    // ---------------------------------------------------------------- alerts and exports
    ['GET', /^\/api\/v1\/alerts$/, 'Manager', ctx => ctx.db.listAlerts({ includeAcknowledged: ctx.url.searchParams.get('all') === '1' })],
    ['POST', /^\/api\/v1\/alerts\/([\w-]+)\/ack$/, 'Manager', (ctx, id) => ({ alert: ctx.db.acknowledgeAlert(id, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/alerts\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updateAlertSettings(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/exports\/([a-z-]+)\.csv$/, 'Manager', (ctx, kind) => {
        const csv = ctx.db.exportCsv(kind, dateRange(ctx.url));
        ctx.db.addAuditLog('DATA', `Exported ${kind}.csv`, ctx.auth.sub);
        ctx.res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="omnipos-${kind}.csv"`
        });
        ctx.res.end('﻿' + csv); // BOM so Excel reads UTF-8
        return undefined;
    }]
];
