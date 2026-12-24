const http = require('http');

const storage = require('./storage');
const stores = require('./stores');
const limits = require('./limits');
const backups = require('./backup');
const { dispatch, catalogFor } = require('./routes');
const { HttpError } = require('./errors');
const { sendJson, sendError, storeClaims, staffFor, authorise } = require('./http-utils');
const { clientKey, withinRate, hasRole, isExposed } = require('./security');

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

const CATALOG_EVENTS = new Set(['CATALOG_UPDATED', 'INVENTORY_UPDATED']);
const CATALOG_PUSH_MS = 1000;
const catalogDue = new Set(); // stores with a catalog update waiting to go out

/**
 * Sends a live update to the registers of one store, whichever server each is connected to. The
 * catalog can be large and changes with every sale, so however busy the store is, word of it goes
 * out once a second and each server then sends the latest figures.
 */
function publish(storeId, type, payload = {}) {
    if (!CATALOG_EVENTS.has(type)) {
        storage.notify({ storeId, type, payload });
        return;
    }
    if (catalogDue.has(storeId)) return;
    catalogDue.add(storeId);
    setTimeout(() => {
        catalogDue.delete(storeId);
        storage.notify({ storeId, type });
    }, CATALOG_PUSH_MS).unref();
}

async function onUpdate({ storeId, type, payload }) {
    if (![...sseClients.values()].some(c => c.storeId === storeId)) return;
    if (!CATALOG_EVENTS.has(type)) {
        sendEvent(storeId, type, payload);
        return;
    }
    try {
        await storage.withStore(storeId, 'read', db => { if (db) sendEvent(storeId, type, { products: db.getProducts() }); });
    } catch (err) {
        console.error('Live update not sent:', err.message);
    }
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
async function checkStreams() {
    for (const storeId of new Set([...sseClients.values()].map(c => c.storeId))) {
        const mine = () => [...sseClients].filter(([, info]) => info.storeId === storeId);
        try {
            await storage.withStore(storeId, 'read', (db, store) => mine().forEach(([client, info]) => {
                const ok = store && stores.billingState(store).ok && staffFor({ sub: info.userId, ver: info.version }, db);
                if (ok) client.write(': still here\n\n');
                else closeStream(client);
            }));
        } catch {
            mine().forEach(([client]) => client.write(': still here\n\n')); // the database is away for a moment: keep them for its return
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

async function openStream(req, res, ticket) {
    const claims = storeClaims(ticket, 'stream');
    if (!claims) throw new HttpError(401, 'Sign in again', { code: 'AUTH_REQUIRED' });
    const user = await storage.withStore(claims.sid, 'read', (db, store) => authorise(claims, db, store).user);
    const mine = [...sseClients.values()].filter(c => c.storeId === claims.sid).length;
    if (sseClients.size >= MAX_SSE_CLIENTS || mine >= MAX_SSE_PER_STORE) throw new HttpError(503, 'Too many realtime connections');
    if (req.destroyed || res.destroyed) return;
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
    });
    res.write(`data: ${JSON.stringify({ type: 'CONNECTED' })}\n\n`);
    sseClients.set(res, { storeId: claims.sid, userId: user.id, role: user.role, version: user.tokenVersion || 0 });
    req.on('close', () => sseClients.delete(res));
    res.on('error', () => sseClients.delete(res));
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
        openStream(req, res, parsedUrl.searchParams.get('ticket')).catch(err => sendError(req, res, err, path));
        return undefined;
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

        return dispatch({ req, res, path, url: parsedUrl, body, publish }).then(handled => {
            if (!handled) sendJson(res, 404, { success: false, error: 'Route not found' });
        }).catch(err => sendError(req, res, err, path));
    });

    req.on('error', () => {
        aborted = true;
    });
});

/** Connects to the database and starts the background work. listen() is separate, so tests can pick a port. */
async function start(options) {
    await stores.init(options);
    await storage.listen(onUpdate);
    setInterval(() => checkStreams().catch(err => console.error(err.message)), 25000).unref();
    setInterval(() => limits.tidy().catch(err => console.error(err.message)), 60 * 60 * 1000).unref();
}

async function stop() {
    for (const client of sseClients.keys()) closeStream(client);
    if (server.listening) {
        server.closeIdleConnections();
        await new Promise(resolve => { server.close(resolve); setTimeout(resolve, 5000).unref(); }); // let sales in progress finish
    }
    await storage.close();
}

async function main() {
    await start();
    // Reachable from outside: published starting PINs would let anyone in first.
    const exposed = isExposed();
    const open = await stores.storesWithPinOff();
    if (open.length && exposed) throw new Error(`The PIN is off for ${open.join(', ')}, which is only allowed on this computer. Turn it back on first: node server/manage.js pin-on ${open[0]}`);
    if (open.length) console.warn(`WARNING: the PIN is off for ${open.join(', ')}. Anyone using this computer has full access. To turn it on: node server/manage.js pin-on ${open[0]}`);
    const risky = exposed ? await stores.storesWithDefaultPins() : [];
    if (risky.length) {
        throw new Error(`${risky.join(', ')} still has starting PINs that are printed in the source code. Start the server on this machine only (without HOST, OMNIPOS_PUBLIC_URL and OMNIPOS_TRUST_PROXY), sign in as each person and choose new PINs, or deactivate them.`);
    }
    if (exposed && !process.env.OMNIPOS_TRUST_PROXY) console.warn('NOTE: if a proxy sits in front of this server, set OMNIPOS_TRUST_PROXY=1, or all shops will share one sign-in limit.');
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve); });
    console.log(`OmniPOS backend listening on http://${HOST}:${PORT}`);
    console.log(`Database: ${storage.isLocal() ? 'on this computer' : 'from DATABASE_URL'}. Allowed origins: ${[...ALLOWED_ORIGINS].join(', ')}`);
    backups.schedule();
}

if (require.main === module) {
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(signal, () => {
            if (stopping) return;
            stopping = true;
            stop().catch(err => console.error(err.message)).finally(() => process.exit(0));
        });
    }
    main().catch(async err => {
        console.error(`Not starting: ${err.message}`);
        await storage.close().catch(() => {});
        process.exit(1);
    });
}

module.exports = { server, start, stop };
