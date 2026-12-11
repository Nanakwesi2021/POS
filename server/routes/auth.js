const db = require('../db');
const { issueToken, hasRole, isLocked, recordFailure, recordSuccess, clientKey } = require('../security');
const { sendJson, requireAuth } = require('../http-utils');

function handleAuthRoutes(req, res, path, body) {
    if (path === '/api/v1/auth/login' && req.method === 'POST') {
        const key = `login:${clientKey(req)}`;
        if (isLocked(key)) {
            return sendJson(res, 429, { success: false, error: 'Too many failed attempts. Try again in a few minutes.' });
        }

        const { email, password, pin } = body;
        let user = null;
        if (pin) user = db.verifyPin(pin);
        else if (email) user = db.verifyPassword(email, password);

        if (!user) {
            recordFailure(key);
            db.addAuditLog('SECURITY', 'Failed login attempt', 'UNKNOWN', 'WARN');
            return sendJson(res, 401, { success: false, error: 'Invalid credentials' });
        }

        recordSuccess(key);
        db.addAuditLog('SECURITY', `Login: ${user.name} (${user.role})`, user.id);
        return sendJson(res, 200, { success: true, user, token: issueToken(user) });
    }

    if (path === '/api/v1/auth/verify-pin' && req.method === 'POST') {
        const key = `pin:${clientKey(req)}`;
        if (isLocked(key)) {
            return sendJson(res, 429, { success: false, error: 'Too many failed attempts. Try again in a few minutes.' });
        }

        const { pin, actionLabel } = body;
        const requiredRole = body.requiredRole === 'Administrator' ? 'Admin' : (body.requiredRole || 'Manager');
        const label = String(actionLabel || 'Privileged action').slice(0, 120);
        if (!pin) return sendJson(res, 400, { success: false, error: 'PIN is required' });

        const user = db.verifyPin(pin);
        if (!user || !hasRole(user.role, requiredRole)) {
            recordFailure(key);
            db.addAuditLog('SECURITY', `Failed supervisor PIN for ${label}`, 'UNKNOWN', 'WARN');
            return sendJson(res, 403, { success: false, error: `${requiredRole} PIN required` });
        }

        recordSuccess(key);
        db.addAuditLog('SECURITY', `Supervisor override by ${user.name} (${user.role}) for ${label}`, user.id);
        return sendJson(res, 200, { success: true, authorizedBy: user, supervisorToken: issueToken(user) });
    }

    if (path === '/api/v1/auth/users' && req.method === 'GET') {
        if (!requireAuth(req, res, 'Admin')) return true;
        return sendJson(res, 200, { success: true, users: db.getUsers() });
    }

    return false;
}

module.exports = handleAuthRoutes;
