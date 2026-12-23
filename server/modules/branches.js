/*
 * Branches: stock per branch, transfers between branches (batches travel with the goods),
 * and the branch a register's sales come from. product.stock stays the total of all
 * branches; product.stockByBranch holds each branch's count.
 */
const { HttpError } = require('../errors');
const { cleanText, uid } = require('../util');

const MAIN = 'MAIN';
const BRANCH_ID = /^[A-Z0-9-]{2,20}$/;

const methods = {
    /** Older stores had one stock figure: it becomes the main branch's stock. */
    ensureBranches() {
        const d = this.data;
        if (!Array.isArray(d.branches) || !d.branches.length) {
            d.branches = [{ id: MAIN, name: d.store.name || 'Main branch', address: d.store.address || '', phone: d.store.phone || '', active: true, createdAt: new Date().toISOString() }];
        }
        if (!Array.isArray(d.transfers)) d.transfers = [];
        d.products.forEach(p => {
            if (!p.stockByBranch || typeof p.stockByBranch !== 'object') p.stockByBranch = { [MAIN]: p.stock || 0 };
            (p.batches || []).forEach(b => { if (!b.branchId) b.branchId = MAIN; });
            p.stock = Object.values(p.stockByBranch).reduce((s, n) => s + n, 0);
        });
    },

    listBranches({ includeInactive = false } = {}) {
        return includeInactive ? this.data.branches : this.data.branches.filter(b => b.active !== false);
    },

    getBranch(id) {
        return this.data.branches.find(b => b.id === String(id || '').toUpperCase()) || null;
    },

    /** The branch to use: the given one if it exists and is open, else main. */
    branchFor(id, { strict = false } = {}) {
        if (!id) return MAIN;
        const branch = this.getBranch(id);
        if (!branch || branch.active === false) {
            if (strict) throw new HttpError(404, 'Branch not found');
            return MAIN;
        }
        return branch.id;
    },

    createBranch(input, actor, limit = Infinity) {
        const name = cleanText(input.name, 120);
        if (!name) throw new HttpError(400, 'Branch name is required');
        if (this.listBranches().length >= limit) throw new HttpError(402, `Your plan allows ${limit} branch${limit === 1 ? '' : 'es'}. Ask your provider to upgrade.`, { code: 'PLAN_LIMIT' });
        // Without a code, make one from the name: "Westlands Mall" -> WESTLANDS-MALL (numbered if taken).
        let id = cleanText(input.id, 20).toUpperCase();
        if (!id) {
            const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 16) || 'BRANCH';
            id = base.length >= 2 ? base : `${base}-1`;
            for (let n = 2; this.getBranch(id); n++) id = `${base}-${n}`;
        }
        if (!BRANCH_ID.test(id)) throw new HttpError(400, 'Branch code must be 2-20 letters, digits or dashes');
        if (this.getBranch(id)) throw new HttpError(409, 'That branch code is taken');
        const branch = { id, name, address: cleanText(input.address, 200), phone: cleanText(input.phone, 30), active: true, createdAt: new Date().toISOString() };
        this.data.branches.push(branch);
        this.data.products.forEach(p => { p.stockByBranch[id] = 0; });
        this.addAuditLog('CONFIG', `Branch added: ${name} (${id})`, actor, 'INFO', false);
        this.save();
        return branch;
    },

    updateBranch(id, input, actor) {
        const branch = this.getBranch(id);
        if (!branch) throw new HttpError(404, 'Branch not found');
        if (input.name !== undefined) branch.name = cleanText(input.name, 120) || branch.name;
        if (input.address !== undefined) branch.address = cleanText(input.address, 200);
        if (input.phone !== undefined) branch.phone = cleanText(input.phone, 30);
        if (input.active !== undefined) {
            if (branch.id === MAIN && !input.active) throw new HttpError(409, 'The main branch cannot be closed');
            if (!input.active && this.data.products.some(p => (p.stockByBranch[branch.id] || 0) > 0)) throw new HttpError(409, 'Move or write off this branch\'s stock before closing it');
            if (!input.active && this.data.shifts.some(s => s.status === 'open' && s.branchId === branch.id)) throw new HttpError(409, 'Close the open shifts at this branch first');
            branch.active = Boolean(input.active);
        }
        this.addAuditLog('CONFIG', `Branch ${branch.id} updated`, actor, 'INFO', false);
        this.save();
        return branch;
    },

    branchStock(product, branchId = MAIN) {
        return product.stockByBranch ? (product.stockByBranch[branchId] || 0) : product.stock;
    },

    /** The one place stock changes. Returns the branch's new count. */
    changeStock(product, branchId, delta, { clamp = false } = {}) {
        const id = branchId || MAIN;
        if (product.bundle) throw new HttpError(409, `${product.name} is a bundle: move its parts instead`);
        if (!product.stockByBranch) product.stockByBranch = { [MAIN]: product.stock || 0 };
        const before = product.stockByBranch[id] || 0;
        let after = before + delta;
        if (after < 0) {
            if (!clamp) throw new HttpError(409, `Only ${before} of ${product.name} at this branch`);
            after = 0;
        }
        product.stockByBranch[id] = after;
        product.stock = Object.values(product.stockByBranch).reduce((s, n) => s + n, 0);
        this.trimBatches(product, id);
        return after;
    },

    /** Takes qty from a branch's batches, earliest expiry first, and returns what was taken. */
    takeBatches(product, branchId, qty) {
        const taken = [];
        const list = (product.batches || []).filter(b => b.branchId === branchId).sort((a, b) => (a.expiresOn || '9999').localeCompare(b.expiresOn || '9999'));
        let left = qty;
        for (const b of list) {
            if (left <= 0) break;
            const n = Math.min(b.qty, left);
            b.qty -= n;
            left -= n;
            taken.push({ batch: b.batch, expiresOn: b.expiresOn, qty: n, poNo: b.poNo || null });
        }
        product.batches = (product.batches || []).filter(b => b.qty > 0);
        return taken;
    },

    // ------------------------------------------------------------ transfers
    listTransfers() {
        return this.data.transfers.slice(0, 500);
    },

    getTransfer(id) {
        return this.data.transfers.find(t => t.id === id || t.transferNo === id) || null;
    },

    /** Sends stock: it leaves the source branch now and is "in transit" until received. */
    createTransfer(input, actor) {
        const from = this.branchFor(input.from, { strict: true });
        const to = this.branchFor(input.to, { strict: true });
        if (from === to) throw new HttpError(400, 'Choose two different branches');
        if (!Array.isArray(input.lines) || !input.lines.length || input.lines.length > 500) throw new HttpError(400, 'Add the items to send');
        return this.transaction(() => {
            const transferNo = this.nextNumber('transfer', 'TR');
            const lines = input.lines.map(l => {
                const product = l && this.getProductBySku(l.sku);
                if (!product) throw new HttpError(422, `Unknown product ${cleanText(l && l.sku, 40)}`);
                if (!Number.isInteger(l.qty) || l.qty < 1) throw new HttpError(400, 'Quantities must be whole numbers above zero');
                const batches = this.takeBatches(product, from, l.qty);
                const balance = this.changeStock(product, from, -l.qty);
                this.recordStockMovement(product, -l.qty, 'transfer_out', `To ${to}`, actor, transferNo, from, balance);
                return { sku: product.sku, name: product.name, qty: l.qty, batches };
            });
            const transfer = {
                id: uid('TRF'), transferNo, from, to, lines, status: 'in_transit', note: cleanText(input.note, 200),
                sentAt: new Date().toISOString(), sentBy: actor, receivedAt: null, receivedBy: null
            };
            this.data.transfers.unshift(transfer);
            this.addAuditLog('INVENTORY', `Transfer ${transferNo} sent ${from} -> ${to}: ${lines.map(l => `${l.sku} ×${l.qty}`).join(', ')}`, actor, 'INFO', false);
            this.save();
            return transfer;
        });
    },

    /** Receives a transfer at its destination (or cancels it, which puts the stock back at the source). */
    finishTransfer(id, action, actor) {
        const t = this.getTransfer(id);
        if (!t) throw new HttpError(404, 'Transfer not found');
        if (t.status !== 'in_transit') throw new HttpError(409, `Transfer is already ${t.status}`);
        if (!['receive', 'cancel'].includes(action)) throw new HttpError(400, 'Action must be receive or cancel');
        const target = action === 'receive' ? t.to : t.from;
        if (!this.getBranch(target) || this.getBranch(target).active === false) throw new HttpError(409, 'That branch is closed');
        return this.transaction(() => {
            t.lines.forEach(l => {
                const product = this.getProductBySku(l.sku);
                if (!product) return;
                const balance = this.changeStock(product, target, l.qty);
                product.batches = product.batches || [];
                l.batches.forEach(b => product.batches.push({ ...b, branchId: target, receivedAt: new Date().toISOString() }));
                this.recordStockMovement(product, l.qty, action === 'receive' ? 'transfer_in' : 'transfer_cancelled', action === 'receive' ? `From ${t.from}` : 'Transfer cancelled', actor, t.transferNo, target, balance);
            });
            t.status = action === 'receive' ? 'received' : 'cancelled';
            t.receivedAt = new Date().toISOString();
            t.receivedBy = actor;
            this.addAuditLog('INVENTORY', `Transfer ${t.transferNo} ${t.status}`, actor, 'INFO', false);
            this.save();
            return t;
        });
    },

    /** Stock of every product at every branch, for the branch overview and click-and-collect. */
    stockMatrix() {
        const branches = this.listBranches();
        return {
            branches: branches.map(b => ({ id: b.id, name: b.name })),
            products: this.getProducts().map(p => ({ sku: p.sku, name: p.name, reorderLevel: p.reorderLevel, total: p.stock,
                byBranch: Object.fromEntries(branches.map(b => [b.id, p.stockByBranch[b.id] || 0])) }))
        };
    }
};

module.exports = { install: proto => Object.assign(proto, methods), MAIN };
