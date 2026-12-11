const db = require('../db');
const { sendJson, requireAuth } = require('../http-utils');

const MAX_BATCH = 200;

function handleSyncRoutes(req, res, path, body, broadcastEvent) {
    if (path === '/api/v1/sync/batch' && req.method === 'POST') {
        const claims = requireAuth(req, res);
        if (!claims) return true;

        const { transactions } = body;
        if (!Array.isArray(transactions) || transactions.length === 0) {
            return sendJson(res, 200, { success: true, processedCount: 0, skippedCount: 0, rejected: [], message: 'No offline transactions to process' });
        }
        if (transactions.length > MAX_BATCH) {
            return sendJson(res, 413, { success: false, error: `At most ${MAX_BATCH} transactions per batch` });
        }

        let processedCount = 0;
        let skippedCount = 0;
        const rejected = [];

        transactions.forEach((tx, index) => {
            const error = db.validateOrder(tx);
            if (error) {
                rejected.push({ index, txId: tx && tx.txId, error });
                return;
            }
            const result = db.createOrder(tx, claims.sub);
            if (result.alreadyProcessed) skippedCount++;
            else processedCount++;
        });

        db.addAuditLog('DATA', `Offline batch sync: ${processedCount} synced, ${skippedCount} duplicates, ${rejected.length} rejected`, claims.sub);
        if (processedCount > 0) broadcastEvent('INVENTORY_UPDATED', { products: db.getProducts() });

        return sendJson(res, 200, {
            success: true,
            processedCount,
            skippedCount,
            rejected,
            totalVaultOrders: db.getOrders().length,
            products: db.getProducts(),
            message: `Synchronized ${processedCount} offline record(s).`
        });
    }

    if (path === '/api/v1/sync/status' && req.method === 'GET') {
        if (!requireAuth(req, res)) return true;
        return sendJson(res, 200, {
            success: true,
            status: 'ONLINE',
            vaultOrderCount: db.getOrders().length,
            productCount: db.getProducts().length,
            timestamp: new Date().toISOString()
        });
    }

    return false;
}

module.exports = handleSyncRoutes;
