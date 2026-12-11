const db = require('./db');
const { issueToken, hasRole, isLocked, recordFailure, recordSuccess, clientKey } = require('./security');
const { sendJson, requireAuth } = require('./http-utils');
const { HttpError } = require('./errors');

const APPROVAL_TTL_MS = 2 * 60 * 1000;
const MAX_BATCH = 200;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function dateRange(url) {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if ((from && !DATE.test(from)) || (to && !DATE.test(to))) throw new HttpError(400, 'Dates must be YYYY-MM-DD');
    return { from: from || undefined, to: to || undefined };
}

function throttle(req, kind) {
    const key = `${kind}:${clientKey(req)}`;
    if (isLocked(key)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
    return key;
}

/**
 * Who approved a privileged action: the caller if their role is high enough, otherwise
 * a short-lived approval token from a supervisor's PIN (header X-Approval-Token).
 */
function approver(ctx, role) {
    if (hasRole(ctx.auth.role, role)) return ctx.auth.user;
    const token = ctx.req.headers['x-approval-token'];
    if (!token) throw new HttpError(403, `${role} approval required`, { code: 'APPROVAL_REQUIRED', role });
    const approval = requireAuth(ctx.req, ctx.res, role, { token });
    if (!approval) return null; // response already written
    return approval.user;
}

function broadcastCatalog(ctx) {
    ctx.broadcast('CATALOG_UPDATED', { products: db.getProducts() });
}

// Each route: [method, path pattern, required role (null = any signed-in user, 'public' = no sign-in), handler]
const routes = [
    // ---------------------------------------------------------------- auth
    ['POST', /^\/api\/v1\/auth\/login$/, 'public', ctx => {
        const key = throttle(ctx.req, 'login');
        const { pin, email, password } = ctx.body;
        const user = pin ? db.verifyPin(pin) : (email ? db.verifyPassword(email, password) : null);
        if (!user) {
            recordFailure(key);
            db.addAuditLog('SECURITY', 'Failed sign-in attempt', 'UNKNOWN', 'WARN');
            throw new HttpError(401, 'Invalid credentials');
        }
        recordSuccess(key);
        db.addAuditLog('SECURITY', `Signed in: ${user.name} (${user.role})`, user.id);
        const { pinHash, passwordHash, tokenVersion, ...safe } = user;
        return { user: safe, token: issueToken(user), mustChangePin: Boolean(user.mustChangePin) };
    }],

    ['POST', /^\/api\/v1\/auth\/verify-pin$/, 'public', ctx => {
        const key = throttle(ctx.req, 'pin');
        const requiredRole = ctx.body.requiredRole === 'Administrator' ? 'Admin' : (ctx.body.requiredRole || 'Manager');
        const label = String(ctx.body.actionLabel || 'Privileged action').slice(0, 120);
        const user = ctx.body.pin ? db.verifyPin(ctx.body.pin) : null;
        if (!user || user.mustChangePin || !hasRole(user.role, requiredRole)) {
            recordFailure(key);
            db.addAuditLog('SECURITY', `Refused supervisor PIN for ${label}`, 'UNKNOWN', 'WARN');
            throw new HttpError(403, `${requiredRole} PIN required`);
        }
        recordSuccess(key);
        db.addAuditLog('SECURITY', `Supervisor approval by ${user.name} (${user.role}) for ${label}`, user.id);
        const { pinHash, passwordHash, tokenVersion, ...safe } = user;
        return { authorizedBy: safe, approvalToken: issueToken(user, APPROVAL_TTL_MS), expiresInSeconds: APPROVAL_TTL_MS / 1000 };
    }],

    ['GET', /^\/api\/v1\/auth\/me$/, { role: null, allowPinChange: true }, ctx => {
        const { pinHash, passwordHash, tokenVersion, ...safe } = ctx.auth.user;
        return { user: safe };
    }],

    ['POST', /^\/api\/v1\/auth\/change-pin$/, { role: null, allowPinChange: true }, ctx => {
        const user = db.changeOwnPin(ctx.auth.sub, ctx.body.currentPin, ctx.body.newPin);
        const { pinHash, passwordHash, tokenVersion, ...safe } = user;
        return { user: safe, token: issueToken(user) };
    }],

    ['POST', /^\/api\/v1\/auth\/logout$/, { role: null, allowPinChange: true }, ctx => {
        db.revokeSessions(ctx.auth.sub, ctx.auth.sub);
        return { message: 'Signed out on all registers' };
    }],

    // ---------------------------------------------------------------- staff
    ['GET', /^\/api\/v1\/(?:auth\/users|staff)$/, 'Manager', () => ({ users: db.getUsers() })],
    ['POST', /^\/api\/v1\/staff$/, 'Admin', ctx => ({ status: 201, user: db.createUser(ctx.body, ctx.auth.sub) })],
    ['PUT', /^\/api\/v1\/staff\/([\w-]+)$/, 'Admin', (ctx, id) => ({ user: db.updateUser(id, ctx.body, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/staff\/([\w-]+)\/reset-pin$/, 'Admin', (ctx, id) => ({ user: db.resetPin(id, ctx.body.pin, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/staff\/([\w-]+)\/revoke-sessions$/, 'Admin', (ctx, id) => { db.revokeSessions(id, ctx.auth.sub); return {}; }],

    // ---------------------------------------------------------------- store
    ['GET', /^\/api\/v1\/store$/, null, () => ({ store: db.getStore() })],
    ['PUT', /^\/api\/v1\/store$/, 'Admin', ctx => ({ store: db.updateStore(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- catalog
    ['GET', /^\/api\/v1\/products$/, null, ctx => ({
        products: db.getProducts({ includeInactive: ctx.url.searchParams.get('all') === '1' && hasRole(ctx.auth.role, 'Manager') })
    })],
    ['GET', /^\/api\/v1\/products\/sku\/([^/]+)$/, null, (ctx, raw) => {
        let sku;
        try { sku = decodeURIComponent(raw); } catch { throw new HttpError(400, 'Malformed SKU'); }
        const product = db.getProductBySku(sku);
        if (!product) throw new HttpError(404, 'Product not found');
        return { product };
    }],
    ['POST', /^\/api\/v1\/products$/, 'Manager', ctx => {
        const product = db.createProduct(ctx.body, ctx.auth.sub);
        broadcastCatalog(ctx);
        return { status: 201, product };
    }],
    ['PUT', /^\/api\/v1\/products\/bulk$/, 'Manager', ctx => {
        if (!Array.isArray(ctx.body.products)) throw new HttpError(400, 'Array of products expected');
        let count = 0;
        ctx.body.products.slice(0, 5000).forEach(item => {
            const product = item && (item.sku ? db.getProductBySku(item.sku) : db.getProductById(item.id));
            if (!product) return;
            if (item.price !== undefined && item.price !== product.price) db.updateProduct(product.sku, { price: item.price }, ctx.auth.sub);
            if (Number.isInteger(item.stock) && item.stock !== product.stock) {
                db.adjustStock(product.sku, item.stock - product.stock, 'count', 'Bulk edit', ctx.auth.sub);
            }
            count++;
        });
        broadcastCatalog(ctx);
        return { count, products: db.getProducts() };
    }],
    ['PUT', /^\/api\/v1\/products\/([\w-]+)$/, 'Manager', (ctx, sku) => {
        const product = db.updateProduct(sku, ctx.body, ctx.auth.sub);
        broadcastCatalog(ctx);
        return { product };
    }],
    ['POST', /^\/api\/v1\/products\/([\w-]+)\/adjust$/, 'Manager', (ctx, sku) => {
        const result = db.adjustStock(sku, ctx.body.delta, ctx.body.reason, ctx.body.note, ctx.auth.sub);
        broadcastCatalog(ctx);
        return result;
    }],
    ['GET', /^\/api\/v1\/stock-movements$/, 'Manager', ctx => ({ movements: db.getStockMovements(ctx.url.searchParams.get('sku')) })],

    // ---------------------------------------------------------------- promotions
    ['POST', /^\/api\/v1\/promotions\/validate$/, null, ctx => {
        if (!ctx.body.code) throw new HttpError(400, 'Enter a promo code');
        const quote = db.quote(ctx.body.items, ctx.body.code);
        const promo = db.getPromotions().find(p => p.code === quote.discountCode);
        return {
            promotion: { code: promo.code, type: promo.type, value: promo.value, description: promo.description },
            discount: quote.discount,
            quote: db.publicQuote(quote)
        };
    }],
    ['GET', /^\/api\/v1\/promotions$/, 'Manager', () => ({ promotions: db.getPromotions() })],
    ['POST', /^\/api\/v1\/promotions$/, 'Admin', ctx => ({ promotion: db.upsertPromotion(ctx.body, ctx.auth.sub) })],

    // ---------------------------------------------------------------- sales
    ['POST', /^\/api\/v1\/orders\/quote$/, null, ctx => ({ quote: db.publicQuote(db.quote(ctx.body.items, ctx.body.discountCode)) })],
    ['GET', /^\/api\/v1\/orders$/, 'Manager', ctx => ({ orders: db.getOrders({ ...dateRange(ctx.url), limit: ctx.url.searchParams.get('limit') }) })],
    ['POST', /^\/api\/v1\/orders$/, null, ctx => {
        const result = db.createOrder(ctx.body, ctx.auth.sub, { offline: false });
        if (!result.alreadyProcessed) ctx.broadcast('INVENTORY_UPDATED', { products: db.getProducts() });
        return { status: result.alreadyProcessed ? 200 : 201, order: result.order, idempotentReplay: result.alreadyProcessed };
    }],
    ['GET', /^\/api\/v1\/orders\/([\w-]+)$/, null, (ctx, id) => {
        const order = db.findOrder(id);
        if (!order) throw new HttpError(404, 'Sale not found');
        // Any signed-in user can look a sale up by its receipt number (returns at the counter);
        // refunding it still needs a manager.
        return { order, refunds: db.getRefunds().filter(r => r.orderId === order.id) };
    }],
    ['POST', /^\/api\/v1\/orders\/([\w-]+)\/refund$/, null, (ctx, id) => {
        const by = approver(ctx, 'Manager');
        if (!by) return undefined;
        const result = db.refundOrder(id, ctx.body, ctx.auth.sub, by.id);
        ctx.broadcast('INVENTORY_UPDATED', { products: db.getProducts() });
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
                const r = db.createOrder(tx, ctx.auth.sub, { offline: true });
                if (r.alreadyProcessed) skippedCount++; else processedCount++;
                results.push({ txId: r.order.txId, receiptNo: r.order.receiptNo, flagged: r.order.flagged });
            } catch (err) {
                if (!(err instanceof HttpError)) throw err;
                rejected.push({ index, txId: tx && tx.txId, error: err.message });
            }
        });
        db.addAuditLog('DATA', `Offline sync: ${processedCount} new, ${skippedCount} duplicates, ${rejected.length} rejected`, ctx.auth.sub);
        if (processedCount) ctx.broadcast('INVENTORY_UPDATED', { products: db.getProducts() });
        return { processedCount, skippedCount, rejected, results, products: db.getProducts() };
    }],
    ['GET', /^\/api\/v1\/sync\/status$/, null, () => ({ status: 'ONLINE', orderCount: db.getOrders({ limit: 1e9 }).length, productCount: db.getProducts().length })],

    // ---------------------------------------------------------------- shifts
    ['GET', /^\/api\/v1\/shifts\/current$/, null, ctx => {
        const shift = db.getOpenShift(ctx.url.searchParams.get('registerId') || 'REG-01');
        return { shift: shift ? { ...shift, report: db.shiftReport(shift.id) } : null };
    }],
    ['GET', /^\/api\/v1\/shifts$/, 'Manager', () => ({ shifts: db.listShifts() })],
    ['POST', /^\/api\/v1\/shifts\/open$/, null, ctx => ({ status: 201, shift: db.openShift(ctx.body.registerId || 'REG-01', ctx.body.openingFloat, ctx.auth.sub) })],
    ['POST', /^\/api\/v1\/shifts\/([\w-]+)\/cash$/, null, (ctx, id) => {
        // Paying cash out of the drawer needs a manager.
        if (ctx.body.type === 'out') {
            const by = approver(ctx, 'Manager');
            if (!by) return undefined;
        }
        return { status: 201, movement: db.addCashMovement(id, ctx.body.type, ctx.body.amount, ctx.body.reason, ctx.auth.sub) };
    }],
    ['GET', /^\/api\/v1\/shifts\/([\w-]+)\/report$/, null, (ctx, id) => ({ report: db.shiftReport(id) })],
    ['POST', /^\/api\/v1\/shifts\/([\w-]+)\/close$/, null, (ctx, id) => ({ report: db.closeShift(id, ctx.body.countedCash, ctx.body.note, ctx.auth.sub) })],

    // ---------------------------------------------------------------- reports and audit
    ['GET', /^\/api\/v1\/reports\/summary$/, 'Manager', ctx => ({ summary: db.salesSummary(dateRange(ctx.url)) })],
    ['GET', /^\/api\/v1\/audit$/, 'Manager', ctx => ({ logs: db.getAuditLogs(Math.min(Number(ctx.url.searchParams.get('limit')) || 500, 5000)) })],
    ['GET', /^\/api\/v1\/audit\/verify$/, 'Manager', () => ({ integrity: db.verifyAuditChain() })],
    ['POST', /^\/api\/v1\/audit$/, null, ctx => {
        if (!ctx.body.action) throw new HttpError(400, 'Action description required');
        const level = ['INFO', 'WARN', 'ERROR'].includes(ctx.body.severity) ? ctx.body.severity : 'INFO';
        return { status: 201, entry: db.addAuditLog(ctx.body.category || 'GENERAL', ctx.body.action, ctx.auth.sub, level) };
    }]
];

/** Returns true if a route handled the request. */
function dispatch(ctx) {
    for (const [method, pattern, access, handler] of routes) {
        if (ctx.req.method !== method) continue;
        const match = ctx.path.match(pattern);
        if (!match) continue;

        if (access !== 'public') {
            const opts = typeof access === 'object' && access !== null ? access : { role: access };
            const auth = requireAuth(ctx.req, ctx.res, opts.role, { allowPinChange: opts.allowPinChange });
            if (!auth) return true;
            ctx.auth = auth;
        }

        const result = handler(ctx, ...match.slice(1));
        if (result === undefined || ctx.res.headersSent) return true;
        const { status = 200, ...payload } = result;
        sendJson(ctx.res, status, { success: true, ...payload });
        return true;
    }
    return false;
}

module.exports = { dispatch };
