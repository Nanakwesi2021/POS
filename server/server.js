const http = require('http');

const handleAuthRoutes = require('./routes/auth');
const handleProductRoutes = require('./routes/products');
const handleOrderRoutes = require('./routes/orders');
const handleSyncRoutes = require('./routes/sync');
const handleAuditRoutes = require('./routes/audit');
const { sendJson, requireAuth } = require('./http-utils');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SSE_CLIENTS = 100;
const ALLOWED_ORIGINS = new Set(
    (process.env.OMNIPOS_ALLOWED_ORIGINS || 'http://localhost:8080,http://127.0.0.1:8080')
        .split(',')
        .map(o => o.trim())
        .filter(Boolean)
);

const sseClients = new Set();

function broadcastEvent(eventType, payload) {
    const message = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
        try {
            client.write(message);
        } catch {
            sseClients.delete(client);
        }
    }
}

function applyHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.has(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
}

function dispatch(req, res, path, body) {
    return handleAuthRoutes(req, res, path, body)
        || handleProductRoutes(req, res, path, body, broadcastEvent)
        || handleOrderRoutes(req, res, path, body, broadcastEvent)
        || handleSyncRoutes(req, res, path, body, broadcastEvent)
        || handleAuditRoutes(req, res, path, body);
}

const server = http.createServer((req, res) => {
    applyHeaders(req, res);

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(req.url, 'http://localhost');
    } catch {
        return sendJson(res, 400, { success: false, error: 'Malformed URL' });
    }
    const path = parsedUrl.pathname;

    if ((path === '/api/v1/health' || path === '/health') && req.method === 'GET') {
        return sendJson(res, 200, {
            status: 'ONLINE',
            service: 'OmniPOS Hybrid-Cloud Server',
            version: '1.1.0',
            timestamp: new Date().toISOString()
        });
    }

    // Server-Sent Events for multi-register sync. EventSource cannot send headers, so the token rides in ?token=.
    if (path === '/api/v1/events' && req.method === 'GET') {
        if (!requireAuth(req, res, null, parsedUrl)) return;
        if (sseClients.size >= MAX_SSE_CLIENTS) {
            return sendJson(res, 503, { success: false, error: 'Too many realtime connections' });
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'CONNECTED' })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
    }

    const chunks = [];
    let size = 0;
    let aborted = false;

    req.on('data', chunk => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            aborted = true;
            sendJson(res, 413, { success: false, error: 'Request body too large' });
            req.destroy();
            return;
        }
        chunks.push(chunk);
    });

    req.on('end', () => {
        if (aborted) return;
        let body = {};
        if (size > 0) {
            try {
                body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
                return sendJson(res, 400, { success: false, error: 'Invalid JSON body' });
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return sendJson(res, 400, { success: false, error: 'JSON body must be an object' });
            }
        }

        try {
            if (dispatch(req, res, path, body)) return;
            sendJson(res, 404, { success: false, error: 'Route not found' });
        } catch (err) {
            console.error(`[${new Date().toISOString()}] ${req.method} ${path} failed:`, err);
            if (!res.headersSent) sendJson(res, 500, { success: false, error: 'Internal server error' });
            else res.end();
        }
    });

    req.on('error', () => {
        aborted = true;
    });
});

if (require.main === module) {
    server.listen(PORT, HOST, () => {
        console.log(`OmniPOS backend listening on http://${HOST}:${PORT}`);
        console.log(`Allowed origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
    });
}

module.exports = { server, broadcastEvent };
