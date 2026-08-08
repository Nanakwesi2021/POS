const http = require('http');
const url = require('url');

const handleAuthRoutes = require('./routes/auth');
const handleProductRoutes = require('./routes/products');
const handleOrderRoutes = require('./routes/orders');
const handleSyncRoutes = require('./routes/sync');
const handleAuditRoutes = require('./routes/audit');

const PORT = process.env.PORT || 3000;
const sseClients = new Set();

function broadcastEvent(eventType, payload) {
    const message = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
        try {
            client.write(message);
        } catch (err) {
            sseClients.delete(client);
        }
    }
}

const server = http.createServer((req, res) => {
    // Enable CORS for all local registers & web clients
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
    }

    const parsedUrl = new URL(req.url, 'http://localhost');
    const path = parsedUrl.pathname;

    // Health check endpoint
    if (path === '/api/v1/health' || path === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            status: "ONLINE",
            service: "OmniPOS Hybrid-Cloud Server",
            version: "1.0.0",
            uptimeSeconds: Math.floor(process.uptime()),
            timestamp: new Date().toISOString()
        }));
    }

    // Server-Sent Events (SSE) for Real-Time Terminal Sync
    if (path === '/api/v1/events') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: "CONNECTED", message: "OmniPOS Realtime Gateway Active" })}\n\n`);
        sseClients.add(res);

        req.on('close', () => {
            sseClients.delete(res);
        });
        return;
    }

    // Parse JSON Request Body
    let rawBody = '';
    req.on('data', chunk => {
        rawBody += chunk;
    });

    req.on('end', () => {
        let body = {};
        if (rawBody) {
            try {
                body = JSON.parse(rawBody);
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: "Invalid JSON body" }));
            }
        }

        // Route Dispatchers
        if (handleAuthRoutes(req, res, path, body)) return;
        if (handleProductRoutes(req, res, path, body, broadcastEvent)) return;
        if (handleOrderRoutes(req, res, path, body, broadcastEvent)) return;
        if (handleSyncRoutes(req, res, path, body, broadcastEvent)) return;
        if (handleAuditRoutes(req, res, path, body)) return;

        // Fallback 404
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: `Route not found: ${req.method} ${path}` }));
    });
});

if (require.main === module) {
    server.listen(PORT, () => {
        console.log(`\n======================================================`);
        console.log(`  OmniPOS Production Backend Engine Running on port ${PORT}`);
        console.log(`  Health API: http://localhost:${PORT}/api/v1/health`);
        console.log(`  Events SSE: http://localhost:${PORT}/api/v1/events`);
        console.log(`======================================================\n`);
    });
}

module.exports = { server, broadcastEvent };
