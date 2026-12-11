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
 * Checks the bearer token against the live staff record: a deactivated user, a revoked
 * session (tokenVersion bumped) or a role change all invalidate old tokens at once.
 * Returns { sub, role, user } or writes 401/403 and returns null.
 */
function requireAuth(req, res, requiredRole = null, { parsedUrl = null, allowPinChange = false, token = null } = {}) {
    const db = require('./db');
    const claims = verifyToken(token || bearerToken(req, parsedUrl));
    const user = claims && db.getRawUser(claims.sub);
    if (!claims || !user || user.status !== 'Active' || (user.tokenVersion || 0) !== (claims.ver || 0)) {
        sendJson(res, 401, { success: false, error: 'Sign in again', code: 'AUTH_REQUIRED' });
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
    return { sub: user.id, role: user.role, user };
}

module.exports = { sendJson, requireAuth, bearerToken };
