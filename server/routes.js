const crypto = require('crypto');
const { issueToken, hasRole, recordFailure, isLocked, clientKey, withinRate, useApproval } = require('./security');
const stores = require('./stores');
const { publicUser } = require('./db');
const { sendJson, sendError, requireAuth, requireOperator } = require('./http-utils');
const { HttpError } = require('./errors');
const { cleanText } = require('./util');

const { APPROVAL_TTL_MS, MAX_BATCH, dateRange, throttle, approver } = require('./route-helpers');
const { sendWebhook } = require('./webhook');

const STREAM_TICKET_MS = 60 * 1000;
const MAX_STORE_FAILURES = 50;
const knownClients = new Set(); // "store id|address" that staff have signed in from

/** What a register may see of the catalog: cashiers don't get cost prices or suppliers. */
function catalogFor(products, role) {
    return hasRole(role, 'Manager') ? products : products.map(({ cost, supplierId, ...p }) => p);
}

/** Transaction ids a register may use. The others belong to receipts, exchanges and web orders. */
function checkTxId(tx) {
    const id = tx && (tx.txId ?? tx.txNumber);
    if (id && /^(R|RF|ORD|EXC|WEB)-/i.test(String(id).trim())) throw new HttpError(400, 'That transaction id is reserved');
}

function broadcastCatalog(ctx) {
    ctx.broadcast('CATALOG_UPDATED', { products: ctx.db.getProducts() });
}

// Each route: [method, path pattern, required role (null = any signed-in user, 'public' = no sign-in), handler]
const routes = [
    // ---------------------------------------------------------------- auth
    ['POST', /^\/api\/v1\/auth\/login$/, 'public', ctx => {
        const key = throttle(ctx.req, 'login');
        const { pin, email, password, storeCode } = ctx.body;
        const client = clientKey(ctx.req);
        let store;
        try {
            store = stores.resolveForSignIn(storeCode);
        } catch (err) {
            if (err.status === 404) recordFailure(key); // guessing store codes counts as a failed attempt
            throw err;
        }
        // Guesses spread over many addresses still add up against one store. Addresses its staff
        // have signed in from before keep working, so an attacker can't shut the shop.
        const storeKey = `login-store:${store.id}`;
        const known = `${store.id}|${client}`;
        if (isLocked(storeKey) && !knownClients.has(known)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
        const db = stores.storeDb(store);
        const user = pin ? db.verifyPin(pin) : (email ? db.verifyPassword(email, password) : null);
        if (!user) {
            recordFailure(key);
            if (!knownClients.has(known) && recordFailure(storeKey, MAX_STORE_FAILURES)) {
                db.raiseAlert('security', 'Many wrong PINs from unfamiliar places. New devices can\'t sign in for a few minutes.', 'SYSTEM', null);
            }
            db.addAuditLog('SECURITY', 'Failed sign-in attempt', 'UNKNOWN', 'WARN');
            throw new HttpError(401, 'Invalid credentials');
        }
        stores.assertCanTrade(store);
        if (knownClients.size > 20000) knownClients.clear();
        knownClients.add(known);
        db.addAuditLog('SECURITY', `Signed in: ${user.name} (${user.role})`, user.id);
        return { user: publicUser(user), token: issueToken(user, undefined, { storeId: store.id }), mustChangePin: Boolean(user.mustChangePin), store: stores.publicStore(store) };
    }],

    ['POST', /^\/api\/v1\/auth\/verify-pin$/, null, ctx => {
        const key = throttle(ctx.req, `pin:${ctx.auth.store.id}:${ctx.auth.sub}`);
        const requiredRole = ctx.body.requiredRole === 'Administrator' ? 'Admin' : (ctx.body.requiredRole || 'Manager');
        const label = String(ctx.body.actionLabel || 'Privileged action').slice(0, 120);
        const { store, db } = ctx.auth;
        const user = ctx.body.pin ? db.verifyPin(ctx.body.pin) : null;
        if (!user || user.mustChangePin || !hasRole(user.role, requiredRole)) {
            recordFailure(key);
            db.addAuditLog('SECURITY', `Refused supervisor PIN for ${label}`, 'UNKNOWN', 'WARN');
            throw new HttpError(403, `${requiredRole} PIN required`);
        }
        db.addAuditLog('SECURITY', `Supervisor approval by ${user.name} (${user.role}) for ${label}`, user.id);
        return { authorizedBy: publicUser(user), approvalToken: issueToken(user, APPROVAL_TTL_MS, { storeId: store.id, scope: 'approval', extra: { for: ctx.auth.sub, jti: crypto.randomUUID() } }), expiresInSeconds: APPROVAL_TTL_MS / 1000 };
    }],

    ['GET', /^\/api\/v1\/auth\/me$/, { role: null, allowPinChange: true }, ctx => {
        return { user: publicUser(ctx.auth.user), store: stores.publicStore(ctx.auth.store) };
    }],

    ['POST', /^\/api\/v1\/auth\/change-pin$/, { role: null, allowPinChange: true }, ctx => {
        // PINs are unique, so "not available" and "changed" both say something about other people's
        // PINs. Every try counts, except ones refused before anyone else's PIN is looked at.
        const key = `change-pin:${ctx.auth.store.id}:${ctx.auth.sub}`;
        if (isLocked(key)) throw new HttpError(429, 'Too many PIN changes. Try again in a few minutes.');
        const count = () => {
            if (recordFailure(key)) { ctx.db.raiseAlert('security', `${ctx.auth.user.name} tried to change their PIN many times`, ctx.auth.sub, null); ctx.db.save(); }
        };
        let user;
        try {
            user = ctx.db.changeOwnPin(ctx.auth.sub, ctx.body.currentPin, ctx.body.newPin);
        } catch (err) {
            if (err.status !== 400) count();
            throw err;
        }
        count();
        return { user: publicUser(user), token: issueToken(user, undefined, { storeId: ctx.auth.store.id }) };
    }],

    ['POST', /^\/api\/v1\/auth\/logout$/, { role: null, allowPinChange: true }, ctx => {
        ctx.db.revokeSessions(ctx.auth.sub, ctx.auth.sub);
        return { message: 'Signed out on all registers' };
    }],

    // ---------------------------------------------------------------- staff
    ['GET', /^\/api\/v1\/(?:auth\/users|staff)$/, 'Manager', ctx => ({ users: ctx.db.getUsers() })],
    ['POST', /^\/api\/v1\/staff$/, 'Admin', ctx => ({ status: 201, user: ctx.db.createUser(ctx.body, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/staff\/([\w-]+)$/, 'Admin', (ctx, id) => ({ user: ctx.db.updateUser(id, ctx.body, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/staff\/([\w-]+)\/reset-pin$/, 'Admin', (ctx, id) => ({ user: ctx.db.resetPin(id, ctx.body.pin, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/staff\/([\w-]+)\/revoke-sessions$/, 'Admin', (ctx, id) => { ctx.db.revokeSessions(id, ctx.auth.sub); return {}; }],

    // ---------------------------------------------------------------- store
    ['GET', /^\/api\/v1\/store$/, null, ctx => ({
        store: { ...ctx.db.getStore(), code: ctx.auth.store.code, mpesaEnabled: ctx.db.mpesaRequired() },
        branches: ctx.db.listBranches().filter(b => b.active !== false).map(b => ({ id: b.id, name: b.name }))
    })],
    ['PUT', /^\/api\/v1\/store$/, 'Admin', ctx => ({ store: ctx.db.updateStore(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- catalog
    ['GET', /^\/api\/v1\/products$/, null, ctx => ({
        products: catalogFor(ctx.db.getProducts({ includeInactive: ctx.url.searchParams.get('all') === '1' && hasRole(ctx.auth.role, 'Manager') }), ctx.auth.role)
    })],
    ['GET', /^\/api\/v1\/products\/sku\/([^/]+)$/, null, (ctx, raw) => {
        let sku;
        try { sku = decodeURIComponent(raw); } catch { throw new HttpError(400, 'Malformed SKU'); }
        const product = ctx.db.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        return { product: catalogFor([product], ctx.auth.role)[0] };
    }],
    ['POST', /^\/api\/v1\/products$/, 'Manager', ctx => {
        const product = ctx.db.createProduct(ctx.body, ctx.auth.sub);
        broadcastCatalog(ctx);
        return { status: 201, product };
    }],
    ['PUT', /^\/api\/v1\/products\/bulk$/, 'Manager', ctx => {
        if (!Array.isArray(ctx.body.products)) throw new HttpError(400, 'Array of products expected');
        let count = 0;
        ctx.body.products.slice(0, 5000).forEach(item => {
            const product = item && (item.sku ? ctx.db.getProductBySku(item.sku) : ctx.db.getProductById(item.id));
            if (!product) return;
            if (item.price !== undefined && item.price !== product.price) ctx.db.updateProduct(product.sku, { price: item.price }, ctx.auth.sub);
            const branchId = ctx.db.branchFor(ctx.body.branchId);
            const have = ctx.db.branchStock(product, branchId);
            if (Number.isInteger(item.stock) && item.stock !== have) {
                ctx.db.adjustStock(product.sku, item.stock - have, 'count', 'Bulk edit', ctx.auth.sub, branchId);
            }
            count++;
        });
        broadcastCatalog(ctx);
        return { count, products: ctx.db.getProducts() };
    }],
    ['PUT', /^\/api\/v1\/products\/([\w-]+)$/, 'Manager', (ctx, sku) => {
        const product = ctx.db.updateProduct(sku, ctx.body, ctx.auth.sub);
        broadcastCatalog(ctx);
        return { product };
    }],
    ['POST', /^\/api\/v1\/products\/([\w-]+)\/adjust$/, 'Manager', (ctx, sku) => {
        const result = ctx.db.adjustStock(sku, ctx.body.delta, ctx.body.reason, ctx.body.note, ctx.auth.sub, ctx.body.branchId || null);
        broadcastCatalog(ctx);
        return result;
    }],
    ['GET', /^\/api\/v1\/stock-movements$/, 'Manager', ctx => ({ movements: ctx.db.getStockMovements(ctx.url.searchParams.get('sku')) })],

    // ---------------------------------------------------------------- promotions
    ['POST', /^\/api\/v1\/promotions\/validate$/, null, ctx => {
        if (!ctx.body.code) throw new HttpError(400, 'Enter a promo code');
        const quote = ctx.db.quote(ctx.body.items, ctx.body.code);
        const promo = ctx.db.getPromotions().find(p => p.code === quote.discountCode);
        return {
            promotion: { code: promo.code, type: promo.type, value: promo.value, description: promo.description },
            discount: quote.discount,
            quote: ctx.db.publicQuote(quote)
        };
    }],
    ['GET', /^\/api\/v1\/promotions$/, 'Manager', ctx => ({ promotions: ctx.db.getPromotions() })],
    ['POST', /^\/api\/v1\/promotions$/, 'Admin', ctx => ({ promotion: ctx.db.upsertPromotion(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- sales
    ['POST', /^\/api\/v1\/orders\/quote$/, null, ctx => {
        const customer = ctx.body.customerId ? ctx.db.getCustomer(ctx.body.customerId) : null;
        return { quote: ctx.db.publicQuote(ctx.db.quote(ctx.body.items, ctx.body.discountCode, { customer })) };
    }],
    ['POST', /^\/api\/v1\/products\/([\w-]+)\/variants$/, 'Manager', (ctx, sku) => {
        const result = ctx.db.createVariants(sku, ctx.body, ctx.auth.sub);
        broadcastCatalog(ctx);
        return { status: 201, ...result };
    }],
    ['GET', /^\/api\/v1\/orders$/, 'Manager', ctx => ({ orders: ctx.db.getOrders({ ...dateRange(ctx.url), limit: ctx.url.searchParams.get('limit') }) })],
    ['POST', /^\/api\/v1\/orders$/, null, ctx => {
        checkTxId(ctx.body);
        const result = ctx.db.createOrder(ctx.body, ctx.auth.sub, { offline: false });
        if (!result.alreadyProcessed) ctx.broadcast('INVENTORY_UPDATED', { products: ctx.db.getProducts() });
        return { status: result.alreadyProcessed ? 200 : 201, order: result.order, idempotentReplay: result.alreadyProcessed };
    }],
    ['GET', /^\/api\/v1\/orders\/([\w-]+)$/, null, (ctx, id) => {
        const order = ctx.db.findOrder(id);
        if (!order) throw new HttpError(404, 'Sale not found');
        // Any signed-in user can look a sale up by its receipt number (returns at the counter);
        // refunding it still needs a manager.
        return { order, refunds: ctx.db.getRefunds().filter(r => r.orderId === order.id) };
    }],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/refund$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = ctx.db.refundOrder(id, ctx.body, ctx.auth.sub, by.id);
        ctx.broadcast('INVENTORY_UPDATED', { products: ctx.db.getProducts() });
        return { status: 201, ...result };
    }],

    ['POST', /^\/api\/v1\/sync\/batch$/, null, ctx => {
        const { transactions } = ctx.body;
        if (!Array.isArray(transactions) || transactions.length === 0) return { processedCount: 0, skippedCount: 0, rejected: [], results: [] };
        if (transactions.length > MAX_BATCH) throw new HttpError(413, `At most ${MAX_BATCH} transactions per batch`);
        let processedCount = 0;
        let skippedCount = 0;
        const rejected = [];
        const results = [];
        transactions.forEach((tx, index) => {
            try {
                checkTxId(tx);
                const r = ctx.db.createOrder(tx, ctx.auth.sub, { offline: true });
                if (r.alreadyProcessed) skippedCount++; else processedCount++;
                results.push({ txId: r.order.txId, receiptNo: r.order.receiptNo, flagged: r.order.flagged });
            } catch (err) {
                if (!(err instanceof HttpError)) throw err;
                rejected.push({ index, txId: tx && tx.txId, error: err.message });
            }
        });
        ctx.db.addAuditLog('DATA', `Offline sync: ${processedCount} new, ${skippedCount} duplicates, ${rejected.length} rejected`, ctx.auth.sub);
        if (processedCount) ctx.broadcast('INVENTORY_UPDATED', { products: ctx.db.getProducts() });
        return { processedCount, skippedCount, rejected, results, products: catalogFor(ctx.db.getProducts(), ctx.auth.role) };
    }],
    ['GET', /^\/api\/v1\/sync\/status$/, null, ctx => ({ status: 'ONLINE', orderCount: ctx.db.data.orders.length, productCount: ctx.db.getProducts().length })],

    // ---------------------------------------------------------------- shifts
    ['GET', /^\/api\/v1\/shifts\/current$/, null, ctx => {
        const shift = ctx.db.getOpenShift(ctx.url.searchParams.get('registerId') || 'REG-01');
        return { shift: shift ? { ...shift, report: ctx.db.shiftReport(shift.id) } : null };
    }],
    ['GET', /^\/api\/v1\/shifts$/, 'Manager', ctx => ({ shifts: ctx.db.listShifts() })],
    ['POST', /^\/api\/v1\/shifts\/open$/, null, ctx => ({ status: 201, shift: ctx.db.openShift(ctx.body.registerId || 'REG-01', ctx.body.openingFloat, ctx.auth.sub, ctx.body.branchId || null) })],
    ['POST', /^\/api\/v1\/shifts\/([\w-]+)\/cash$/, null, (ctx, id) => {
        // Paying cash out of the drawer needs a manager.
        if (ctx.body.type === 'out') {
            const by = approver(ctx, 'Manager');
            if (!by) return undefined;
        }
        return { status: 201, movement: ctx.db.addCashMovement(id, ctx.body.type, ctx.body.amount, ctx.body.reason, ctx.auth.sub) };
    }],
    ['GET', /^\/api\/v1\/shifts\/([\w-]+)\/report$/, null, (ctx, id) => ({ report: ctx.db.shiftReport(id) })],
    ['POST', /^\/api\/v1\/shifts\/([\w-]+)\/close$/, null, (ctx, id) => ({ report: ctx.db.closeShift(id, ctx.body.countedCash, ctx.body.note, ctx.auth.sub) })],

    // ---------------------------------------------------------------- reports and audit
    ['GET', /^\/api\/v1\/reports\/summary$/, 'Manager', ctx => ({ summary: ctx.db.salesSummary({ ...dateRange(ctx.url), branchId: ctx.url.searchParams.get('branch') ? ctx.db.branchFor(ctx.url.searchParams.get('branch'), { strict: true }) : null }) })],
    ['GET', /^\/api\/v1\/audit$/, 'Manager', ctx => ({ logs: ctx.db.getAuditLogs(Math.min(Number(ctx.url.searchParams.get('limit')) || 500, 5000)) })],
    ['GET', /^\/api\/v1\/audit\/verify$/, 'Manager', ctx => ({ integrity: ctx.db.verifyAuditChain() })],
    ['POST', /^\/api\/v1\/audit$/, null, ctx => {
        if (!ctx.body.action) throw new HttpError(400, 'Action description required');
        // Notes a register sends are marked as such, so they can't pass for the server's own entries.
        if (!withinRate(`audit:${ctx.auth.store.id}:${ctx.auth.sub}`, 60)) throw new HttpError(429, 'Too many log entries. Try again in a minute.');
        const level = ['INFO', 'WARN', 'ERROR'].includes(ctx.body.severity) ? ctx.body.severity : 'INFO';
        const said = cleanText(ctx.body.category, 20) || 'GENERAL';
        return { status: 201, entry: ctx.db.addAuditLog('REGISTER', `[${said}] ${ctx.body.action}`, ctx.auth.sub, level) };
    }],

    // A one-minute ticket for the live-update stream. EventSource can only put it in the address,
    // where logs may keep it, so it opens the stream and nothing else.
    ['POST', /^\/api\/v1\/events\/ticket$/, null, ctx => ({
        ticket: issueToken(ctx.auth.user, STREAM_TICKET_MS, { storeId: ctx.auth.store.id, scope: 'stream' })
    })]
];

routes.push(...require('./routes-more'));
routes.unshift(...require('./routes-platform'));
routes.push(...require('./routes-commerce'));

// Website stock webhooks: at most one per store every few seconds, sent after the response.
const webhookTimers = new Map();
function queueStockWebhook(store, db) {
    if (webhookTimers.has(store.id)) return;
    webhookTimers.set(store.id, setTimeout(() => {
        webhookTimers.delete(store.id);
        const hook = db.stockWebhook();
        if (!hook) return;
        sendWebhook(hook.url, hook.body, { 'Content-Type': 'application/json', 'X-OmniPOS-Signature': `sha256=${hook.signature}` })
            .catch(() => db.addAuditLog('SYSTEM', `Stock webhook to ${hook.url} failed`, 'SYSTEM', 'WARN'));
    }, Number(process.env.OMNIPOS_WEBHOOK_DELAY_MS ?? 3000)));
}

/** X-Api-Key: opk_<store id>_<secret>. */
function requireApiKey(ctx) {
    const key = String(ctx.req.headers['x-api-key'] || '');
    const match = key.match(/^opk_([a-zA-Z0-9]+)_[\w-]{20,}$/);
    const store = match && stores.getStore(match[1]);
    const db = store && stores.storeDb(store);
    const apiKey = db && db.verifyApiKey(key);
    if (!apiKey) {
        sendJson(ctx.res, 401, { success: false, error: 'Invalid API key', code: 'AUTH_REQUIRED' });
        return false;
    }
    stores.assertCanTrade(store);
    ctx.db = db;
    ctx.apiKey = apiKey;
    ctx.auth = { sub: 'ONLINE', role: 'Online', store, db };
    ctx.broadcast = (type, payload) => { ctx.publish(store.id, type, payload); queueStockWebhook(store, db); };
    return true;
}

/** Returns true if a route handled the request. */
function dispatch(ctx) {
    for (const [method, pattern, access, handler] of routes) {
        if (ctx.req.method !== method) continue;
        const match = ctx.path.match(pattern);
        if (!match) continue;

        if (access === 'apikey') {
            if (!requireApiKey(ctx)) return true;
        } else if (access === 'operator') {
            const op = requireOperator(ctx.req, ctx.res);
            if (!op) return true;
            ctx.operator = op;
        } else if (access !== 'public') {
            const opts = typeof access === 'object' && access !== null ? access : { role: access };
            const auth = requireAuth(ctx.req, ctx.res, opts.role, { allowPinChange: opts.allowPinChange });
            if (!auth) return true;
            ctx.auth = auth;
            ctx.db = auth.db;
            // Live updates go only to registers of the same store.
            ctx.broadcast = (type, payload) => { ctx.publish(auth.store.id, type, payload); queueStockWebhook(auth.store, auth.db); };
        }

        const respond = result => {
            if (result === undefined || ctx.res.headersSent) return;
            const { status = 200, ...payload } = result;
            if (ctx.approval && status < 400) useApproval(ctx.approval.id, ctx.approval.exp);
            sendJson(ctx.res, status, { success: true, ...payload });
        };
        const result = handler(ctx, ...match.slice(1));
        // Handlers that call payment providers or the AI assistant return a promise.
        if (result && typeof result.then === 'function') {
            result.then(respond, err => sendError(ctx.req, ctx.res, err, ctx.path));
        } else {
            respond(result);
        }
        return true;
    }
    return false;
}

module.exports = { dispatch, catalogFor };
