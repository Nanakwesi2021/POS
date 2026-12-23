/*
 * Variants, bundles, quantity price breaks and customer-group prices.
 *
 * - A variant is a normal product with variantOf (the parent's SKU) and options such as
 *   { Size: 'M', Colour: 'Red' }. The parent groups them and can't be sold itself.
 * - A bundle has bundle: [{ sku, qty }]. It has no stock of its own: selling, voiding or
 *   refunding it moves the parts' stock, and what's available is worked out from the parts.
 * - priceTiers: [{ minQty, price }] lowers the unit price for bigger quantities.
 * - groupPrices: { Wholesale: 8.5 } gives customers in a group their own price.
 *   The customer always gets the lowest price that applies.
 */
const { HttpError } = require('../errors');
const { cents, dollars, isMoney, cleanText } = require('../util');

const GROUP = /^[A-Za-z0-9 -]{1,30}$/;

const methods = {
    /** Unit price in cents for this quantity and customer, and why. */
    unitPrice(product, qty, customer = null) {
        let unit = cents(product.price);
        let rule = null;
        (product.priceTiers || []).forEach(t => {
            if (qty >= t.minQty && cents(t.price) < unit) { unit = cents(t.price); rule = `${t.minQty}+ price`; }
        });
        const group = customer && customer.group;
        if (group && product.groupPrices && product.groupPrices[group] !== undefined && cents(product.groupPrices[group]) < unit) {
            unit = cents(product.groupPrices[group]);
            rule = `${group} price`;
        }
        return { unit, rule };
    },

    cleanTiers(tiers) {
        if (tiers === null) return [];
        if (!Array.isArray(tiers) || tiers.length > 10) throw new HttpError(400, 'Price breaks must be a list of up to 10');
        const list = tiers.map(t => {
            if (!t || !Number.isInteger(t.minQty) || t.minQty < 2) throw new HttpError(400, 'Each price break needs a minimum quantity of 2 or more');
            if (!isMoney(t.price)) throw new HttpError(400, 'Each price break needs a price');
            return { minQty: t.minQty, price: dollars(cents(t.price)) };
        }).sort((a, b) => a.minQty - b.minQty);
        if (new Set(list.map(t => t.minQty)).size !== list.length) throw new HttpError(400, 'Two price breaks have the same quantity');
        return list;
    },

    cleanGroupPrices(prices) {
        if (prices === null) return {};
        if (!prices || typeof prices !== 'object' || Array.isArray(prices) || Object.keys(prices).length > 20) throw new HttpError(400, 'Group prices must be an object of group name to price');
        return Object.fromEntries(Object.entries(prices).map(([g, p]) => {
            if (!GROUP.test(g)) throw new HttpError(400, 'Group names are 1-30 letters, digits, spaces or dashes');
            if (!isMoney(p)) throw new HttpError(400, `Price for ${g} must be a non-negative number`);
            return [g, dollars(cents(p))];
        }));
    },

    cleanBundle(list, ownSku) {
        if (list === null) return null;
        if (!Array.isArray(list) || list.length < 1 || list.length > 30) throw new HttpError(400, 'A bundle needs 1 to 30 parts');
        return list.map(part => {
            const product = part && this.getProductBySku(part.sku);
            if (!product) throw new HttpError(422, `Unknown bundle part ${cleanText(part && part.sku, 40)}`);
            if (product.sku === ownSku) throw new HttpError(400, 'A bundle cannot contain itself');
            if (product.bundle) throw new HttpError(400, 'A bundle cannot contain another bundle');
            if (product.hasVariants) throw new HttpError(400, `Choose a specific size or colour of ${product.name}`);
            if (!Number.isInteger(part.qty) || part.qty < 1 || part.qty > 1000) throw new HttpError(400, 'Bundle part quantities must be whole numbers');
            return { sku: product.sku, qty: part.qty };
        });
    },

    /** Sets price breaks, group prices and bundle parts from create/update input. */
    applyPricingFields(product, input, changes = []) {
        if (input.priceTiers !== undefined) { product.priceTiers = this.cleanTiers(input.priceTiers); changes.push('price breaks'); }
        if (input.groupPrices !== undefined) { product.groupPrices = this.cleanGroupPrices(input.groupPrices); changes.push('group prices'); }
        // The parent is never sold itself, so its price rules are really its variants' rules.
        if (product.hasVariants && (input.priceTiers !== undefined || input.groupPrices !== undefined)) {
            this.variantsOf(product.sku).forEach(v => {
                if (input.priceTiers !== undefined) v.priceTiers = product.priceTiers.map(t => ({ ...t }));
                if (input.groupPrices !== undefined) v.groupPrices = { ...product.groupPrices };
            });
        }
        if (input.bundle !== undefined) {
            const parts = this.cleanBundle(input.bundle, product.sku);
            // An existing bundle's stock is only worked out from its parts, so it isn't its own to lose or keep.
            if (product.bundle) {
                product.stockByBranch = Object.fromEntries(Object.keys(product.stockByBranch || {}).map(b => [b, 0]));
                product.stock = 0;
            }
            if (parts && product.hasVariants) throw new HttpError(409, 'A product with sizes or colours cannot be a bundle');
            if (parts && Object.values(product.stockByBranch || {}).some(n => n > 0)) throw new HttpError(409, 'Write off this product\'s own stock before making it a bundle');
            product.bundle = parts;
            changes.push(parts ? 'bundle parts' : 'no longer a bundle');
        }
        return changes;
    },

    /** Lines to move stock for: a bundle becomes its parts. */
    stockLines(sku, qty) {
        const product = this.getProductBySku(sku);
        if (!product) return [];
        if (!product.bundle) return [{ product, qty }];
        return product.bundle.map(part => ({ product: this.getProductBySku(part.sku), qty: part.qty * qty })).filter(l => l.product);
    },

    /** A bundle's stock at each branch is how many complete sets the parts make. */
    refreshBundleStock(product) {
        if (!product.bundle) return product;
        const branches = this.listBranches().map(b => b.id);
        product.stockByBranch = Object.fromEntries(branches.map(b => [b, Math.min(...product.bundle.map(part => {
            const p = this.getProductBySku(part.sku);
            return p ? Math.floor(this.branchStock(p, b) / part.qty) : 0;
        }))]));
        product.stock = Object.values(product.stockByBranch).reduce((s, n) => s + n, 0);
        product.cost = dollars(product.bundle.reduce((s, part) => {
            const p = this.getProductBySku(part.sku);
            return s + (p ? cents(p.cost || 0) * part.qty : 0);
        }, 0));
        return product;
    },

    /**
     * Creates variants of a product, one per option set, e.g.
     * options: [{ Size: 'S' }, { Size: 'M', Colour: 'Red', price: 24, stock: 5 }].
     * Each gets its own SKU and stock. clearParentStock writes off stock counted on the
     * parent before it had variants; without it, that stock blocks the change.
     */
    createVariants(parentSku, input, actor) {
        const parent = this.getProductBySku(parentSku);
        if (!parent) throw new HttpError(404, 'Product not found');
        if (parent.variantOf) throw new HttpError(400, 'Add variants to the main product, not to a variant');
        if (parent.bundle) throw new HttpError(400, 'Bundles cannot have variants');
        if (!Array.isArray(input.options) || !input.options.length || input.options.length > 100) throw new HttpError(400, 'Give 1 to 100 option sets');
        const parentStock = Object.entries(parent.stockByBranch || {}).filter(([, n]) => n > 0);
        if (parentStock.length && !input.clearParentStock) {
            throw new HttpError(409, 'Move this product\'s stock onto its variants first: set its stock to zero, then add variants');
        }
        if (this.data.products.some(p => p.bundle && p.bundle.some(part => part.sku === parent.sku))) {
            throw new HttpError(409, `${parent.name} is part of a bundle. Take it out of the bundle first.`);
        }
        const branchId = this.branchFor(input.branchId, { strict: Boolean(input.branchId) });
        const optionKey = o => Object.entries(o).map(([k, v]) => `${k}=${v}`.toLowerCase()).sort().join('|');
        return this.transaction(() => {
            parentStock.forEach(([branch, n]) => {
                const balance = this.changeStock(parent, branch, -n);
                this.recordStockMovement(parent, -n, 'count', 'Moved to sizes and colours', actor, null, branch, balance);
            });
            const created = input.options.map(set => {
                const { sku: ownSku, price: ownPrice, stock, barcode, ...opts } = set && typeof set === 'object' && !Array.isArray(set) ? set : {};
                if (!Object.keys(opts).length || Object.keys(opts).length > 3) {
                    throw new HttpError(400, 'Each option set needs 1 to 3 options, like { "Size": "M" }');
                }
                const options = Object.fromEntries(Object.entries(opts).map(([k, v]) => [cleanText(k, 20), cleanText(v, 30)]));
                if (Object.entries(options).some(([k, v]) => !k || !v)) throw new HttpError(400, 'Option names and values cannot be empty');
                if (stock !== undefined && (!Number.isInteger(stock) || stock < 0)) throw new HttpError(400, 'Opening stock must be a whole number');
                const same = this.data.products.find(p => p.variantOf === parent.sku && optionKey(p.options || {}) === optionKey(options));
                if (same && same.active !== false) throw new HttpError(409, `${same.name} already exists`);
                if (same) { // removed earlier: bring it back rather than make a second one
                    same.active = true;
                    if (ownPrice !== undefined) this.updateProduct(same.sku, { price: ownPrice }, actor);
                    if (stock) this.adjustStock(same.sku, stock, 'received', 'Opening stock', actor, branchId);
                    return same;
                }
                const suffix = Object.values(options).map(v => v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6)).join('-');
                const label = Object.values(options).join(' / ');
                let sku = cleanText(ownSku, 40).toUpperCase();
                if (!sku) {
                    // Short codes can clash ("Dark Blue" and "Dark Black"), so number the later ones.
                    const base = `${parent.sku}-${suffix.replace(/^-+|-+$/g, '') || 'V'}`.slice(0, 36);
                    sku = base;
                    for (let n = 2; this.getProductBySku(sku); n++) sku = `${base}-${n}`;
                }
                const product = this.createProduct({ sku, name: `${parent.name} (${label})`, category: parent.category,
                    price: ownPrice !== undefined ? ownPrice : parent.price, cost: parent.cost,
                    reorderLevel: parent.reorderLevel, image: parent.image, barcode, stock, branchId }, actor, { deferSave: true });
                product.variantOf = parent.sku;
                product.options = options;
                product.priceTiers = parent.priceTiers || [];
                product.groupPrices = parent.groupPrices || {};
                return product;
            });
            parent.hasVariants = true;
            this.addAuditLog('INVENTORY', `${created.length} variant(s) added to ${parent.sku}`, actor, 'INFO', false);
            this.save();
            return { parent, variants: created };
        });
    },

    variantsOf(sku) {
        const key = String(sku || '').toUpperCase();
        return this.getProducts().filter(p => p.variantOf === key);
    }
};

module.exports = { install: proto => Object.assign(proto, methods) };
