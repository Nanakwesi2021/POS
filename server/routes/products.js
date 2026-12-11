const db = require('../db');
const { sendJson, requireAuth } = require('../http-utils');

function handleProductRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/products' && req.method === 'GET') {
        if (!requireAuth(req, res)) return true;
        return sendJson(res, 200, { success: true, products: db.getProducts() });
    }

    if (path.startsWith('/api/v1/products/sku/') && req.method === 'GET') {
        if (!requireAuth(req, res)) return true;
        let sku;
        try {
            sku = decodeURIComponent(path.slice('/api/v1/products/sku/'.length));
        } catch {
            return sendJson(res, 400, { success: false, error: 'Malformed SKU' });
        }
        const product = db.getProductBySku(sku);
        if (!product) return sendJson(res, 404, { success: false, error: 'Product not found' });
        return sendJson(res, 200, { success: true, product });
    }

    if (path === '/api/v1/products/bulk' && req.method === 'PUT') {
        const claims = requireAuth(req, res, 'Manager');
        if (!claims) return true;
        const { products } = body;
        if (!Array.isArray(products)) {
            return sendJson(res, 400, { success: false, error: 'Array of products expected' });
        }

        const count = db.bulkUpdateProducts(products);
        db.addAuditLog('INVENTORY', `Bulk updated ${count} products in catalog`, claims.sub);
        broadcastEvent('CATALOG_UPDATED', { products: db.getProducts() });
        return sendJson(res, 200, { success: true, count, products: db.getProducts() });
    }

    return false;
}

module.exports = handleProductRoutes;
