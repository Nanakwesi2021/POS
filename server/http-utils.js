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
 * Returns the token claims when the request carries a valid token whose role
 * satisfies `requiredRole`; otherwise writes 401/403 and returns null.
 */
function requireAuth(req, res, requiredRole = null, parsedUrl = null) {
    const claims = verifyToken(bearerToken(req, parsedUrl));
    if (!claims) {
        sendJson(res, 401, { success: false, error: 'Authentication required' });
        return null;
    }
    if (!hasRole(claims.role, requiredRole)) {
        sendJson(res, 403, { success: false, error: `${requiredRole} role required` });
        return null;
    }
    return claims;
}

module.exports = { sendJson, requireAuth, bearerToken };
