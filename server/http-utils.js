const { verifyToken, hasRole } = require('./security');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
    return true;
}

function bearerToken(req, parsedUrl) {
    const header = req.headers.authorization || '';
    if (header.startsWith('Bearer ')) return header.slice(7).trim();
    // EventSource cannot set headers, so the SSE stream accepts ?token=.
    if (parsedUrl) return parsedUrl.searchParams.get('token');
    return null;
}

/**
 * Checks a staff token: it must be signed, unexpired, issued for a store that may trade, and
 * match the live staff record in that store (a deactivated user, a revoked session or a role
 * change all invalidate old tokens at once).
 * Returns { sub, role, user, store, db } or writes 401/402/403 and returns null.
 */
function requireAuth(req, res, requiredRole = null, { parsedUrl = null, allowPinChange = false, token = null } = {}) {
    const stores = require('./stores');
    const claims = verifyToken(token || bearerToken(req, parsedUrl));
    const store = claims && claims.scope === 'store' && claims.sid ? stores.getStore(claims.sid) : null;
    const db = store && stores.storeDb(store);
    const user = db && db.getRawUser(claims.sub);
    if (!user || user.status !== 'Active' || (user.tokenVersion || 0) !== (claims.ver || 0)) {
        sendJson(res, 401, { success: false, error: 'Sign in again', code: 'AUTH_REQUIRED' });
        return null;
    }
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

module.exports = { sendJson, sendError, requireAuth, requireOperator, bearerToken };
