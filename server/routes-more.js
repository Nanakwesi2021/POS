/*
 * Routes for customers, gift cards, deposits, voids, exchanges, purchasing, alerts and exports.
 */
const { hasRole } = require('./security');
const { recordFailure } = require('./limits');
const { HttpError } = require('./errors');
const { dateRange, approver, throttle } = require('./route-helpers');
const { maskCode } = require('./modules/customers');
const stores = require('./stores');

/**
 * Cash goes into a drawer that gets counted, and M-Pesa can be confirmed. Nothing here checks a card
 * or QR payment, so a manager vouches for it before it becomes a gift card or clears a debt.
 */
async function vouched(ctx) {
    const method = ctx.db.takingMethod(ctx.body.method);
    if (method === 'Cash' || (method === 'Mobile Money' && ctx.db.mpesaRequired())) return;
    await approver(ctx, 'Manager');
}

const inventoryChanged = ctx => ctx.broadcast('INVENTORY_UPDATED');

/** Gift card numbers are bearer credentials: only the last four digits go back to registers. */
function publicCard(card) {
    const { code, history, ...rest } = card;
    return { ...rest, code: maskCode(code), history: history.slice(0, 20) };
}

module.exports = [
    // ---------------------------------------------------------------- customers
    ['GET', /^\/api\/v1\/customers$/, null, async ctx => ({ customers: await ctx.db.listCustomers(ctx.url.searchParams.get('q')) })],
    ['POST', /^\/api\/v1\/customers$/, null, async ctx => ({ status: 201, customer: await ctx.db.createCustomer(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/customers\/([\w-]+)$/, null, async (ctx, id) => await ctx.db.customerHistory(id)],
    ['PUT', /^\/api\/v1\/customers\/([\w-]+)$/, null, async (ctx, id) => ({
        customer: await ctx.db.updateCustomer(id, ctx.body, ctx.auth.sub, { canSetLimit: hasRole(ctx.auth.role, 'Manager') })
    })],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/store-credit$/, 'Manager', async (ctx, id) => await ctx.db.adjustStoreCredit(id, ctx.body.amount, ctx.body.reason, ctx.auth.sub)],
    ['POST', /^\/api\/v1\/customers\/([\w-]+)\/repayments$/, null, async (ctx, id) => {
        await vouched(ctx);
        return { status: 201, ...await ctx.db.recordRepayment(id, ctx.body, ctx.auth.sub) };
    }],

    // ---------------------------------------------------------------- gift cards
    ['POST', /^\/api\/v1\/gift-cards$/, null, async ctx => {
        await vouched(ctx);
        const card = await ctx.db.issueGiftCard(ctx.body, ctx.auth.sub);
        // The full number is shown once, at issue, so it can be printed for the customer.
        return { status: 201, giftCard: { ...publicCard(card), number: card.code } };
    }],
    ['POST', /^\/api\/v1\/gift-cards\/balance$/, { role: null, unit: 'read' }, async ctx => {
        // Card numbers are bearer values: wrong guesses count like wrong PINs and lock the client out.
        const key = await throttle(ctx.req, 'giftcard');
        try {
            return { giftCard: publicCard(await ctx.db.usableGiftCard(ctx.body.code)) };
        } catch (err) {
            if (err.status === 404) await recordFailure(key);
            throw err;
        }
    }],

    // ---------------------------------------------------------------- deposits, voids, exchanges, receipts
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/payments$/, null, async (ctx, id) => ({ status: 201, ...await ctx.db.addOrderPayment(id, ctx.body.payments, ctx.body.registerId, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/void$/, null, async (ctx, id) => {
        const by = await approver(ctx, 'Manager');
        const result = await ctx.db.voidOrder(id, ctx.body.reason, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return result;
    }],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/exchange$/, null, async (ctx, id) => {
        const by = await approver(ctx, 'Manager');
        const result = await ctx.db.exchangeOrder(id, ctx.body, ctx.auth.sub, by.id);
        inventoryChanged(ctx);
        return { status: 201, ...result };
    }],
    ['GET', /^\/api\/v1\/orders\/([\w-]+)\/receipt-text$/, null, async (ctx, id) => ({ text: await ctx.db.receiptText(id) })],

    // ---------------------------------------------------------------- suppliers and purchasing
    ['GET', /^\/api\/v1\/suppliers$/, 'Manager', ctx => ({ suppliers: ctx.db.listSuppliers() })],
    ['POST', /^\/api\/v1\/suppliers$/, 'Manager', ctx => ({ status: 201, supplier: ctx.db.saveSupplier(null, ctx.body, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/suppliers\/([\w-]+)$/, 'Manager', (ctx, id) => ({ supplier: ctx.db.saveSupplier(id, ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders$/, 'Manager', async ctx => ({ purchaseOrders: await ctx.db.listPurchaseOrders(ctx.url.searchParams.get('status')) })],
    ['POST', /^\/api\/v1\/purchase-orders$/, 'Manager', ctx => ({ status: 201, purchaseOrder: ctx.db.createPurchaseOrder(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', async (ctx, id) => {
        const po = await ctx.db.getPurchaseOrder(id);
        if (!po) throw new HttpError(404, 'Purchase order not found');
        return { purchaseOrder: po };
    }],
    ['PUT', /^\/api\/v1\/purchase-orders\/([\w-]+)$/, 'Manager', async (ctx, id) => ({ purchaseOrder: await ctx.db.updatePurchaseOrder(id, ctx.body, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/purchase-orders\/([\w-]+)\/receive$/, 'Manager', async (ctx, id) => {
        const po = await ctx.db.receivePurchaseOrder(id, ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { purchaseOrder: po };
    }],
    ['GET', /^\/api\/v1\/reorder-suggestions$/, 'Manager', async ctx => ({ suggestions: await ctx.db.reorderSuggestions() })],
    ['GET', /^\/api\/v1\/stock-counts$/, 'Manager', async ctx => ({ counts: await ctx.db.table('stockCounts').where('true', [], { limit: 50 }) })],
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
    ['PUT', /^\/api\/v1\/branches\/([\w-]+)$/, 'Admin', async (ctx, id) => ({ branch: await ctx.db.updateBranch(id, ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/stock-matrix$/, 'Manager', ctx => ctx.db.stockMatrix()],
    ['GET', /^\/api\/v1\/transfers$/, 'Manager', async ctx => ({ transfers: await ctx.db.listTransfers() })],
    ['POST', /^\/api\/v1\/transfers$/, 'Manager', ctx => {
        const transfer = ctx.db.createTransfer(ctx.body, ctx.auth.sub);
        inventoryChanged(ctx);
        return { status: 201, transfer };
    }],
    ['POST', /^\/api\/v1\/transfers\/([\w-]+)\/(receive|cancel)$/, 'Manager', async (ctx, id, action) => {
        const transfer = await ctx.db.finishTransfer(id, action, ctx.auth.sub);
        inventoryChanged(ctx);
        return { transfer };
    }],

    // ---------------------------------------------------------------- alerts and exports
    ['GET', /^\/api\/v1\/alerts$/, 'Manager', async ctx => await ctx.db.listAlerts({ includeAcknowledged: ctx.url.searchParams.get('all') === '1' })],
    ['POST', /^\/api\/v1\/alerts\/([\w-]+)\/ack$/, 'Manager', async (ctx, id) => ({ alert: await ctx.db.acknowledgeAlert(id, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/alerts\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updateAlertSettings(ctx.body, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/exports\/([a-z-]+)\.csv$/, { role: 'Manager', unit: 'own' }, async (ctx, kind) => {
        // Read first and noted after, so a long export never holds up the registers.
        const csv = await ctx.unit('read', db => db.exportCsv(kind, dateRange(ctx.url)));
        await ctx.unit('write', db => { db.addAuditLog('DATA', `Exported ${kind}.csv`, ctx.auth.sub); });
        ctx.res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="omnipos-${kind}.csv"`
        });
        ctx.res.end('﻿' + csv); // BOM so Excel reads UTF-8
        return undefined;
    }]
];
