/*
 * Routes for provider-confirmed payments (M-Pesa), reconciliation, the online store link
 * (API keys, catalog, click-and-collect orders, stock webhooks) and the AI assistant.
 */
const crypto = require('crypto');
const { withStore } = require('./storage');
const mpesa = require('./providers/mpesa');
const { HttpError } = require('./errors');
const { dateRange, approver } = require('./route-helpers');
const { cleanText } = require('./util');
const { withinRate } = require('./security');
const assistant = require('./assistant');

const publicUrl = () => (process.env.OMNIPOS_PUBLIC_URL || '').replace(/\/$/, '');

function mpesaConfig(db) {
    const cfg = db.paymentConfig('mpesa');
    if (!cfg || !cfg.enabled) throw new HttpError(409, 'M-Pesa is not set up for this store. An admin can turn it on in Settings.', { code: 'PROVIDER_OFF' });
    return cfg;
}

module.exports = [
    // ---------------------------------------------------------------- payment settings (Admin)
    ['GET', /^\/api\/v1\/payments\/settings$/, 'Admin', ctx => ({
        settings: ctx.db.publicPaymentSettings(),
        callbackUrlBase: publicUrl() || null
    })],
    ['PUT', /^\/api\/v1\/payments\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updatePaymentSettings(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- M-Pesa at the till
    // Safaricom can take many seconds to answer, so nothing is held open while we wait for it.
    ['POST', /^\/api\/v1\/payments\/mpesa$/, { role: null, unit: 'own' }, async ctx => {
        const phone = mpesa.normalisePhone(ctx.body.phone);
        const { cfg, intent } = await ctx.unit('write', db => {
            const config = mpesaConfig(db);
            // Each request makes a phone ring, so it can't be used to pester people.
            if (!withinRate(`stk:${ctx.auth.store.id}:${ctx.auth.sub}`, 10) || !withinRate(`stk-phone:${phone}`, 4)) {
                throw new HttpError(429, 'Too many M-Pesa prompts. Wait a minute and try again.');
            }
            return { cfg: config, intent: db.createIntent({ amount: ctx.body.amount, phone, registerId: ctx.body.registerId, reference: ctx.body.reference }, ctx.auth.sub) };
        });
        const callbackUrl = `${publicUrl() || 'http://localhost:3000'}/api/v1/payments/mpesa/callback/${ctx.auth.store.id}/${intent.id}/${intent.callbackToken}`;
        let sent;
        try {
            sent = await mpesa.stkPush(cfg, { amount: intent.amount, phone, reference: ctx.auth.store.code, description: 'Payment', callbackUrl });
        } catch (err) {
            await ctx.unit('write', async db => {
                const i = await db.getIntent(intent.id);
                if (i.status === 'pending') { i.status = 'failed'; i.description = err.message; }
            });
            throw err;
        }
        return ctx.unit('write', async db => {
            const i = await db.getIntent(intent.id);
            i.checkoutRequestId = sent.checkoutRequestId;
            i.merchantRequestId = sent.merchantRequestId;
            return { status: 201, intent: db.publicIntent(i) };
        });
    }],
    ['GET', /^\/api\/v1\/payments\/([\w-]+)$/, { role: null, unit: 'own' }, async (ctx, id) => {
        const found = await ctx.unit('write', async db => {
            await db.expireIntents();
            const intent = await db.getIntent(id);
            if (!intent) throw new HttpError(404, 'Payment not found');
            const ask = intent.status === 'pending' && intent.checkoutRequestId;
            return { intent: db.publicIntent(intent), checkoutRequestId: intent.checkoutRequestId, cfg: ask ? mpesaConfig(db) : null };
        });
        const answer = found.cfg && await mpesa.stkQuery(found.cfg, found.checkoutRequestId);
        if (!answer || !answer.done) return { intent: found.intent };
        return ctx.unit('write', async db => {
            const intent = await db.getIntent(id);
            if (intent.status === 'pending') db.settleIntent(intent, { success: answer.success, description: answer.description, amount: intent.amount, receipt: null }, 'status check');
            return { intent: db.publicIntent(intent) };
        });
    }],
    ['POST', /^\/api\/v1\/payments\/([\w-]+)\/cancel$/, null, async (ctx, id) => {
        const intent = await ctx.db.getIntent(id);
        if (!intent) throw new HttpError(404, 'Payment not found');
        if (intent.status === 'pending') { intent.status = 'cancelled'; intent.description = 'Cancelled at the register'; }
        return { intent: ctx.db.publicIntent(intent) };
    }],

    // Safaricom calls this. It can't sign requests, so the URL carries a per-payment secret,
    // and the amount must match what was asked for.
    ['POST', /^\/api\/v1\/payments\/mpesa\/callback\/([\w-]+)\/([\w-]+)\/([a-f0-9]{48})$/, 'public', async (ctx, storeId, intentId, token) => withStore(storeId, 'write', async db => {
        const ack = { ResultCode: 0, ResultDesc: 'Accepted' };
        const intent = db && await db.getIntent(intentId);
        if (!intent || !crypto.timingSafeEqual(Buffer.from(intent.callbackToken), Buffer.from(token))) return ack;
        const result = mpesa.parseCallback(ctx.body);
        // No request id on record means the prompt's reply never reached us; the secret address still proves which one it is.
        if (!result || (intent.checkoutRequestId && result.checkoutRequestId !== intent.checkoutRequestId)) return ack;
        db.settleIntent(intent, result, 'M-Pesa callback');
        return ack;
    })],

    ['GET', /^\/api\/v1\/reports\/reconciliation$/, 'Manager', async ctx => ({ reconciliation: await ctx.db.reconciliation(dateRange(ctx.url)) })],

    // ---------------------------------------------------------------- online store link (Admin)
    ['GET', /^\/api\/v1\/api-keys$/, 'Admin', ctx => ({ keys: ctx.db.listApiKeys() })],
    ['POST', /^\/api\/v1\/api-keys$/, 'Admin', ctx => ({ status: 201, key: ctx.db.createApiKey(ctx.body.name, ctx.auth.store.id, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/api-keys\/([\w-]+)\/revoke$/, 'Admin', (ctx, id) => ({ key: ctx.db.revokeApiKey(id, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/online\/settings$/, 'Admin', ctx => ({ settings: ctx.db.onlineSettings() })],
    ['PUT', /^\/api\/v1\/online\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updateOnlineSettings(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- the website (X-Api-Key)
    ['GET', /^\/api\/v1\/online\/catalog$/, 'apikey', ctx => ctx.db.onlineCatalog()],
    ['POST', /^\/api\/v1\/online\/orders$/, 'apikey', async ctx => {
        const { order, alreadyProcessed } = await ctx.db.createOnlineOrder(ctx.body, ctx.apiKey.name);
        if (!alreadyProcessed) ctx.broadcast('ONLINE_ORDER', { receiptNo: order.receiptNo, branchId: order.branchId });
        return { status: alreadyProcessed ? 200 : 201, order: onlineView(order), alreadyProcessed };
    }],
    ['GET', /^\/api\/v1\/online\/orders\/([\w.:-]+)$/, 'apikey', async (ctx, externalId) => {
        const order = await ctx.db.findOrder(`WEB-${externalId}`);
        if (!order) throw new HttpError(404, 'Order not found');
        return { order: onlineView(order) };
    }],

    // ---------------------------------------------------------------- AI assistant (Manager)
    ['POST', /^\/api\/v1\/assistant$/, { role: 'Manager', unit: 'own' }, async ctx => {
        // Each question costs the host money.
        if (!withinRate(`assistant:${ctx.auth.store.id}`, 30, 60 * 60 * 1000)) throw new HttpError(429, 'The assistant has answered 30 questions this hour. Try again later.');
        const figures = await ctx.unit('read', db => assistant.businessContext(db, ctx.body.branchId ? db.branchFor(ctx.body.branchId, { strict: true }) : null));
        const result = await assistant.ask(figures, ctx.body.question);
        await ctx.unit('write', db => { db.addAuditLog('GENERAL', `Asked the assistant: ${cleanText(ctx.body.question, 120)}`, ctx.auth.sub); });
        return result;
    }],

    // ---------------------------------------------------------------- online orders at the store
    ['GET', /^\/api\/v1\/online-orders$/, null, async ctx => ({
        orders: await ctx.db.listOnlineOrders({ status: cleanText(ctx.url.searchParams.get('status'), 20) || null, branchId: cleanText(ctx.url.searchParams.get('branch'), 20) || null })
    })],
    ['POST', /^\/api\/v1\/online-orders\/([\w-]+)\/(ready|collect|ship|cancel)$/, null, async (ctx, id, action) => {
        if (action === 'cancel') await approver(ctx, 'Manager');
        const result = await ctx.db.advanceOnlineOrder(id, action, ctx.body, ctx.auth.sub);
        if (action === 'cancel') ctx.broadcast('INVENTORY_UPDATED');
        return result;
    }]
];

/** What the website may see of its order. */
function onlineView(o) {
    return {
        receiptNo: o.receiptNo, externalId: o.externalId, status: o.status, branchId: o.branchId, fulfilment: o.fulfilment,
        items: o.items.map(i => ({ sku: i.sku, name: i.name, qty: i.qty, price: i.price })),
        subtotal: o.subtotal, discount: o.discount, tax: o.tax, total: o.total, balanceDue: o.balanceDue,
        readyAt: o.readyAt || null, completedAt: o.completedAt || null, tracking: o.tracking || null
    };
}
