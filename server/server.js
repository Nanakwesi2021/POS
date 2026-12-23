const http = require('http');

const stores = require('./stores');
const { dispatch } = require('./routes');
const { HttpError } = require('./errors');
const { sendJson, sendError, requireAuth } = require('./http-utils');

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

const sseClients = new Map(); // response -> store id

/** Sends a live update to the registers of one store only. */
function publish(storeId, eventType, payload) {
    const message = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const [client, sid] of sseClients) {
        if (sid !== storeId) continue;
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
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Approval-Token, X-Api-Key');
        res.setHeader('Access-Control-Max-Age', '600');
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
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
            version: '2.0.0',
            timestamp: new Date().toISOString()
        });
    }

    // Server-Sent Events for multi-register sync. EventSource cannot send headers, so the token rides in ?token=.
    if (path === '/api/v1/events' && req.method === 'GET') {
        const auth = requireAuth(req, res, null, { parsedUrl });
        if (!auth) return;
        if (sseClients.size >= MAX_SSE_CLIENTS) {
            return sendJson(res, 503, { success: false, error: 'Too many realtime connections' });
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'CONNECTED' })}\n\n`);
        sseClients.set(res, auth.store.id);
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
            res.setHeader('Connection', 'close');
            sendJson(res, 413, { success: false, error: 'Request body too large' });
            // Stop reading but let the response reach the client before the socket closes.
            req.pause();
            res.on('finish', () => req.destroy());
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
            if (dispatch({ req, res, path, url: parsedUrl, body, publish })) return;
            sendJson(res, 404, { success: false, error: 'Route not found' });
        } catch (err) {
            sendError(req, res, err, path);
        }
    });

    req.on('error', () => {
        aborted = true;
    });
});

if (require.main === module) {
    const backup = stores.backupAll();
    console.log(`Startup backup: ${backup.saved.length} saved, ${backup.unchanged.length} unchanged since the last one`);
    if (backup.missing.length) console.error(`WARNING: no data file for ${backup.missing.join(', ')}. Restore it from the backups folder before anyone signs in, or a new empty store is created.`);
    if (backup.failed.length) console.error(`WARNING: could not back up ${backup.failed.join(', ')}`);
    server.listen(PORT, HOST, () => {
        console.log(`OmniPOS backend listening on http://${HOST}:${PORT}`);
        console.log(`Allowed origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
    });
}

module.exports = { server, publish };
