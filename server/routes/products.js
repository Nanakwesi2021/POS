const db = require('../db');

function handleProductRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/products' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, products: db.getProducts() }));
    }

    if (path.startsWith('/api/v1/products/sku/') && req.method === 'GET') {
        const sku = path.replace('/api/v1/products/sku/', '');
        const product = db.getProductBySku(sku);
        if (!product) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "Product not found" }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, product }));
    }

    if (path === '/api/v1/products/bulk' && req.method === 'PUT') {
        const { products } = body;
        if (!Array.isArray(products)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: "Array of products expected" }));
        }

        const count = db.bulkUpdateProducts(products);
        db.addAuditLog("INVENTORY", `Bulk updated ${count} products in catalog`, "ADMIN");
        
        // Broadcast stock and price changes to all connected registers in real-time
        if (typeof broadcastEvent === 'function') {
            broadcastEvent("CATALOG_UPDATED", { products: db.getProducts() });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, count, products: db.getProducts() }));
    }

    return false;
}

module.exports = handleProductRoutes;
