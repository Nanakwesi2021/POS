const { verifyToken, hasRole, approvalUsed } = require('./security');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
    return true;
}

function bearerToken(req) {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

/** The store and staff member a token belongs to, if both are still good. Null otherwise. */
function resolveStaff(token, scope) {
    const stores = require('./stores');
    const claims = verifyToken(token);
    const store = claims && claims.scope === scope && claims.sid ? stores.getStore(claims.sid) : null;
    const db = store && stores.storeDb(store);
    const user = db && db.getRawUser(claims.sub);
    if (!user || user.status !== 'Active' || (user.tokenVersion || 0) !== (claims.ver || 0)) return null;
    return { claims, store, db, user };
}

/**
 * Checks a staff token: it must be signed, unexpired, issued for a store that may trade, and
 * match the live staff record in that store (a deactivated user, a revoked session or a role
 * change all invalidate old tokens at once).
 * Returns { sub, role, user, store, db } or writes 401/402/403 and returns null.
 */
function requireAuth(req, res, requiredRole = null, { allowPinChange = false } = {}) {
    const stores = require('./stores');
    const found = resolveStaff(bearerToken(req), 'store');
    if (!found) {
        sendJson(res, 401, { success: false, error: 'Sign in again', code: 'AUTH_REQUIRED' });
        return null;
    }
    const { store, db, user } = found;
    const billing = stores.billingState(store);
    if (!billing.ok) {
        try { stores.assertCanTrade(store); } catch (err) { sendJson(res, err.status, { success: false, error: err.message, ...err.details }); }
        return null;
    }
    if (user.mustChangePin && !allowPinChange) {
        sendJson(res, 403, { success: false, error: 'Change your PIN before continuing', code: 'PIN_CHANGE_REQUIRED' });
        return null;
    }
    if (!hasRole(user.role, requiredRole)) {
        sendJson(res, 403, { success: false, error: `${requiredRole} role required`, code: 'FORBIDDEN' });
        return null;
    }
    return { sub: user.id, role: user.role, user, store, db };
}

/**
 * Checks a manager's approval token: right store, given to this cashier, not used before, and
 * the approver still has the role. Returns { user, id, exp } or null.
 */
function checkApproval(token, auth, role) {
    const found = resolveStaff(token, 'approval');
    if (!found || found.store.id !== auth.store.id || found.claims.for !== auth.sub) return null;
    if (found.user.mustChangePin || !hasRole(found.user.role, role) || approvalUsed(found.claims.jti)) return null;
    return { user: found.user, id: found.claims.jti, exp: found.claims.exp };
}

/** Checks a platform operator token. Returns the operator or writes 401 and returns null. */
function requireOperator(req, res) {
    const stores = require('./stores');
    const claims = verifyToken(bearerToken(req));
    const op = claims && claims.scope === 'platform' ? stores.getOperator(claims.sub) : null;
    if (!op || (op.tokenVersion || 0) !== (claims.ver || 0)) {
        sendJson(res, 401, { success: false, error: 'Sign in again', code: 'AUTH_REQUIRED' });
        return null;
    }
    return op;
}

/** Turns a thrown error into a JSON response. */
function sendError(req, res, err, path = '') {
    const { HttpError } = require('./errors');
    if (err instanceof HttpError) {
        if (res.headersSent) return res.end();
        return sendJson(res, err.status, { success: false, error: err.message, ...(err.details || {}) });
    }
    console.error(`[${new Date().toISOString()}] ${req.method} ${path} failed:`, err);
    if (!res.headersSent) sendJson(res, 500, { success: false, error: 'Internal server error' });
    else res.end();
}

module.exports = { sendJson, sendError, requireAuth, requireOperator, resolveStaff, checkApproval };
