const db = require('../db');

function handleSyncRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/sync/batch' && req.method === 'POST') {
        const { transactions } = body;
        if (!Array.isArray(transactions) || transactions.length === 0) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: true, processedCount: 0, message: "No offline transactions to process" }));
        }

        let processedCount = 0;
        let skippedCount = 0;

        transactions.forEach(tx => {
            const result = db.createOrder(tx);
            if (result.alreadyProcessed) {
                skippedCount++;
            } else {
                processedCount++;
            }
        });

        db.addAuditLog("DATA", `Offline batch sync completed: ${processedCount} synced, ${skippedCount} skipped`, "SYNC-ENGINE");

        if (typeof broadcastEvent === 'function') {
            broadcastEvent("INVENTORY_UPDATED", { products: db.getProducts() });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            processedCount,
            skippedCount,
            totalVaultOrders: db.getOrders().length,
            products: db.getProducts(),
            message: `Successfully synchronized ${processedCount} offline record(s) to central vault.`
        }));
    }

    if (path === '/api/v1/sync/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            status: "ONLINE",
            vaultOrderCount: db.getOrders().length,
            productCount: db.getProducts().length,
            timestamp: new Date().toISOString()
        }));
    }

    return false;
}

module.exports = handleSyncRoutes;
