/*
 * Product setup for managers: sizes and colours, bundles, quantity price breaks and
 * customer-group prices, opened from Inventory. Also the price group field on a
 * customer's page. The server checks everything again. Loaded after features.js.
 */
"use strict";

/** Bundles and main products with sizes hold no stock themselves. */
const hasOwnStock = p => !p.bundle && !p.hasVariants;
const SMALL_INPUT = "h-9 px-2 border border-outline-variant rounded-md text-sm font-mono";
const setupError = (root, message = "") => {
    const el = root.querySelector('[data-role="error"]');
    el.textContent = message;
    if (message) el.scrollIntoView({ block: "nearest" });
};
const ERROR_LINE = `<p class="text-sm text-error empty:hidden" role="alert" data-role="error"></p>`;
const removeButton = label => `<button type="button" class="w-9 h-9 flex items-center justify-center rounded hover:bg-surface-container text-on-surface-variant" data-role="remove" aria-label="${escapeHTML(label)}"><span class="material-symbols-outlined text-[18px]">close</span></button>`;

// =============================================================================
// Price groups
// =============================================================================

function knownPriceGroups() {
    return [...new Set(serverProducts.flatMap(p => Object.keys(p.groupPrices || {})))].sort();
}

/** "wholesale" typed for an existing "Wholesale" must mean the same group. */
function matchPriceGroup(name, groups = knownPriceGroups()) {
    const typed = String(name || "").trim().replace(/\s+/g, " ");
    return groups.find(g => g.toLowerCase() === typed.toLowerCase()) || typed;
}

const groupOptions = id => `<datalist id="${id}">${knownPriceGroups().map(g => `<option value="${escapeHTML(g)}"></option>`).join("")}</datalist>`;

function priceGroupForm(current) {
    const groups = knownPriceGroups();
    const unused = current && !groups.includes(current);
    return `
        <form class="border-t border-outline-variant pt-4 space-y-2" data-role="group">
            <div class="flex gap-2 items-end">
                <label class="text-sm flex-1">Price group<input maxlength="30" pattern="[A-Za-z0-9 \\-]*" title="Letters, digits, spaces or dashes" list="customer-group-options" autocomplete="off" placeholder="None: pays normal prices" value="${escapeHTML(current || "")}" class="${INPUT} mt-1" data-f="group"></label>
                ${groupOptions("customer-group-options")}
                <button class="${BTN_SECONDARY}">Save group</button>
            </div>
            <p class="text-xs text-on-surface-variant">${unused ? `No product has a ${escapeHTML(current)} price yet, so this customer pays normal prices. `
                : groups.length ? `Groups with prices: ${groups.map(escapeHTML).join(", ")}. ` : "No product has group prices yet. "}Set group prices under Inventory → Sizes &amp; prices.</p>
        </form>`;
}

// =============================================================================
// Price breaks and group prices (all products)
// =============================================================================

const tierRow = (t = {}) => `
    <div class="flex items-center gap-2 text-sm" data-row="tier">
        <span>Buy</span><input type="number" min="2" step="1" required aria-label="Minimum quantity" value="${t.minQty ?? ""}" class="${SMALL_INPUT} w-20 text-right" data-f="qty">
        <span>or more, each costs</span><input type="number" min="0" step="0.01" required aria-label="Price each" value="${t.price ?? ""}" class="${SMALL_INPUT} w-28 text-right" data-f="price">
        ${removeButton("Remove price break")}
    </div>`;

const groupRow = (name = "", price = "") => `
    <div class="flex items-center gap-2 text-sm" data-row="group">
        <input required maxlength="30" pattern="[A-Za-z0-9 \\-]+" title="Letters, digits, spaces or dashes" list="product-group-options" autocomplete="off" placeholder="e.g. Wholesale" aria-label="Group name" value="${escapeHTML(name)}" class="${INPUT} h-9 w-48" data-f="name">
        <span>pays</span><input type="number" min="0" step="0.01" required aria-label="Group price" value="${price}" class="${SMALL_INPUT} w-28 text-right" data-f="price">
        ${removeButton("Remove group price")}
    </div>`;

function pricingFormHTML(product, variants) {
    return `
        <form class="space-y-4" data-role="pricing">
            <div class="space-y-2">
                <h4 class="text-sm font-semibold">Quantity price breaks</h4>
                <div class="space-y-2" data-role="tiers">${(product.priceTiers || []).map(tierRow).join("")}</div>
                <button type="button" class="text-sm font-semibold text-primary hover:underline" data-role="add-tier">Add a price break</button>
            </div>
            <div class="space-y-2">
                <h4 class="text-sm font-semibold">Customer group prices</h4>
                <div class="space-y-2" data-role="groups">${Object.entries(product.groupPrices || {}).map(([g, p]) => groupRow(g, p)).join("")}</div>
                ${groupOptions("product-group-options")}
                <button type="button" class="text-sm font-semibold text-primary hover:underline" data-role="add-group">Add a group price</button>
            </div>
            <p class="text-xs text-on-surface-variant">The normal price is ${money(product.price)}. Customers always get the lowest price that applies.${variants.length ? " Saving here sets these prices on every size and colour." : ""} Put customers in a group from their page under Customers.</p>
            ${ERROR_LINE}
            <div class="flex justify-end"><button class="${BTN_PRIMARY}">Save prices</button></div>
        </form>`;
}

function bindPricingForm(form, product, done) {
    const add = (role, html) => {
        const list = form.querySelector(`[data-role="${role}"]`);
        list.insertAdjacentHTML("beforeend", html);
        list.lastElementChild.querySelector("input").focus();
    };
    form.querySelector('[data-role="add-tier"]').addEventListener("click", () => add("tiers", tierRow()));
    form.querySelector('[data-role="add-group"]').addEventListener("click", () => add("groups", groupRow()));
    form.addEventListener("click", e => { const x = e.target.closest('[data-role="remove"]'); if (x) x.closest("[data-row]").remove(); });
    form.addEventListener("submit", async e => {
        e.preventDefault();
        setupError(form);
        const val = (row, k) => row.querySelector(`[data-f="${k}"]`).value;
        const priceTiers = [...form.querySelectorAll('[data-row="tier"]')].map(r => ({ minQty: Number(val(r, "qty")), price: Number(val(r, "price")) }));
        const groupPrices = {};
        for (const row of form.querySelectorAll('[data-row="group"]')) {
            const name = matchPriceGroup(val(row, "name"), [...new Set([...knownPriceGroups(), ...Object.keys(groupPrices)])]);
            if (!name) { setupError(form, "Enter a group name."); return; }
            if (groupPrices[name] !== undefined) { setupError(form, `${name} is listed twice.`); return; }
            groupPrices[name] = Number(val(row, "price"));
        }
        const tooHigh = [...priceTiers.map(t => [`The ${t.minQty}+ price`, t.price]), ...Object.entries(groupPrices).map(([g, p]) => [`The ${g} price`, p])]
            .find(([, price]) => price >= product.price && !product.hasVariants);
        if (tooHigh) { setupError(form, `${tooHigh[0]} isn't lower than the normal price of ${money(product.price)}, so it would never apply.`); return; }
        await submitSetup(form, () => apiJson(`/api/v1/products/${encodeURIComponent(product.sku)}`, { method: "PUT", body: JSON.stringify({ priceTiers, groupPrices }) }), "Prices saved.", done);
    });
}

/** Sends one change with the button disabled; shows a refusal in the form, or refreshes the catalog. */
async function submitSetup(form, send, message, done) {
    const buttons = [...form.querySelectorAll("button")].filter(b => !b.disabled);
    buttons.forEach(b => { b.disabled = true; });
    const res = await send();
    buttons.forEach(b => { b.disabled = false; });
    if (!res.ok) { setupError(form, res.data.error || "Could not save. Check the connection and try again."); return; }
    showToast(message, "success");
    await loadCatalog();
    done(res.data);
}

// =============================================================================
// Sizes and colours
// =============================================================================

const variantLabel = v => Object.values(v.options || {}).join(" / ");
const totalStock = p => Object.values(p.stockByBranch || { all: p.stock }).reduce((s, n) => s + n, 0);
const stockHere = p => p.stockByBranch ? (p.stockByBranch[currentBranch()] ?? 0) : p.stock;

function variantsFormHTML(product, variants) {
    const names = variants.length ? Object.keys(variants[0].options || {}) : ["Size", "Colour"];
    const field = i => `
        <div class="grid grid-cols-[130px_1fr] gap-2">
            <input maxlength="20" aria-label="Option ${i + 1} name" value="${escapeHTML(names[i] || "")}" placeholder="Option name" class="${INPUT}" data-f="name${i}">
            <input maxlength="500" aria-label="Option ${i + 1} values" placeholder="${i ? "e.g. Red, Blue (leave empty if not needed)" : "e.g. S, M, L, XL"}" class="${INPUT}" data-f="values${i}">
        </div>`;
    return `
        <section class="space-y-3">
            <h4 class="text-sm font-semibold">Sizes and colours</h4>
            ${variants.length ? `<table class="${TABLE}"><thead><tr><th class="${TH}">Option</th><th class="${TH}">SKU</th><th class="${TH} text-right">Price</th><th class="${TH} text-right">Stock</th><th class="${TH}"></th></tr></thead><tbody>
                ${variants.map(v => `<tr><td class="${TD}">${escapeHTML(variantLabel(v))}</td><td class="${TD} font-mono text-xs">${escapeHTML(v.sku)}</td><td class="${TD} text-right font-mono-price">${money(v.price)}</td><td class="${TD} text-right">${stockHere(v)}</td>
                    <td class="${TD} text-right"><button type="button" class="text-sm text-error hover:underline" data-remove-variant="${escapeHTML(v.sku)}">Remove</button></td></tr>`).join("")}</tbody></table>
                <p class="text-xs text-on-surface-variant">Change a size's price or stock with its own Edit button in the inventory list.</p>`
                : `<p class="text-sm text-on-surface-variant">Each size or colour gets its own SKU, price and stock. At the till, tapping the product asks which one.</p>`}
            <form class="space-y-3" data-role="variants">
                ${field(0)}${field(1)}
                <div data-role="rows"></div>
                ${ERROR_LINE}
                <div class="flex justify-end"><button class="${BTN_PRIMARY} disabled:opacity-50 disabled:cursor-not-allowed" data-role="save" disabled>Add</button></div>
            </form>
        </section>`;
}

function bindVariantsForm(body, product, variants, reopen) {
    const form = body.querySelector('[data-role="variants"]');
    const f = k => form.querySelector(`[data-f="${k}"]`);
    const rows = form.querySelector('[data-role="rows"]');
    const save = form.querySelector('[data-role="save"]');
    const list = text => { const seen = new Set(); return text.split(",").map(s => s.trim()).filter(s => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase())); };
    const key = o => Object.entries(o).map(([k, v]) => `${k}=${v}`.toLowerCase()).sort().join("|");
    const parentStock = totalStock(product);
    let sets = [];

    const draw = () => {
        // Keep typed prices and stock when another value is added.
        const typed = new Map(sets.map((s, i) => [key(s), [rows.querySelector(`[data-price="${i}"]`), rows.querySelector(`[data-stock="${i}"]`)].map(el => el && el.value)]));
        const axes = [0, 1].map(i => [f(`name${i}`).value.trim(), list(f(`values${i}`).value)]).filter(([, values]) => values.length);
        const existing = new Set(variants.map(v => key(v.options || {})));
        sets = axes.reduce((acc, [name, values]) => acc.flatMap(o => values.map(v => ({ ...o, [name]: v }))), [{}])
            .filter(o => Object.keys(o).length && !existing.has(key(o)));
        rows.innerHTML = sets.length ? `
            <table class="${TABLE}"><thead><tr><th class="${TH}">New option</th><th class="${TH} text-right">Price</th><th class="${TH} text-right">Stock now${multiBranch() ? ` at ${escapeHTML(branchName(currentBranch()))}` : ""}</th></tr></thead><tbody>
            ${sets.map((o, i) => { const [price, stock] = typed.get(key(o)) || []; const label = escapeHTML(Object.values(o).join(" / ")); return `<tr><td class="${TD}">${label}</td>
                <td class="${TD} text-right"><input type="number" min="0" step="0.01" required aria-label="Price for ${label}" value="${escapeHTML(String(price ?? product.price))}" class="${SMALL_INPUT} w-28 text-right" data-price="${i}"></td>
                <td class="${TD} text-right"><input type="number" min="0" step="1" required aria-label="Stock for ${label}" value="${escapeHTML(String(stock ?? 0))}" class="${SMALL_INPUT} w-24 text-right" data-stock="${i}"></td></tr>`; }).join("")}
            </tbody></table>
            ${parentStock > 0 ? `<label class="flex items-start gap-2 text-sm p-3 mt-3 rounded-md border border-outline-variant"><input type="checkbox" required class="mt-0.5" data-role="clear"><span>${escapeHTML(product.name)} has ${parentStock} in stock${multiBranch() ? " across all branches" : ""}. That will be set to zero, because stock is now kept on each size. Enter how many you have of each one above.</span></label>` : ""}` : "";
        save.disabled = !sets.length;
        save.textContent = sets.length ? `Add ${sets.length} option${sets.length === 1 ? "" : "s"}` : "Add";
    };
    form.querySelectorAll("[data-f]").forEach(el => el.addEventListener("input", draw));

    form.addEventListener("submit", async e => {
        e.preventDefault();
        setupError(form);
        if (!sets.length) return;
        const names = [0, 1].filter(i => list(f(`values${i}`).value).length).map(i => f(`name${i}`).value.trim());
        if (names.some(n => !n)) { setupError(form, "Give each option a name, like Size or Colour."); return; }
        if (new Set(names.map(n => n.toLowerCase())).size !== names.length) { setupError(form, "The two options need different names."); return; }
        if (names.some(n => ["sku", "price", "stock", "barcode"].includes(n.toLowerCase()))) { setupError(form, "Choose another option name: SKU, price, stock and barcode are already used."); return; }
        if (sets.length > 100) { setupError(form, `That makes ${sets.length} options. Add up to 100 at a time.`); return; }
        const options = sets.map((o, i) => ({ ...o, price: Number(rows.querySelector(`[data-price="${i}"]`).value), stock: Number(rows.querySelector(`[data-stock="${i}"]`).value) }));
        const clear = rows.querySelector('[data-role="clear"]');
        await submitSetup(form, () => apiJson(`/api/v1/products/${encodeURIComponent(product.sku)}/variants`, { method: "POST", body: JSON.stringify({ options, clearParentStock: Boolean(clear && clear.checked) }) }),
            `${options.length} option${options.length === 1 ? "" : "s"} added.`, reopen);
    });

    body.querySelectorAll("[data-remove-variant]").forEach(btn => btn.addEventListener("click", async () => {
        const v = variants.find(x => x.sku === btn.dataset.removeVariant);
        setupError(form);
        if (totalStock(v) > 0) { setupError(form, `${v.name} still has ${totalStock(v)} in stock. Set its stock to zero first, then remove it.`); return; }
        const bundle = serverProducts.find(p => p.bundle && p.bundle.some(part => part.sku === v.sku));
        if (bundle) { setupError(form, `${v.name} is part of ${bundle.name}. Take it out of that bundle first.`); return; }
        if (!confirm(`Remove ${v.name}? Past sales keep it, and adding the same option again brings it back.`)) return;
        await submitSetup(form, () => apiJson(`/api/v1/products/${encodeURIComponent(v.sku)}`, { method: "PUT", body: JSON.stringify({ active: false }) }), `${v.name} removed.`, reopen);
    }));
}

// =============================================================================
// Bundles
// =============================================================================

function partsEditorHTML() {
    const choices = serverProducts.filter(hasOwnStock);
    return `
        <div class="space-y-2">
            <div class="flex gap-2">
                <select class="${INPUT}" aria-label="Product to add" data-role="part">${choices.map(p => `<option value="${escapeHTML(p.sku)}">${escapeHTML(p.name)} · ${money(p.price)}</option>`).join("")}</select>
                <button type="button" class="${BTN_SECONDARY} whitespace-nowrap" data-role="add-part">Add item</button>
            </div>
            <div class="space-y-1" data-role="parts"></div>
        </div>`;
}

/** Keeps the list of parts in a form; returns a function that reads it. */
function bindPartsEditor(form, initial = []) {
    const parts = initial.map(p => ({ ...p }));
    const box = form.querySelector('[data-role="parts"]');
    const summary = () => {
        const worth = parts.reduce((s, part) => s + ((serverProducts.find(p => p.sku === part.sku) || {}).price || 0) * (part.qty || 0), 0);
        const el = box.querySelector('[data-role="worth"]');
        if (el) el.textContent = `Bought separately: ${money(worth)}`;
    };
    const draw = () => {
        box.innerHTML = parts.length ? parts.map((part, i) => {
            const name = (serverProducts.find(p => p.sku === part.sku) || {}).name || part.sku;
            return `<div class="flex items-center gap-2 text-sm"><input type="number" min="1" max="1000" step="1" required aria-label="Quantity of ${escapeHTML(name)}" value="${part.qty}" class="${SMALL_INPUT} w-20 text-right" data-part-qty="${i}"><span class="flex-1">× ${escapeHTML(name)}</span>${removeButton(`Remove ${name}`).replace('data-role="remove"', `data-part-remove="${i}"`)}</div>`;
        }).join("") + `<p class="text-xs text-on-surface-variant" data-role="worth"></p>` : `<p class="text-sm text-on-surface-variant">Nothing in this bundle yet.</p>`;
        summary();
        box.querySelectorAll("[data-part-qty]").forEach(el => el.addEventListener("input", () => { parts[el.dataset.partQty].qty = Number(el.value); summary(); }));
        box.querySelectorAll("[data-part-remove]").forEach(el => el.addEventListener("click", () => { parts.splice(Number(el.dataset.partRemove), 1); draw(); }));
    };
    form.querySelector('[data-role="add-part"]').addEventListener("click", () => {
        const sku = form.querySelector('[data-role="part"]').value;
        if (!sku) return;
        const have = parts.find(p => p.sku === sku);
        if (have) have.qty += 1; else parts.push({ sku, qty: 1 });
        draw();
    });
    draw();
    return () => parts;
}

function openNewBundle() {
    if (!needsServer("Bundles")) return;
    const { dialog, body } = commerceDialog("bundle-dialog", "New bundle", "max-w-xl");
    const categories = [...document.querySelectorAll("#add-product-category option")].map(o => o.value);
    body.innerHTML = `
        <form class="space-y-4" data-role="bundle">
            <p class="text-sm text-on-surface-variant">A bundle sells several items at one price. Its stock comes from the items inside it.</p>
            <label class="block text-sm">Name<input required maxlength="120" placeholder="e.g. Coffee gift set" class="${INPUT} mt-1" data-f="name"></label>
            <div class="grid grid-cols-3 gap-3">
                <label class="text-sm">SKU<input required maxlength="40" pattern="[A-Za-z0-9\\-]{2,40}" title="2 to 40 letters, digits or dashes" class="${INPUT} mt-1 font-mono uppercase" data-f="sku"></label>
                <label class="text-sm">Bundle price<input type="number" min="0" step="0.01" required class="${INPUT} mt-1 font-mono text-right" data-f="price"></label>
                <label class="text-sm">Category<select class="${INPUT} mt-1" data-f="category">${categories.map(c => `<option>${escapeHTML(c)}</option>`).join("")}</select></label>
            </div>
            ${partsEditorHTML()}
            ${ERROR_LINE}
            <div class="flex justify-end gap-2"><button type="button" class="${BTN_SECONDARY}" data-role="cancel">Cancel</button><button class="${BTN_PRIMARY}">Create bundle</button></div>
        </form>`;
    const form = body.querySelector("form");
    const parts = bindPartsEditor(form);
    const f = k => form.querySelector(`[data-f="${k}"]`);
    // Suggest a SKU from the name until someone types their own.
    let ownSku = false;
    f("sku").addEventListener("input", () => { ownSku = Boolean(f("sku").value); });
    f("name").addEventListener("input", () => { if (!ownSku) f("sku").value = f("name").value.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24); });
    form.querySelector('[data-role="cancel"]').addEventListener("click", () => dialog.close());
    form.addEventListener("submit", async e => {
        e.preventDefault();
        setupError(form);
        if (!parts().length) { setupError(form, "Add at least one item to the bundle."); return; }
        await submitSetup(form, () => apiJson("/api/v1/products", { method: "POST", body: JSON.stringify({ name: f("name").value.trim(), sku: f("sku").value.trim().toUpperCase(), price: Number(f("price").value), category: f("category").value, bundle: parts() }) }),
            "Bundle created.", () => dialog.close());
    });
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// The setup dialog for one product
// =============================================================================

function openProductSetup(sku) {
    if (!needsServer("Product setup")) return;
    const product = serverProducts.find(p => p.sku === sku);
    if (!product) return;
    const variants = serverProducts.filter(p => p.variantOf === sku);
    const { dialog, body } = commerceDialog("product-setup-dialog", product.name, "max-w-2xl");
    const parent = product.variantOf && serverProducts.find(p => p.sku === product.variantOf);
    body.innerHTML = `
        ${product.bundle ? `
        <form class="space-y-3" data-role="contents">
            <h4 class="text-sm font-semibold">What's in this bundle</h4>
            ${partsEditorHTML()}
            ${ERROR_LINE}
            <div class="flex justify-end"><button class="${BTN_PRIMARY}">Save contents</button></div>
        </form>` : product.variantOf ? `<p class="text-sm text-on-surface-variant">These prices apply to this option only. ${parent ? `To set them for every option, open ${escapeHTML(parent.name)}.` : ""}</p>`
        : variantsFormHTML(product, variants)}
        <div class="${product.variantOf ? "" : "border-t border-outline-variant pt-4"}">${pricingFormHTML(product, variants)}</div>`;
    const reopen = () => openProductSetup(sku);
    bindPricingForm(body.querySelector('[data-role="pricing"]'), product, reopen);
    if (product.bundle) {
        const form = body.querySelector('[data-role="contents"]');
        const parts = bindPartsEditor(form, product.bundle);
        form.addEventListener("submit", async e => {
            e.preventDefault();
            setupError(form);
            if (!parts().length) { setupError(form, "A bundle needs at least one item."); return; }
            await submitSetup(form, () => apiJson(`/api/v1/products/${encodeURIComponent(sku)}`, { method: "PUT", body: JSON.stringify({ bundle: parts() }) }), "Bundle contents saved.", reopen);
        });
    } else if (!product.variantOf) bindVariantsForm(body, product, variants, reopen);
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// Inventory list: setup button, labels, and no stock editing where there is none
// =============================================================================

const renderInventoryTableBase = renderInventoryTable;
renderInventoryTable = function () {
    renderInventoryTableBase();
    elements.inventoryTableBody.querySelectorAll(".edit-single-btn").forEach(btn => {
        const p = state.products.find(x => String(x.id) === btn.dataset.id);
        if (!p) return;
        const setup = document.createElement("button");
        setup.type = "button";
        setup.className = "block mx-auto mt-1 text-sm text-primary hover:underline whitespace-nowrap";
        setup.textContent = p.bundle ? "Contents & prices" : p.variantOf ? "Prices" : "Sizes & prices";
        setup.addEventListener("click", () => openProductSetup(p.sku));
        btn.after(setup);
        const count = state.products.filter(v => v.variantOf === p.sku).length;
        const note = p.bundle ? `Bundle of ${p.bundle.reduce((s, part) => s + part.qty, 0)} items` : p.hasVariants ? `${count} size${count === 1 ? "" : "s"} or colour${count === 1 ? "" : "s"}` : "";
        const name = btn.closest("tr").querySelector("td .font-bold");
        if (note && name) name.insertAdjacentHTML("afterend", `<div class="text-xs text-on-surface-variant">${escapeHTML(note)}</div>`);
        name && name.parentElement.classList.add("min-w-[130px]");
        // The edit form's stock box would be refused for these.
        btn.addEventListener("click", () => {
            const stock = document.getElementById("edit-product-stock");
            stock.disabled = !hasOwnStock(p);
            stock.title = p.bundle ? "Comes from the items in the bundle" : p.hasVariants ? "Kept on each size or colour" : "";
        });
    });
    state.products.filter(p => !hasOwnStock(p)).forEach(p => {
        const input = document.getElementById(`bulk-stock-${p.id}`);
        if (input) input.disabled = true;
    });
};

const saveBulkToServerBase = saveBulkToServer;
saveBulkToServer = function (changes) {
    const noStock = new Set(state.products.filter(p => !hasOwnStock(p)).map(p => p.sku));
    return saveBulkToServerBase(changes.map(c => noStock.has(c.sku) ? { sku: c.sku, price: c.price } : c));
};

window.addEventListener("DOMContentLoaded", () => {
    const add = document.getElementById("add-product-btn");
    if (!add) return;
    const btn = document.createElement("button");
    btn.id = "new-bundle-btn";
    btn.type = "button";
    btn.className = "px-6 py-2.5 bg-surface-container-high border border-outline-variant rounded-xl font-label-xl text-label-xl hover:bg-surface-container-highest transition-all flex items-center gap-2";
    btn.innerHTML = `<span class="material-symbols-outlined">package_2</span> New bundle`;
    btn.addEventListener("click", openNewBundle);
    add.before(btn);
    // Shown to the same people as Add Product.
    const sync = () => btn.classList.toggle("hidden", add.classList.contains("hidden"));
    new MutationObserver(sync).observe(add, { attributes: true, attributeFilter: ["class"] });
    sync();
});
