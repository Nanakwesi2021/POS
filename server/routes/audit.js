const db = require('../db');

function handleAuditRoutes(req, res, path, body) {
    if (path === '/api/v1/audit' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, logs: db.getAuditLogs() }));
    }

    if (path === '/api/v1/audit' && req.method === 'POST') {
        const { category, action, userId, severity } = body;
        if (!action) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "Action description required" }));
        }

        const entry = db.addAuditLog(category || "GENERAL", action, userId || "SYSTEM", severity || "INFO");
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, entry }));
    }

    return false;
}

module.exports = handleAuditRoutes;
