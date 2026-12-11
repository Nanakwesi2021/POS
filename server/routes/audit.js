const db = require('../db');
const { sendJson, requireAuth } = require('../http-utils');

function handleAuditRoutes(req, res, path, body) {
    if (path === '/api/v1/audit' && req.method === 'GET') {
        if (!requireAuth(req, res, 'Manager')) return true;
        return sendJson(res, 200, { success: true, logs: db.getAuditLogs() });
    }

    if (path === '/api/v1/audit' && req.method === 'POST') {
        const claims = requireAuth(req, res);
        if (!claims) return true;
        const { category, action, severity } = body;
        if (!action) return sendJson(res, 400, { success: false, error: 'Action description required' });

        // The actor comes from the verified token, never from the request body.
        const level = ['INFO', 'WARN', 'ERROR'].includes(severity) ? severity : 'INFO';
        const entry = db.addAuditLog(category || 'GENERAL', action, claims.sub, level);
        return sendJson(res, 201, { success: true, entry });
    }

    return false;
}

module.exports = handleAuditRoutes;
