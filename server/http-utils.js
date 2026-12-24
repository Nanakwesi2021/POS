const { verifyToken, hasRole } = require('./security');
const { HttpError } = require('./errors');
const stores = require('./stores');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function bearerToken(req) {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

const signInAgain = () => new HttpError(401, 'Sign in again', { code: 'AUTH_REQUIRED' });

/** What a signed token says, if it is of the right kind and names a store. Null otherwise. */
function storeClaims(token, scope) {
    const claims = verifyToken(token);
    return claims && claims.scope === scope && claims.sid ? claims : null;
}

/** The staff member a token belongs to, if their record in this store still matches it. */
function staffFor(claims, db) {
    const user = db && db.getRawUser(claims.sub);
    return user && user.status === 'Active' && (user.tokenVersion || 0) === (claims.ver || 0) ? user : null;
}

/**
 * Checks a signed-in request against the live records of its store: a deactivated user, a revoked
 * session, a role change or a lapsed subscription all take effect at once.
 * A session opened with the PIN off lasts only while it stays off.
 * Returns { sub, role, user, store, db, pinOff } or throws 401, 402 or 403.
 */
function authorise(claims, db, store, requiredRole = null, { allowPinChange = false } = {}) {
    const user = staffFor(claims, db);
    const pinOff = Boolean(claims.pinOff);
    if (!user || (pinOff && (store.pinOff || {}).userId !== user.id)) throw signInAgain();
    stores.assertCanTrade(store);
    if (user.mustChangePin && !allowPinChange && !pinOff) throw new HttpError(403, 'Change your PIN before continuing', { code: 'PIN_CHANGE_REQUIRED' });
    if (!hasRole(user.role, requiredRole)) throw new HttpError(403, `${requiredRole} role required`, { code: 'FORBIDDEN' });
    return { sub: user.id, role: user.role, user, store, db, pinOff };
}

/**
 * Uses up a manager's approval token: right store, given to this cashier, not used before, and the
 * approver still has the role. It is spent together with the action it allows, so an action that
 * fails can be tried again without a second PIN. Returns the approver or null.
 */
async function spendApproval(token, auth, role) {
    const claims = storeClaims(token, 'approval');
    if (!claims || claims.sid !== auth.store.id || claims.for !== auth.sub) return null;
    const user = staffFor(claims, auth.db);
    if (!user || user.mustChangePin || !hasRole(user.role, role)) return null;
    return await auth.db.spendApproval(claims.jti, claims.exp) ? user : null;
}

/** Checks a platform operator token. Returns the operator or throws 401. */
async function requireOperator(req) {
    const claims = verifyToken(bearerToken(req));
    const op = claims && claims.scope === 'platform' ? await stores.getOperator(claims.sub) : null;
    if (!op || (op.tokenVersion || 0) !== (claims.ver || 0)) throw signInAgain();
    return op;
}

/** Turns a thrown error into a JSON response. */
function sendError(req, res, err, path = '') {
    if (!(err instanceof HttpError)) console.error(`[${new Date().toISOString()}] ${req.method} ${path} failed:`, err);
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return sendJson(res, err.status, { success: false, error: err.message, ...(err.details || {}) });
    return sendJson(res, 500, { success: false, error: 'Internal server error' });
}

module.exports = { sendJson, sendError, bearerToken, storeClaims, staffFor, signInAgain, authorise, spendApproval, requireOperator };
