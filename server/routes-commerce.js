/*
 * Routes for provider-confirmed payments (M-Pesa), reconciliation, the online store link
 * (API keys, catalog, click-and-collect orders, stock webhooks) and the AI assistant.
 */
const crypto = require('crypto');
const stores = require('./stores');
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

/** Asks M-Pesa about a pending prompt and records the answer. */
async function refreshIntent(db, intent) {
    if (intent.status !== 'pending' || !intent.checkoutRequestId) return intent;
    const answer = await mpesa.stkQuery(mpesaConfig(db), intent.checkoutRequestId);
    intent = db.getIntent(intent.id) || intent; // records can be replaced while we wait
    if (answer.done) db.settleIntent(intent, { success: answer.success, description: answer.description, amount: intent.amount, receipt: null }, 'status check');
    return intent;
}

module.exports = [
    // ---------------------------------------------------------------- payment settings (Admin)
    ['GET', /^\/api\/v1\/payments\/settings$/, 'Admin', ctx => ({
        settings: ctx.db.publicPaymentSettings(),
        callbackUrlBase: publicUrl() || null
    })],
    ['PUT', /^\/api\/v1\/payments\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updatePaymentSettings(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- M-Pesa at the till
    ['POST', /^\/api\/v1\/payments\/mpesa$/, null, async ctx => {
        const cfg = mpesaConfig(ctx.db);
        const phone = mpesa.normalisePhone(ctx.body.phone);
        // Each request makes a phone ring, so it can't be used to pester people.
        if (!withinRate(`stk:${ctx.auth.store.id}:${ctx.auth.sub}`, 10) || !withinRate(`stk-phone:${phone}`, 4)) {
            throw new HttpError(429, 'Too many M-Pesa prompts. Wait a minute and try again.');
        }
        let intent = ctx.db.createIntent({ amount: ctx.body.amount, phone, registerId: ctx.body.registerId, reference: ctx.body.reference }, ctx.auth.sub);
        const callbackUrl = `${publicUrl() || 'http://localhost:3000'}/api/v1/payments/mpesa/callback/${ctx.auth.store.id}/${intent.id}/${intent.callbackToken}`;
        try {
            const sent = await mpesa.stkPush(cfg, { amount: intent.amount, phone, reference: ctx.auth.store.code, description: 'Payment', callbackUrl });
            intent = ctx.db.getIntent(intent.id) || intent;
            intent.checkoutRequestId = sent.checkoutRequestId;
            intent.merchantRequestId = sent.merchantRequestId;
            ctx.db.save();
        } catch (err) {
            intent = ctx.db.getIntent(intent.id) || intent;
            if (intent.status === 'pending') { intent.status = 'failed'; intent.description = err.message; }
            ctx.db.save();
            throw err;
        }
        return { status: 201, intent: ctx.db.publicIntent(intent) };
    }],
    ['GET', /^\/api\/v1\/payments\/([\w-]+)$/, null, async (ctx, id) => {
        const intent = ctx.db.getIntent(id);
        if (!intent) throw new HttpError(404, 'Payment not found');
        ctx.db.expireIntents();
        await refreshIntent(ctx.db, intent);
        return { intent: ctx.db.publicIntent(intent) };
    }],
    ['POST', /^\/api\/v1\/payments\/([\w-]+)\/cancel$/, null, (ctx, id) => {
        const intent = ctx.db.getIntent(id);
        if (!intent) throw new HttpError(404, 'Payment not found');
        if (intent.status === 'pending') { intent.status = 'cancelled'; intent.description = 'Cancelled at the register'; ctx.db.save(); }
        return { intent: ctx.db.publicIntent(intent) };
    }],

    // Safaricom calls this. It can't sign requests, so the URL carries a per-payment secret,
    // and the amount must match what was asked for.
    ['POST', /^\/api\/v1\/payments\/mpesa\/callback\/([\w-]+)\/([\w-]+)\/([a-f0-9]{48})$/, 'public', (ctx, storeId, intentId, token) => {
        const ack = { ResultCode: 0, ResultDesc: 'Accepted' };
        const store = stores.getStore(storeId);
        if (!store) return ack;
        const db = stores.storeDb(store);
        const intent = db.getIntent(intentId);
        if (!intent || !crypto.timingSafeEqual(Buffer.from(intent.callbackToken), Buffer.from(token))) return ack;
        const result = mpesa.parseCallback(ctx.body);
        // No request id on record means the prompt's reply never reached us; the secret address still proves which one it is.
        if (!result || (intent.checkoutRequestId && result.checkoutRequestId !== intent.checkoutRequestId)) return ack;
        db.settleIntent(intent, result, 'M-Pesa callback');
        return ack;
    }],

    ['GET', /^\/api\/v1\/reports\/reconciliation$/, 'Manager', ctx => ({ reconciliation: ctx.db.reconciliation(dateRange(ctx.url)) })],

    // ---------------------------------------------------------------- online store link (Admin)
    ['GET', /^\/api\/v1\/api-keys$/, 'Admin', ctx => ({ keys: ctx.db.listApiKeys() })],
    ['POST', /^\/api\/v1\/api-keys$/, 'Admin', ctx => ({ status: 201, key: ctx.db.createApiKey(ctx.body.name, ctx.auth.store.id, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/api-keys\/([\w-]+)\/revoke$/, 'Admin', (ctx, id) => ({ key: ctx.db.revokeApiKey(id, ctx.auth.sub) })],
    ['GET', /^\/api\/v1\/online\/settings$/, 'Admin', ctx => ({ settings: ctx.db.onlineSettings() })],
    ['PUT', /^\/api\/v1\/online\/settings$/, 'Admin', ctx => ({ settings: ctx.db.updateOnlineSettings(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- the website (X-Api-Key)
    ['GET', /^\/api\/v1\/online\/catalog$/, 'apikey', ctx => ctx.db.onlineCatalog()],
    ['POST', /^\/api\/v1\/online\/orders$/, 'apikey', ctx => {
        const { order, alreadyProcessed } = ctx.db.createOnlineOrder(ctx.body, ctx.apiKey.name);
        if (!alreadyProcessed) ctx.broadcast('ONLINE_ORDER', { receiptNo: order.receiptNo, branchId: order.branchId });
        return { status: alreadyProcessed ? 200 : 201, order: onlineView(order), alreadyProcessed };
    }],
    ['GET', /^\/api\/v1\/online\/orders\/([\w.:-]+)$/, 'apikey', (ctx, externalId) => {
        const order = ctx.db.findOrder(`WEB-${externalId}`);
        if (!order) throw new HttpError(404, 'Order not found');
        return { order: onlineView(order) };
    }],

    // ---------------------------------------------------------------- AI assistant (Manager)
    ['POST', /^\/api\/v1\/assistant$/, 'Manager', async ctx => {
        const branchId = ctx.body.branchId ? ctx.db.branchFor(ctx.body.branchId, { strict: true }) : null;
        // Each question costs the host money.
        if (!withinRate(`assistant:${ctx.auth.store.id}`, 30, 60 * 60 * 1000)) throw new HttpError(429, 'The assistant has answered 30 questions this hour. Try again later.');
        const result = await assistant.ask(ctx.db, ctx.body.question, { branchId });
        ctx.db.addAuditLog('GENERAL', `Asked the assistant: ${cleanText(ctx.body.question, 120)}`, ctx.auth.sub, 'INFO');
        return result;
    }],

    // ---------------------------------------------------------------- online orders at the store
    ['GET', /^\/api\/v1\/online-orders$/, null, ctx => ({
        orders: ctx.db.listOnlineOrders({ status: cleanText(ctx.url.searchParams.get('status'), 20) || null, branchId: cleanText(ctx.url.searchParams.get('branch'), 20) || null })
    })],
    ['POST', /^\/api\/v1\/online-orders\/([\w-]+)\/(ready|collect|ship|cancel)$/, null, (ctx, id, action) => {
        if (action === 'cancel' && !approver(ctx, 'Manager')) return undefined;
        const result = ctx.db.advanceOnlineOrder(id, action, ctx.body, ctx.auth.sub);
        if (action === 'cancel') ctx.broadcast('INVENTORY_UPDATED', { products: ctx.db.getProducts() });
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
