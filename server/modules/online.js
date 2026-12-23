/*
 * Online store link: API keys for a website, a catalog with stock per branch, online orders
 * reserved at a branch for click-and-collect or shipping, and stock webhooks to the website.
 *
 * Keys look like opk_<store id>_<secret>. Only a SHA-256 hash is stored and the full key is
 * shown once. Online prices always come from the catalog, never from the website's request.
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');
const { cleanText, uid } = require('../util');
const { encryptSecret, decryptSecret } = require('../security');
const { webhookProblem } = require('../webhook');

const hashKey = key => crypto.createHash('sha256').update(key).digest('hex');

const methods = {
    // ------------------------------------------------------------ keys and settings
    apiKeys() {
        if (!Array.isArray(this.data.apiKeys)) this.data.apiKeys = [];
        return this.data.apiKeys;
    },

    listApiKeys() {
        return this.apiKeys().map(({ hash, ...k }) => k);
    },

    createApiKey(name, storeId, actor) {
        const label = cleanText(name, 60);
        if (!label) throw new HttpError(400, 'Name the key after the website that will use it');
        if (this.apiKeys().filter(k => k.active).length >= 10) throw new HttpError(409, 'Revoke an old key first (10 at most)');
        const key = `opk_${storeId}_${crypto.randomBytes(24).toString('base64url')}`;
        const record = { id: uid('KEY'), name: label, prefix: `${key.slice(0, 12)}…${key.slice(-4)}`, hash: hashKey(key), active: true, createdAt: new Date().toISOString(), createdBy: actor, lastUsedAt: null };
        this.apiKeys().push(record);
        this.addAuditLog('SECURITY', `API key created: ${label}`, actor, 'WARN', false);
        this.save();
        const { hash, ...safe } = record;
        return { ...safe, key };
    },

    revokeApiKey(id, actor) {
        const k = this.apiKeys().find(x => x.id === id);
        if (!k) throw new HttpError(404, 'Key not found');
        k.active = false;
        k.revokedAt = new Date().toISOString();
        this.addAuditLog('SECURITY', `API key revoked: ${k.name}`, actor, 'WARN', false);
        this.save();
        const { hash, ...safe } = k;
        return safe;
    },

    verifyApiKey(key) {
        const h = hashKey(String(key || ''));
        const k = this.apiKeys().find(x => x.active && crypto.timingSafeEqual(Buffer.from(x.hash), Buffer.from(h)));
        if (!k) return null;
        k.lastUsedAt = new Date().toISOString();
        return k;
    },

    onlineSettings() {
        const raw = this.data.onlineSettings || {};
        return { webhookUrl: raw.webhookUrl || '', webhookSecretSet: Boolean(raw.webhookSecret), defaultBranch: raw.defaultBranch || 'MAIN' };
    },

    updateOnlineSettings(input, actor) {
        const cur = this.data.onlineSettings || {};
        const next = { ...cur };
        if (input.webhookUrl !== undefined) {
            const url = cleanText(input.webhookUrl, 500);
            const problem = url && webhookProblem(url);
            if (problem) throw new HttpError(400, problem);
            next.webhookUrl = url;
            if (url && !cur.webhookSecret) next.webhookSecret = encryptSecret(crypto.randomBytes(24).toString('hex'));
        }
        if (input.defaultBranch !== undefined) next.defaultBranch = this.branchFor(input.defaultBranch, { strict: true });
        let secret;
        if (input.rotateSecret) {
            secret = crypto.randomBytes(24).toString('hex');
            next.webhookSecret = encryptSecret(secret);
        }
        this.data.onlineSettings = next;
        this.addAuditLog('CONFIG', 'Online store settings updated', actor, 'INFO', false);
        this.save();
        // The signing secret is shown only when it is created or rotated.
        if (!secret && next.webhookSecret && !cur.webhookSecret) secret = decryptSecret(next.webhookSecret);
        return { ...this.onlineSettings(), ...(secret ? { webhookSecret: secret } : {}) };
    },

    /** Stock levels for the website, plus a signature header value, or null if no webhook is set. */
    stockWebhook(skus = null) {
        const raw = this.data.onlineSettings || {};
        if (!raw.webhookUrl || !raw.webhookSecret) return null;
        const items = this.getProducts().filter(p => !p.hasVariants && (!skus || skus.includes(p.sku)))
            .map(p => ({ sku: p.sku, stock: p.stock, byBranch: p.stockByBranch }));
        const body = JSON.stringify({ event: 'stock.updated', at: new Date().toISOString(), items });
        const signature = crypto.createHmac('sha256', decryptSecret(raw.webhookSecret)).update(body).digest('hex');
        return { url: raw.webhookUrl, body, signature };
    },

    // ------------------------------------------------------------ catalog and orders
    onlineCatalog() {
        return {
            currency: this.data.store.currency,
            taxRate: this.data.store.taxRate,
            branches: this.listBranches().map(b => ({ id: b.id, name: b.name, address: b.address, phone: b.phone })),
            products: this.getProducts().map(p => ({
                sku: p.sku, name: p.name, category: p.category, price: p.price, image: p.image || null,
                priceTiers: p.priceTiers || [], variantOf: p.variantOf || null, options: p.options || null,
                hasVariants: Boolean(p.hasVariants), bundle: p.bundle || null,
                stock: p.hasVariants ? null : p.stock, byBranch: p.hasVariants ? null : p.stockByBranch
            }))
        };
    },

    /** Creates (once per externalId) an order reserved at a branch. */
    createOnlineOrder(input, keyName) {
        const externalId = cleanText(input.externalId, 60);
        if (!/^[\w.:-]{1,60}$/.test(externalId)) throw new HttpError(400, 'externalId (the website\'s order number) is required');
        const txId = `WEB-${externalId}`;
        const existing = this.findOrder(txId);
        if (existing) return { order: existing, alreadyProcessed: true };
        const fulfilment = input.fulfilment === 'ship' ? 'ship' : 'pickup';
        const c = input.customer || {};
        const name = cleanText(c.name, 120);
        if (!name) throw new HttpError(400, 'Customer name is required');
        if (!c.phone && !c.email) throw new HttpError(400, 'Customer phone or email is required');
        return this.transaction(() => {
            let customer = null;
            if (c.phone) {
                const digits = String(c.phone).replace(/[^\d+]/g, '');
                customer = this.data.customers.find(x => x.phone && x.phone.replace(/[^\d+]/g, '') === digits) || null;
            }
            if (!customer && c.email) customer = this.data.customers.find(x => x.email && x.email.toLowerCase() === String(c.email).toLowerCase()) || null;
            if (!customer) customer = this.createCustomer({ name, phone: c.phone, email: c.email, notes: 'Created by an online order' }, 'ONLINE');
            // Nobody has proved who they are here, only typed a phone number: list prices, not group prices.
            const quote = this.quote(input.items, input.discountCode || null);
            const branchId = input.branchId || (this.data.onlineSettings || {}).defaultBranch || 'MAIN';
            const shipTo = fulfilment === 'ship' ? cleanText(input.shipTo, 300) : null;
            if (fulfilment === 'ship' && !shipTo) throw new HttpError(400, 'A delivery address is required');
            const result = this.createOrder({
                txId, branchId, items: input.items, discountCode: input.discountCode || null, customerId: customer.id,
                subtotal: quote.subtotal, discount: quote.discount, tax: quote.tax, total: quote.total
            }, 'ONLINE', { online: { paid: input.paid === true, paymentReference: input.paymentReference, externalId, fulfilment, shipTo } });
            this.addAuditLog('FINANCIAL', `Online order ${externalId} -> ${result.order.receiptNo} via ${keyName} (${fulfilment} at ${branchId}, ${input.paid === true ? 'paid' : 'pay at pickup'})`, 'ONLINE', 'INFO', false);
            this.save();
            return result;
        });
    },

    listOnlineOrders({ status = null, branchId = null } = {}) {
        const open = ['awaiting_pickup', 'ready', 'to_ship'];
        return this.data.orders.filter(o => o.channel === 'online'
            && (status ? o.status === status : open.includes(o.status))
            && (!branchId || o.branchId === branchId)).slice(0, 300);
    },

    /** awaiting_pickup -> ready (customer told) -> collected; to_ship -> shipped. */
    advanceOnlineOrder(id, action, input, actor) {
        const order = this.findOrder(id);
        if (!order || order.channel !== 'online') throw new HttpError(404, 'Online order not found');
        const now = new Date().toISOString();
        if (action === 'ready') {
            if (order.status !== 'awaiting_pickup') throw new HttpError(409, 'Only new pickup orders can be marked ready');
            order.status = 'ready';
            order.readyAt = now;
        } else if (action === 'collect' || action === 'ship') {
            const allowed = action === 'collect' ? ['awaiting_pickup', 'ready'] : ['to_ship'];
            if (!allowed.includes(order.status)) throw new HttpError(409, `This order can't be ${action === 'collect' ? 'collected' : 'shipped'} now`);
            if (order.balanceDue > 0) throw new HttpError(409, `Take the ${order.balanceDue.toFixed(2)} still owed first`, { code: 'BALANCE_DUE' });
            order.status = 'completed';
            order.completedAt = now;
            order.handedOverBy = actor;
            if (action === 'ship') order.tracking = cleanText(input.tracking, 80) || null;
            this.earnPoints(order, actor);
        } else if (action === 'cancel') {
            if (!['awaiting_pickup', 'ready', 'to_ship'].includes(order.status)) throw new HttpError(409, 'Only open online orders can be cancelled');
            const why = cleanText(input.reason, 200);
            if (!why) throw new HttpError(400, 'A reason is required');
            return this.transaction(() => {
                order.items.forEach(item => this.restock(item, item.qty, order, 'online_cancelled', why, actor));
                const customer = order.customerId ? this.getCustomer(order.customerId) : null;
                this.applyTenders(order.payments.filter(p => p.method !== 'Online'), customer, order.receiptNo, actor, +1);
                order.status = 'cancelled';
                order.cancelledAt = now;
                order.cancelReason = why;
                const paidOnline = order.payments.filter(p => p.method === 'Online').reduce((s, p) => s + p.amount, 0);
                this.addAuditLog('FINANCIAL', `Online order ${order.receiptNo} cancelled: ${why}${paidOnline ? `. Refund ${paidOnline.toFixed(2)} through the website's payment provider.` : ''}`, actor, 'WARN', false);
                this.save();
                return { order, refundOnline: paidOnline };
            });
        } else {
            throw new HttpError(400, 'Unknown action');
        }
        this.addAuditLog('FINANCIAL', `Online order ${order.receiptNo} ${order.status}`, actor, 'INFO', false);
        this.save();
        return { order };
    }
};

module.exports = { install: proto => Object.assign(proto, methods) };
