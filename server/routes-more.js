/*
 * Routes for customers, gift cards, deposits, voids, exchanges, purchasing, alerts and exports.
 */
const db = require('./db');
const { hasRole, recordFailure } = require('./security');
const { HttpError } = require('./errors');
const { dateRange, approver, throttle } = require('./route-helpers');
const { maskCode } = require('./modules/customers');

const inventoryChanged = ctx => ctx.broadcast('INVENTORY_UPDATED', { products: db.getProducts() });

/** Gift card numbers are bearer credentials: only the last four digits go back to registers. */
function publicCard(card) {
    const { code, history, ...rest } = card;
    return { ...rest, code: maskCode(code), history: history.slice(0, 20) };
}

module.exports = [
    // ---------------------------------------------------------------- customers
    ['GET', /^\/api\/v1\/customers$/, null, ctx => ({ customers: db.listCustomers(ctx.url.searchParams.get('q')) })],
    ['POST', /^\/api\/v1\/customers$/, null, ctx => ({ status: 201, customer: db.createCustomer(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/customers\/([\w-]+)$/, null, (ctx, id) => db.customerHistory(id)],
    ['PUT', /^\/api\/v1\/customers\/([\w-]+)$/, null, (ctx, id) => ({
        customer: db.updateCustomer(id, ctx.body, ctx.auth.sub, { canSetLimit: hasRole(ctx.auth.role, 'Manager') })
    })],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/store-credit$/, 'Manager', (ctx, id) => db.adjustStoreCredit(id, ctx.body.amount, ctx.body.reason, ctx.auth.sub)],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/repayments$/, null, (ctx, id) => ({ status: 201, ...db.recordRepayment(id, ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- gift cards
    ['POST', /^\/api\/v1\/gift-cards$/, null, ctx => {
        const card = db.issueGiftCard(ctx.body, ctx.auth.sub);
        // The full number is shown once, at issue, so it can be printed for the customer.
        return { status: 201, giftCard: { ...publicCard(card), number: card.code } };
    }],
    ['POST', /^\/api\/v1\/gift-cards\/balance$/, null, ctx => {
        // Card numbers are bearer values: wrong guesses count like wrong PINs and lock the client out.
        const key = throttle(ctx.req, 'giftcard');
        try {
            return { giftCard: publicCard(db.usableGiftCard(ctx.body.code)) };
        } catch (err) {
            if (err.status === 404) recordFailure(key);
            throw err;
        }
    }],

    // ---------------------------------------------------------------- deposits, voids, exchanges, receipts
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/payments$/, null, (ctx, id) => ({ status: 201, ...db.addOrderPayment(id, ctx.body.payments, ctx.body.registerId, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/void$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = db.voidOrder(id, ctx.body.reason, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return result;
    }],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/exchange$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = db.exchangeOrder(id, ctx.body, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return { status: 201, ...result };
    }],
    ['GET', /^\/api\/v1\/orders\/([\w-]+)\/receipt-text$/, null, (ctx, id) => ({ text: db.receiptText(id) })],

    // ---------------------------------------------------------------- suppliers and purchasing
    ['GET', /^\/api\/v1\/suppliers$/, 'Manager', () => ({ suppliers: db.listSuppliers() })],
    ['POST', /^\/api\/v1\/suppliers$/, 'Manager', ctx => ({ status: 201, supplier: db.saveSupplier(null, ctx.body, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/suppliers\/([\w-]+)$/, 'Manager', (ctx, id) => ({ supplier: db.saveSupplier(id, ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders$/, 'Manager', ctx => ({ purchaseOrders: db.listPurchaseOrders(ctx.url.searchParams.get('status')) })],
    ['POST', /^\/api\/v1\/purchase-orders$/, 'Manager', ctx => ({ status: 201, purchaseOrder: db.createPurchaseOrder(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', (ctx, id) => {
        const po = db.getPurchaseOrder(id);
        if (!po) throw new HttpError(404, 'Purchase order not found');
        return { purchaseOrder: po };
    }],
    ['PUT', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', (ctx, id) => ({ purchaseOrder: db.updatePurchaseOrder(id, ctx.body, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/purchase-orders\/([\w-]+)\/receive$/, 'Manager', (ctx, id) => {
        const po = db.receivePurchaseOrder(id, ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { purchaseOrder: po };
    }],
    ['GET', /^\/api\/v1\/reorder-suggestions$/, 'Manager', () => ({ suggestions: db.reorderSuggestions() })],
    ['GET', /^\/api\/v1\/stock-counts$/, 'Manager', () => ({ counts: db.data.stockCounts.slice(0, 50) })],
    ['POST', /^\/api\/v1\/stock-counts$/, 'Manager', ctx => {
        const count = db.recordStockCount(ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { status: 201, count };
    }],
    ['GET', /^\/api\/v1\/expiring$/, 'Manager', ctx => ({ batches: db.expiringBatches(Math.min(Number(ctx.url.searchParams.get('days')) || 30, 365)) })],

    // ---------------------------------------------------------------- alerts and exports
    ['GET', /^\/api\/v1\/alerts$/, 'Manager', ctx => db.listAlerts({ includeAcknowledged: ctx.url.searchParams.get('all') === '1' })],
    ['POST', /^\/api\/v1\/alerts\/([\w-]+)\/ack$/, 'Manager', (ctx, id) => ({ alert: db.acknowledgeAlert(id, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/alerts\/settings$/, 'Admin', ctx => ({ settings: db.updateAlertSettings(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/exports\/([a-z-]+)\.csv$/, 'Manager', (ctx, kind) => {
        const csv = db.exportCsv(kind, dateRange(ctx.url));
        db.addAuditLog('DATA', `Exported ${kind}.csv`, ctx.auth.sub);
        ctx.res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="omnipos-${kind}.csv"`
        });
        ctx.res.end('﻿' + csv); // BOM so Excel reads UTF-8
        return undefined;
    }]
];
