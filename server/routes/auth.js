const db = require('../db');

function handleAuthRoutes(req, res, path, body) {
    if (path === '/api/v1/auth/login' && req.method === 'POST') {
        const { email, password, pin } = body;
        let user = null;

        if (pin) {
            user = db.verifyPin(pin);
        } else if (email) {
            const rawUser = db.data.users.find(u => u.email.toLowerCase() === String(email).toLowerCase());
            if (rawUser && rawUser.password === password) {
                const { pin: p, password: pass, ...safeUser } = rawUser;
                user = safeUser;
            }
        }

        if (!user) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "Invalid credentials or unauthorized PIN" }));
        }

        db.addAuditLog("SECURITY", `User login successful for ${user.name} (${user.role})`, user.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            user,
            token: "omnipos_jwt_" + Buffer.from(JSON.stringify({ id: user.id, role: user.role, exp: Date.now() + 86400000 })).toString('base64')
        }));
    }

    if (path === '/api/v1/auth/verify-pin' && req.method === 'POST') {
        const { pin, requiredRole, actionLabel } = body;
        if (!pin) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "PIN is required" }));
        }

        const user = db.verifyPin(pin, requiredRole);
        if (!user) {
            db.addAuditLog("SECURITY", `FAILED Supervisor PIN attempt for ${actionLabel || 'Privileged Action'}`, "UNKNOWN", "WARN");
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: `Invalid ${requiredRole || 'Administrator'} Security PIN` }));
        }

        db.addAuditLog("SECURITY", `Supervisor PIN approved by ${user.name} (${user.role}) for ${actionLabel || 'Privileged Action'}`, user.id);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            authorizedBy: user,
            supervisorToken: "override_tok_" + Math.random().toString(36).substring(2, 10)
        }));
    }

    if (path === '/api/v1/auth/users' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, users: db.getUsers() }));
    }

    return false;
}

module.exports = handleAuthRoutes;
