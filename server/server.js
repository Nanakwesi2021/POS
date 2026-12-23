const http = require('http');

const stores = require('./stores');
const { dispatch, catalogFor } = require('./routes');
const { HttpError } = require('./errors');
const { sendJson, sendError, resolveStaff } = require('./http-utils');
const { clientKey, withinRate, hasRole } = require('./security');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SSE_CLIENTS = Number(process.env.OMNIPOS_MAX_STREAMS) || 2000;
const MAX_SSE_PER_STORE = 100;
const MAX_STREAM_BACKLOG = 5 * 1024 * 1024;
const RATE_LIMIT = Number(process.env.OMNIPOS_RATE_LIMIT ?? 1200); // requests a minute per address; 0 turns it off
const ALLOWED_ORIGINS = new Set(
    (process.env.OMNIPOS_ALLOWED_ORIGINS || 'http://localhost:8080,http://127.0.0.1:8080')
        .split(',')
        .map(o => o.trim())
        .filter(Boolean)
);

const sseClients = new Map(); // response -> { storeId, userId, role, version }

const catalogDue = new Set(); // stores with a catalog update waiting to go out
const CATALOG_PUSH_MS = 1000;

/**
 * Sends a live update to the registers of one store only. The catalog can be large and changes with
 * every sale, so however busy the store is, it goes out once a second with the latest figures.
 */
function publish(storeId, eventType, payload) {
    if (!payload.products) return sendEvent(storeId, eventType, payload);
    if (catalogDue.has(storeId) || ![...sseClients.values()].some(c => c.storeId === storeId)) return undefined;
    catalogDue.add(storeId);
    setTimeout(() => {
        catalogDue.delete(storeId);
        const store = stores.getStore(storeId);
        if (store) sendEvent(storeId, eventType, { products: stores.storeDb(store).getProducts() });
    }, CATALOG_PUSH_MS).unref();
    return undefined;
}

function sendEvent(storeId, eventType, payload) {
    const messages = {}; // cashiers and managers see different fields
    for (const [client, info] of sseClients) {
        if (info.storeId !== storeId) continue;
        const kind = hasRole(info.role, 'Manager') ? 'Manager' : 'Cashier';
        messages[kind] = messages[kind] || `event: ${eventType}\ndata: ${JSON.stringify(payload.products ? { ...payload, products: catalogFor(payload.products, kind) } : payload)}\n\n`;
        // A register that has stopped reading would otherwise pile up memory here.
        if (client.writableLength > MAX_STREAM_BACKLOG) closeStream(client);
        else client.write(messages[kind]);
    }
}

function closeStream(client) {
    sseClients.delete(client);
    client.destroy();
}

/** Keeps streams alive through proxies, and ends those whose sign-in or subscription has ended. */
setInterval(() => {
    for (const [client, info] of sseClients) {
        const store = stores.getStore(info.storeId);
        const user = store && stores.billingState(store).ok && stores.storeDb(store).getRawUser(info.userId);
        if (!user || user.status !== 'Active' || (user.tokenVersion || 0) !== info.version) closeStream(client);
        else client.write(': still here\n\n');
    }
}, 25000).unref();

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

    // One busy or hostile client must not slow every store down.
    if (RATE_LIMIT > 0 && !withinRate(`all:${clientKey(req)}`, RATE_LIMIT)) {
        res.setHeader('Retry-After', '60');
        return sendJson(res, 429, { success: false, error: 'Too many requests. Try again in a minute.' });
    }

    // Server-Sent Events for multi-register sync. Opened with a ticket from POST /api/v1/events/ticket.
    if (path === '/api/v1/events' && req.method === 'GET') {
        const auth = resolveStaff(parsedUrl.searchParams.get('ticket'), 'stream');
        if (!auth || auth.user.mustChangePin || !stores.billingState(auth.store).ok) {
            return sendJson(res, 401, { success: false, error: 'Sign in again', code: 'AUTH_REQUIRED' });
        }
        const mine = [...sseClients.values()].filter(c => c.storeId === auth.store.id).length;
        if (sseClients.size >= MAX_SSE_CLIENTS || mine >= MAX_SSE_PER_STORE) {
            return sendJson(res, 503, { success: false, error: 'Too many realtime connections' });
        }
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'CONNECTED' })}\n\n`);
        sseClients.set(res, { storeId: auth.store.id, userId: auth.user.id, role: auth.user.role, version: auth.user.tokenVersion || 0 });
        req.on('close', () => sseClients.delete(res));
        res.on('error', () => sseClients.delete(res));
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
    // Reachable from outside: published starting PINs would let anyone in first.
    const exposed = !['127.0.0.1', 'localhost', '::1'].includes(HOST) || Boolean(process.env.OMNIPOS_PUBLIC_URL) || Number(process.env.OMNIPOS_TRUST_PROXY) > 0;
    const risky = exposed ? stores.storesWithDefaultPins() : [];
    if (risky.length) {
        console.error(`Not starting: ${risky.join(', ')} still has starting PINs that are printed in the source code. Start the server on this machine only (without HOST, OMNIPOS_PUBLIC_URL and OMNIPOS_TRUST_PROXY), sign in as each person and choose new PINs, or deactivate them.`);
        process.exit(1);
    }
    if (exposed && !process.env.OMNIPOS_TRUST_PROXY) console.warn('NOTE: if a proxy sits in front of this server, set OMNIPOS_TRUST_PROXY=1, or all shops will share one sign-in limit.');
    server.listen(PORT, HOST, () => {
        console.log(`OmniPOS backend listening on http://${HOST}:${PORT}`);
        console.log(`Allowed origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
    });
}

module.exports = { server, publish };
