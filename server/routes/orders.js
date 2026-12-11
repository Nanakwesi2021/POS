const db = require('../db');
const { sendJson, requireAuth } = require('../http-utils');

function handleOrderRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/orders' && req.method === 'GET') {
        if (!requireAuth(req, res, 'Manager')) return true;
        return sendJson(res, 200, { success: true, orders: db.getOrders() });
    }

    if (path === '/api/v1/orders' && req.method === 'POST') {
        const claims = requireAuth(req, res);
        if (!claims) return true;

        const error = db.validateOrder(body);
        if (error) return sendJson(res, 400, { success: false, error });

        const result = db.createOrder(body, claims.sub);
        if (!result.alreadyProcessed) {
            broadcastEvent('INVENTORY_UPDATED', { products: db.getProducts(), lastTxId: result.order.txId });
        }

        return sendJson(res, result.alreadyProcessed ? 200 : 201, {
            success: true,
            order: result.order,
            idempotentReplay: result.alreadyProcessed,
            message: result.alreadyProcessed ? 'Order already processed (idempotency key matched)' : 'Order created'
        });
    }

    return false;
}

module.exports = handleOrderRoutes;
