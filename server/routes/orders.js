const db = require('../db');

function handleOrderRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/orders' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, orders: db.getOrders() }));
    }

    if (path === '/api/v1/orders' && req.method === 'POST') {
        if (!body || !body.items || body.items.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "Order items cannot be empty" }));
        }

        const result = db.createOrder(body);

        // Broadcast inventory depletion to all connected terminals
        if (typeof broadcastEvent === 'function') {
            broadcastEvent("INVENTORY_UPDATED", {
                products: db.getProducts(),
                lastTxId: result.order.txId
            });
        }

        res.writeHead(result.alreadyProcessed ? 200 : 201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            order: result.order,
            idempotentReplay: result.alreadyProcessed,
            message: result.alreadyProcessed ? "Order already processed (idempotency key matched)" : "Order created successfully"
        }));
    }

    return false;
}

module.exports = handleOrderRoutes;
