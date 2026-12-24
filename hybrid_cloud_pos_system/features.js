/*
 * OmniPOS multi-store and growth features: store code at sign-in, the register's branch,
 * sizes and colours, price breaks and group prices, M-Pesa prompts, the online orders queue,
 * branches and transfers, payment and website settings, reconciliation, the business
 * assistant, and an ESC/POS receipt printer with cash drawer. Loaded after retail.js.
 */
"use strict";

const STORE_CODE_KEY = "omnipos_store_code";
const BRANCH_KEY = "omnipos_branch_id";
const PRINTER_KEY = "omnipos_printer";

state.branches = [];

const storeCode = () => localStorage.getItem(STORE_CODE_KEY) || "";
/** The branch whose stock this register sells: the open shift's, else the one chosen on this register. */
const currentBranch = () => (state.currentShift && state.currentShift.branchId) || localStorage.getItem(BRANCH_KEY) || "MAIN";
const branchName = id => (state.branches.find(b => b.id === id) || {}).name || id;
const multiBranch = () => state.branches.length > 1;

// =============================================================================
// Requests: store code on sign-in, branch on shift open, customer on quotes
// =============================================================================

const apiJsonBase = apiJson;
apiJson = async function (path, options = {}) {
    const addToBody = extra => {
        let body = {};
        try { body = options.body ? JSON.parse(options.body) : {}; } catch { /* not JSON */ }
        options = { ...options, body: JSON.stringify({ ...extra, ...body }) };
    };
    if (path === "/api/v1/auth/login" && storeCode()) addToBody({ storeCode: storeCode() });
    // Stock changes and purchase orders belong to the branch whose stock is on screen.
    if (options.method && multiBranch() && /^\/api\/v1\/(products(\/bulk|\/[^/]+\/(adjust|variants))?|stock-counts|purchase-orders)$/.test(path)) addToBody({ branchId: currentBranch() });
    if (path === "/api/v1/shifts/open") addToBody({ branchId: localStorage.getItem(BRANCH_KEY) || undefined });
    if (path === "/api/v1/orders/quote" && state.currentCustomer && state.currentCustomer.serverId) addToBody({ customerId: state.currentCustomer.serverId });

    const res = await apiJsonBase(path, options);
    if (path === "/api/v1/auth/login" && !res.ok) {
        const code = res.data.code;
        if (code === "STORE_REQUIRED" || code === "STORE_NOT_FOUND") {
            showToast(code === "STORE_REQUIRED" ? "Enter your store code first." : "That store code was not found.", "error");
            askStoreCode();
        } else if (code === "STORE_UNAVAILABLE") {
            showToast(res.data.error || "This store can't trade right now. Contact your provider.", "error");
        }
    }
    return res;
};

// =============================================================================
// Store code on the lock screen
// =============================================================================

function renderStoreCodeLine() {
    const lock = document.getElementById("lock-dialog");
    if (!lock) return;
    let line = document.getElementById("lock-store-line");
    if (!line) {
        line = document.createElement("p");
        line.id = "lock-store-line";
        line.className = "text-xs opacity-75 -mt-4 mb-6";
        const hint = lock.querySelector("p.text-xs");
        if (hint) hint.after(line);
    }
    const code = storeCode();
    line.innerHTML = `${code ? `Store <span class="font-mono font-semibold">${escapeHTML(code)}</span>` : "No store code set"} · <button type="button" class="underline hover:text-primary">${code ? "Change" : "Set store code"}</button>`;
    line.querySelector("button").addEventListener("click", askStoreCode);
}

function askStoreCode() {
    const { dialog, body } = commerceDialog("store-code-dialog", "Store code", "max-w-sm");
    body.innerHTML = `
        <p class="text-sm text-on-surface-variant">Your provider gave you a store code when your account was set up. Each register needs it once.</p>
        <form class="space-y-3" data-role="form">
            <input required maxlength="20" autocomplete="off" class="${INPUT} font-mono uppercase tracking-widest text-center" data-role="code" value="${escapeHTML(storeCode())}" placeholder="e.g. CORNER">
            <div class="flex justify-end gap-2">
                <button type="button" class="${BTN_SECONDARY}" data-role="cancel">Cancel</button>
                <button type="submit" class="${BTN_PRIMARY}">Save</button>
            </div>
        </form>`;
    body.querySelector('[data-role="cancel"]').addEventListener("click", () => dialog.close());
    body.querySelector('[data-role="form"]').addEventListener("submit", e => {
        e.preventDefault();
        const code = body.querySelector('[data-role="code"]').value.trim().toUpperCase();
        if (code !== storeCode()) {
            // Offline sign-in caches belong to the previous store.
            localStorage.removeItem(OFFLINE_CREDS_KEY);
            localStorage.removeItem(BRANCH_KEY);
        }
        localStorage.setItem(STORE_CODE_KEY, code);
        dialog.close();
        renderStoreCodeLine();
        showToast(`Store code set to ${code}. Enter your PIN.`, "success");
    });
    if (!dialog.open) dialog.showModal();
    body.querySelector('[data-role="code"]').select();
}

// =============================================================================
// Store details, branches
// =============================================================================

const loadStoreBase = loadStore;
loadStore = async function () {
    await loadStoreBase();
    const res = await apiJsonBase("/api/v1/store");
    if (!res.ok) return;
    if (res.data.store.code && !storeCode()) { localStorage.setItem(STORE_CODE_KEY, res.data.store.code); renderStoreCodeLine(); }
    state.branches = res.data.branches || [];
    if (!state.branches.some(b => b.id === localStorage.getItem(BRANCH_KEY))) localStorage.removeItem(BRANCH_KEY);
    updateBranchBadge();
    loadCatalog();
};

function updateBranchBadge() {
    const badge = document.getElementById("shift-status-badge");
    if (!badge) return;
    let tag = document.getElementById("branch-badge");
    if (!multiBranch()) { if (tag) tag.remove(); return; }
    if (!tag) {
        tag = document.createElement("span");
        tag.id = "branch-badge";
        tag.className = "ml-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-surface-container-high text-on-surface-variant";
        badge.after(tag);
    }
    tag.textContent = branchName(currentBranch());
}

const refreshShiftBase = refreshShift;
refreshShift = async function () {
    await refreshShiftBase();
    if (state.currentShift && state.currentShift.branchId) localStorage.setItem(BRANCH_KEY, state.currentShift.branchId);
    updateBranchBadge();
};

const openShiftDialogBase = openShiftDialog;
openShiftDialog = async function () {
    await openShiftDialogBase();
    const form = document.querySelector('#shift-dialog [data-role="open"]');
    if (!form || !multiBranch() || form.querySelector('[data-role="branch"]')) return;
    const label = document.createElement("label");
    label.className = "flex-1 text-sm text-on-surface";
    label.innerHTML = `Branch <select class="${INPUT} mt-1" data-role="branch">${state.branches.map(b =>
        `<option value="${escapeHTML(b.id)}" ${b.id === currentBranch() ? "selected" : ""}>${escapeHTML(b.name)}</option>`).join("")}</select>`;
    form.prepend(label);
    const select = label.querySelector("select");
    localStorage.setItem(BRANCH_KEY, select.value);
    select.addEventListener("change", () => { localStorage.setItem(BRANCH_KEY, select.value); loadCatalog(); updateBranchBadge(); });
};

// =============================================================================
// Catalog: stock at this branch, sizes and colours, price rules
// =============================================================================

let serverProducts = [];
const applyServerProductsBase = applyServerProducts;
applyServerProducts = function (products) {
    serverProducts = products;
    const branch = currentBranch();
    const atBranch = p => (p.stockByBranch && p.stockByBranch[branch] !== undefined ? p.stockByBranch[branch] : p.stock);
    const stockOf = p => p.hasVariants
        ? products.filter(v => v.variantOf === p.sku).reduce((s, v) => s + Math.max(0, atBranch(v)), 0)
        : atBranch(p);
    applyServerProductsBase(products.map(p => ({ ...p, stock: stockOf(p) })));
    const bySku = new Map(products.map(p => [p.sku, p]));
    state.products.forEach(p => {
        const src = bySku.get(p.sku);
        if (!src) return;
        p.hasVariants = Boolean(src.hasVariants);
        p.variantOf = src.variantOf || null;
        p.options = src.options || null;
        p.bundle = src.bundle || null;
        p.priceTiers = src.priceTiers || [];
        p.groupPrices = src.groupPrices || {};
        p.basePrice = src.price;
    });
    saveStateToStorage(); // again, so a register restarted offline still knows sizes, bundles and price rules
    renderCatalog();
    renderCart();
    renderInventoryTable();
};

// Sizes and colours are sold from the parent's card; hide the separate variant cards.
const renderCatalogBase = renderCatalog;
renderCatalog = function () {
    const all = state.products;
    state.products = all.filter(p => !p.variantOf || state.searchQuery);
    try { renderCatalogBase(); } finally { state.products = all; }
};

const addToCartBase = addToCart;
addToCart = function (productId) {
    const product = state.products.find(p => p.id === productId);
    if (product && product.hasVariants) { openVariantPicker(product); return; }
    addToCartBase(productId);
};

function openVariantPicker(parent) {
    const variants = state.products.filter(p => p.variantOf === parent.sku);
    const { dialog, body } = commerceDialog("variant-dialog", parent.name, "max-w-md");
    body.innerHTML = variants.length ? `
        <p class="text-sm text-on-surface-variant">Choose one.</p>
        <div class="grid grid-cols-2 gap-2">${variants.map(v => `
            <button type="button" data-id="${escapeHTML(String(v.id))}" ${v.stock <= 0 ? "disabled" : ""}
                class="text-left p-3 rounded-md border border-outline-variant hover:border-primary disabled:opacity-50 disabled:cursor-not-allowed">
                <span class="block text-sm font-semibold text-on-surface">${escapeHTML(Object.values(v.options || {}).join(" / ") || v.name)}</span>
                <span class="block text-xs text-on-surface-variant">${money(v.price)} · ${v.stock > 0 ? `${v.stock} in stock` : "out of stock"}</span>
            </button>`).join("")}</div>`
        : `<p class="text-sm text-on-surface-variant">No sizes or colours have been set up for this product yet.</p>`;
    body.querySelectorAll("[data-id]").forEach(btn => btn.addEventListener("click", () => {
        const v = variants.find(x => String(x.id) === btn.dataset.id);
        dialog.close();
        if (v) addToCartBase(v.id);
    }));
    if (!dialog.open) dialog.showModal();
}

/** Same rule as the server: the lowest of list price, quantity break and the customer's group price. */
function effectivePrice(product, qty) {
    let unit = Number(product.basePrice ?? product.price);
    (product.priceTiers || []).forEach(t => { if (qty >= t.minQty && Number(t.price) < unit) unit = Number(t.price); });
    const group = state.currentCustomer && state.currentCustomer.group;
    if (group && product.groupPrices && product.groupPrices[group] !== undefined && Number(product.groupPrices[group]) < unit) unit = Number(product.groupPrices[group]);
    return unit;
}

function applyCartPrices() {
    state.cart.forEach(item => {
        const fresh = state.products.find(p => p.id === item.product.id) || item.product;
        const price = effectivePrice(fresh, item.quantity);
        if (item.product === fresh && price === fresh.price) return;
        item.product = { ...fresh, price };
    });
}

const renderCartBase = renderCart;
renderCart = function () {
    applyCartPrices();
    renderCartBase();
    // The label used to be fixed at 8.5%; show the store's actual rate.
    const label = document.querySelector('[data-t="taxLabel"]');
    const rate = state.settings.taxRate;
    if (label && typeof rate === "number") label.textContent = `${label.textContent.replace(/\s*\(.*\)\s*$/, "")} (${rate}%)`;
};
const getOrderTotalsBase = getOrderTotals;
getOrderTotals = function () { applyCartPrices(); return getOrderTotalsBase(); };

const setSaleCustomerBase = setSaleCustomer;
setSaleCustomer = function (c) {
    setSaleCustomerBase(c);
    if (c && state.currentCustomer) state.currentCustomer.group = c.group || null;
    if (typeof renderCart === "function") renderCart();
};

// =============================================================================
// M-Pesa prompt to the customer's phone
// =============================================================================

async function openMpesaPrompt() {
    if (!needsServer("M-Pesa")) return;
    if (!(await commerceBeforeCheckout())) return;
    const total = round2(getOrderTotals().total);
    const amount = Math.ceil(total);
    elements.paymentDialog.close();
    const { dialog, body } = commerceDialog("mpesa-dialog", `M-Pesa · ${money(amount)}`, "max-w-sm");
    let intentId = null;
    let timer = null;
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    dialog.addEventListener("close", () => {
        stop();
        if (intentId) apiJson(`/api/v1/payments/${intentId}/cancel`, { method: "POST" });
    }, { once: true });

    const askPhone = (message = "") => {
        body.innerHTML = `
            <p class="text-sm text-on-surface-variant">The customer gets a prompt on their phone and enters their M-Pesa PIN.${amount !== total ? ` M-Pesa takes whole amounts, so ${money(amount)} is requested.` : ""}</p>
            <form class="space-y-3" data-role="form">
                <input type="tel" required inputmode="tel" maxlength="16" placeholder="07XX XXX XXX" class="${INPUT} font-mono text-center text-lg" data-role="phone" value="${escapeHTML((state.currentCustomer && state.currentCustomer.phone) || "")}">
                <p class="text-sm text-error min-h-[1.25rem]">${escapeHTML(message)}</p>
                <div class="flex justify-between gap-2">
                    <button type="button" class="${BTN_SECONDARY}" data-role="back">Back</button>
                    <button type="submit" class="${BTN_PRIMARY}">Send prompt</button>
                </div>
            </form>`;
        body.querySelector('[data-role="back"]').addEventListener("click", () => { dialog.close(); openCheckoutFlowNow(); });
        body.querySelector('[data-role="form"]').addEventListener("submit", async e => {
            e.preventDefault();
            const btn = e.submitter;
            btn.disabled = true;
            const res = await apiJson("/api/v1/payments/mpesa", { method: "POST", body: JSON.stringify({ amount, phone: body.querySelector('[data-role="phone"]').value, registerId: REGISTER_ID }) });
            btn.disabled = false;
            if (!res.ok) { askPhone(res.data.error || "The prompt could not be sent."); return; }
            intentId = res.data.intent.id;
            waiting(res.data.intent);
        });
        body.querySelector('[data-role="phone"]').focus();
    };

    const waiting = intent => {
        body.innerHTML = `
            <div class="text-center space-y-2 py-2">
                <span class="material-symbols-outlined text-[40px] text-primary animate-pulse">phone_iphone</span>
                <p class="text-sm text-on-surface">Prompt sent to <span class="font-mono">${escapeHTML(intent.phone)}</span>.</p>
                <p class="text-sm text-on-surface-variant" data-role="status">Waiting for the customer to enter their PIN…</p>
            </div>
            <div class="flex justify-between gap-2">
                <button type="button" class="${BTN_SECONDARY}" data-role="cancel">Cancel</button>
                <button type="button" class="${BTN_SECONDARY}" data-role="check">Check now</button>
            </div>`;
        body.querySelector('[data-role="cancel"]').addEventListener("click", () => dialog.close());
        const check = async () => {
            const res = await apiJson(`/api/v1/payments/${intentId}`);
            if (!res.ok) return;
            const status = res.data.intent.status;
            if (status === "confirmed") { stop(); complete(res.data.intent); }
            else if (status !== "pending") {
                stop();
                intentId = null;
                askPhone(res.data.intent.description || `Payment ${status}. Try again or take another payment method.`);
            }
        };
        body.querySelector('[data-role="check"]').addEventListener("click", check);
        stop();
        timer = setInterval(check, 4000);
    };

    const complete = async intent => {
        body.innerHTML = `<p class="text-sm text-on-surface">Paid. M-Pesa receipt <span class="font-mono font-semibold">${escapeHTML(intent.receipt || intent.id)}</span>. Completing the sale…</p>`;
        state.tender = { payments: [{ method: "Mobile Money", amount: intent.amount, reference: intent.id }], layaway: false };
        const res = await apiJson("/api/v1/orders", { method: "POST", body: JSON.stringify(buildTransactionRecord(getOrderTotals())) });
        if (!res.ok) {
            state.tender = null;
            body.innerHTML = `<p class="text-sm text-error">${escapeHTML(res.data.error || "The server refused this sale.")}</p><p class="text-sm text-on-surface-variant">The money was received (${escapeHTML(intent.receipt || intent.id)}). A manager can see it under Back office → Reconciliation.</p>`;
            return;
        }
        intentId = null; // used by the sale: don't cancel it on close
        dialog.close();
        finalizeTransaction();
        state.tender = null;
    };

    askPhone();
    dialog.showModal();
}

/** M-Pesa for a gift card or repayment. Resolves to the confirmed payment's id, or null. */
function confirmMpesa(amount, phone = "") {
    return new Promise(resolve => {
        const { dialog, body } = commerceDialog("mpesa-confirm-dialog", `M-Pesa · ${money(Math.ceil(amount))}`, "max-w-sm");
        let id = null, timer = null, settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearInterval(timer);
            if (!value && id) apiJson(`/api/v1/payments/${id}/cancel`, { method: "POST" });
            if (dialog.open) dialog.close();
            resolve(value);
        };
        dialog.addEventListener("close", () => finish(null), { once: true });
        body.innerHTML = `
            <p class="text-sm text-on-surface-variant" data-role="status">The customer gets a prompt on their phone and enters their M-Pesa PIN.</p>
            <form class="space-y-3" data-role="form">
                <input type="tel" required inputmode="tel" maxlength="16" placeholder="07XX XXX XXX" value="${escapeHTML(phone)}" class="${INPUT} font-mono text-center text-lg" data-role="phone">
                <button class="${BTN_PRIMARY}">Send prompt</button>
            </form>`;
        const status = text => { body.querySelector('[data-role="status"]').textContent = text; };
        const form = body.querySelector('[data-role="form"]');
        form.addEventListener("submit", async e => {
            e.preventDefault();
            form.classList.add("hidden");
            const res = await apiJson("/api/v1/payments/mpesa", { method: "POST", body: JSON.stringify({ amount, phone: body.querySelector('[data-role="phone"]').value, registerId: REGISTER_ID }) });
            if (!res.ok) { form.classList.remove("hidden"); status(res.data.error || "The prompt could not be sent."); return; }
            id = res.data.intent.id;
            status("Prompt sent. Waiting for the customer to enter their PIN…");
            timer = setInterval(async () => {
                const r = await apiJson(`/api/v1/payments/${id}`);
                if (!r.ok || settled || r.data.intent.status === "pending") return;
                if (r.data.intent.status === "confirmed") { finish(id); return; }
                clearInterval(timer);
                id = null;
                form.classList.remove("hidden");
                status(r.data.intent.description || "The payment didn't go through. Try again.");
            }, 4000);
        });
        dialog.showModal();
    });
}

/**
 * Sends a payment taken outside a sale. M-Pesa is confirmed first when the store requires it;
 * card and QR payments, which nothing here can check, need a manager.
 */
async function takeOutsidePayment(path, payload, label, phone) {
    if (payload.method === "Mobile Money" && state.serverStore && state.serverStore.mpesaEnabled) {
        payload.reference = await confirmMpesa(payload.amount, phone);
        if (!payload.reference) return null;
    }
    return withApproval("Manager", label, token => apiJson(path, { method: "POST", body: JSON.stringify(payload), approvalToken: token }));
}

// =============================================================================
// Online orders queue
// =============================================================================

const ONLINE_STATUS = { awaiting_pickup: "To pick", ready: "Ready for collection", to_ship: "To ship", completed: "Completed", cancelled: "Cancelled" };

async function openOnlineOrders() {
    if (!needsServer("Online orders")) return;
    const { dialog, body } = commerceDialog("online-orders-dialog", "Online orders", "max-w-4xl");
    if (!dialog.open) dialog.showModal();
    body.innerHTML = `<p class="text-sm text-on-surface-variant">Loading…</p>`;
    const branch = multiBranch() ? currentBranch() : null;
    const res = await apiJson(`/api/v1/online-orders${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`);
    if (!res.ok) { body.innerHTML = `<p class="text-sm text-error">${escapeHTML(res.data.error || "Could not load online orders.")}</p>`; return; }
    const orders = res.data.orders;
    body.innerHTML = `
        <p class="text-sm text-on-surface-variant">Orders from your website${branch ? ` for ${escapeHTML(branchName(branch))}` : ""}. Stock is already set aside for them.</p>
        <table class="${TABLE}"><thead><tr>
            <th class="${TH}">Order</th><th class="${TH}">Customer</th><th class="${TH}">Items</th><th class="${TH} text-right">Total</th><th class="${TH}">Status</th><th class="${TH}"></th>
        </tr></thead><tbody>${orders.length ? orders.map(o => `
            <tr>
                <td class="${TD}"><span class="font-mono">${escapeHTML(o.receiptNo)}</span><br><span class="text-xs text-on-surface-variant">${escapeHTML(o.externalId || "")} · ${o.fulfilment === "ship" ? "Delivery" : "Pickup"}</span></td>
                <td class="${TD}">${escapeHTML(o.customer || "")}</td>
                <td class="${TD}">${o.items.map(i => `${i.qty} × ${escapeHTML(i.name)}`).join("<br>")}</td>
                <td class="${TD} text-right font-mono">${money(o.total)}${o.balanceDue > 0 ? `<br><span class="text-xs text-error">${money(o.balanceDue)} to pay</span>` : ""}</td>
                <td class="${TD}">${escapeHTML(ONLINE_STATUS[o.status] || o.status)}</td>
                <td class="${TD} text-right whitespace-nowrap">
                    ${o.status === "awaiting_pickup" ? `<button class="${BTN_SECONDARY} h-8" data-act="ready" data-id="${escapeHTML(o.receiptNo)}">Mark ready</button>` : ""}
                    ${o.status === "ready" && o.balanceDue > 0 ? `<button class="${BTN_SECONDARY} h-8" data-act="pay" data-id="${escapeHTML(o.receiptNo)}" data-due="${o.balanceDue}">Take payment</button>` : ""}
                    ${o.status === "ready" && o.balanceDue <= 0 ? `<button class="${BTN_PRIMARY} h-8" data-act="collect" data-id="${escapeHTML(o.receiptNo)}">Handed over</button>` : ""}
                    ${o.status === "to_ship" ? `<button class="${BTN_PRIMARY} h-8" data-act="ship" data-id="${escapeHTML(o.receiptNo)}">Shipped</button>` : ""}
                    <button class="h-8 px-2 text-sm text-error hover:underline" data-act="cancel" data-id="${escapeHTML(o.receiptNo)}">Cancel</button>
                </td>
            </tr>`).join("") : emptyRow(6, "No open online orders.")}</tbody></table>`;

    body.querySelectorAll("[data-act]").forEach(btn => btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        const act = btn.dataset.act;
        let res;
        if (act === "pay") {
            const method = prompt(`Take ${money(btn.dataset.due)} for ${id}. Type Cash or Card:`, "Cash");
            if (!method) return;
            res = await apiJson(`/api/v1/orders/${encodeURIComponent(id)}/payments`, { method: "POST", body: JSON.stringify({ registerId: REGISTER_ID, payments: [{ method: normalizePaymentMethod(method), amount: Number(btn.dataset.due) }] }) });
        } else if (act === "ship") {
            const tracking = prompt("Tracking number or courier (optional):", "") ?? null;
            if (tracking === null) return;
            res = await apiJson(`/api/v1/online-orders/${encodeURIComponent(id)}/ship`, { method: "POST", body: JSON.stringify({ tracking }) });
        } else if (act === "cancel") {
            const reason = prompt(`Why is ${id} being cancelled? Stock goes back on the shelf.`, "");
            if (!reason) return;
            res = await withApproval("Manager", `Cancelling online order ${id}`, token =>
                apiJson(`/api/v1/online-orders/${encodeURIComponent(id)}/cancel`, { method: "POST", body: JSON.stringify({ reason }), approvalToken: token }));
            if (!res) return;
        } else {
            res = await apiJson(`/api/v1/online-orders/${encodeURIComponent(id)}/${act}`, { method: "POST" });
        }
        if (!res.ok) { showToast(res.data.error || "Could not update the order.", "error"); return; }
        showToast({ ready: "Marked ready. Let the customer know.", collect: "Order handed over.", ship: "Marked as shipped.", cancel: "Order cancelled; stock put back.", pay: "Payment taken." }[act], "success");
        openOnlineOrders();
        refreshOnlineBadge();
    }));
}

async function refreshOnlineBadge() {
    const badge = document.getElementById("online-badge");
    if (!badge) return;
    if (!getApiToken() || !isOnline()) { badge.classList.add("hidden"); return; }
    const branch = multiBranch() ? currentBranch() : null;
    const res = await apiJson(`/api/v1/online-orders${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`);
    const count = res.ok ? res.data.orders.filter(o => o.status !== "ready").length : 0;
    badge.textContent = String(count);
    badge.classList.toggle("hidden", count === 0);
}

// =============================================================================
// Back office: branches, transfers, reconciliation, payments, website
// =============================================================================

BACKOFFICE_TABS.push(["branches", "Branches & transfers"], ["reconcile", "Reconciliation"]);
const ADMIN_TABS = [["payments", "M-Pesa"], ["website", "Website"]];

const openBackOfficeBase = openBackOffice;
openBackOffice = async function (tab = "alerts") {
    const extra = { branches: boBranches, reconcile: boReconcile, payments: boPayments, website: boWebsite };
    const tabs = hasRoleAtLeast("Admin") ? [...BACKOFFICE_TABS, ...ADMIN_TABS] : BACKOFFICE_TABS;
    if (!extra[tab]) {
        await openBackOfficeBase(tab);
    } else {
        if (!needsServer("The back office")) return;
        const { dialog, body } = commerceDialog("backoffice-dialog", "Back office", "max-w-5xl");
        body.innerHTML = `${tabsHTML(tabs, tab)}<div data-role="panel"><p class="text-sm text-on-surface-variant">Loading…</p></div>`;
        if (!dialog.open) dialog.showModal();
        await extra[tab](body.querySelector('[data-role="panel"]'));
    }
    // Re-draw the tab row so admin tabs show, and route every tab through here.
    const panel = document.querySelector("#backoffice-dialog [data-role='panel']");
    if (!panel || !panel.parentElement.querySelector("[data-tab]")) return;
    const body = panel.parentElement;
    const row = body.querySelector("[data-tab]").parentElement;
    row.outerHTML = tabsHTML(tabs, tab);
    body.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => openBackOffice(b.dataset.tab)));
};

async function boBranches(panel) {
    const [matrix, transfers] = await Promise.all([apiJson("/api/v1/stock-matrix"), apiJson("/api/v1/transfers")]);
    if (!matrix.ok) { panel.innerHTML = `<p class="text-sm text-error">${escapeHTML(matrix.data.error || "Could not load branches.")}</p>`; return; }
    const { branches, products } = matrix.data;
    const isAdmin = hasRoleAtLeast("Admin");
    const stocked = products.filter(p => !(serverProducts.find(s => s.sku === p.sku) || {}).hasVariants && !(serverProducts.find(s => s.sku === p.sku) || {}).bundle);
    panel.innerHTML = `
        <div class="flex flex-wrap items-end justify-between gap-3">
            <p class="text-sm text-on-surface-variant">${branches.length} branch${branches.length === 1 ? "" : "es"}: ${branches.map(b => `<span class="font-semibold text-on-surface">${escapeHTML(b.name)}</span> <span class="font-mono text-xs">${escapeHTML(b.id)}</span>`).join(" · ")}</p>
            ${isAdmin ? `<form class="flex gap-2" data-role="new-branch"><input required maxlength="80" placeholder="New branch name" class="${INPUT} w-48" data-role="name"><button class="${BTN_SECONDARY}">Add branch</button></form>` : ""}
        </div>
        ${branches.length > 1 ? `
        <div class="border border-outline-variant rounded-md p-3 space-y-2">
            <h4 class="text-sm font-semibold text-on-surface">Send stock to another branch</h4>
            <form class="grid grid-cols-[1fr_1fr_2fr_90px_auto] gap-2" data-role="transfer">
                <select class="${INPUT}" data-role="from">${branches.map(b => `<option value="${escapeHTML(b.id)}" ${b.id === currentBranch() ? "selected" : ""}>From ${escapeHTML(b.name)}</option>`).join("")}</select>
                <select class="${INPUT}" data-role="to">${branches.map(b => `<option value="${escapeHTML(b.id)}" ${b.id !== currentBranch() ? "selected" : ""}>To ${escapeHTML(b.name)}</option>`).join("")}</select>
                <select class="${INPUT}" data-role="sku">${stocked.map(p => `<option value="${escapeHTML(p.sku)}">${escapeHTML(p.name)} (${escapeHTML(p.sku)})</option>`).join("")}</select>
                <input type="number" min="1" step="1" value="1" required class="${INPUT} font-mono" data-role="qty">
                <button class="${BTN_PRIMARY}">Send</button>
            </form>
        </div>` : `<p class="text-sm text-on-surface-variant">Add a second branch to move stock between them.</p>`}
        <h4 class="text-sm font-semibold text-on-surface">Stock by branch</h4>
        <div class="max-h-72 overflow-auto"><table class="${TABLE}"><thead><tr><th class="${TH}">Product</th>${branches.map(b => `<th class="${TH} text-right">${escapeHTML(b.name)}</th>`).join("")}<th class="${TH} text-right">Total</th></tr></thead>
        <tbody>${stocked.map(p => `<tr><td class="${TD}">${escapeHTML(p.name)} <span class="text-xs text-on-surface-variant font-mono">${escapeHTML(p.sku)}</span></td>${branches.map(b =>
            `<td class="${TD} text-right font-mono ${p.byBranch[b.id] <= p.reorderLevel ? "text-error" : ""}">${p.byBranch[b.id]}</td>`).join("")}<td class="${TD} text-right font-mono">${p.total}</td></tr>`).join("")}</tbody></table></div>
        <h4 class="text-sm font-semibold text-on-surface">Transfers</h4>
        <table class="${TABLE}"><thead><tr><th class="${TH}">No.</th><th class="${TH}">Route</th><th class="${TH}">Items</th><th class="${TH}">Status</th><th class="${TH}"></th></tr></thead>
        <tbody>${transfers.ok && transfers.data.transfers.length ? transfers.data.transfers.slice(0, 30).map(t => `<tr>
            <td class="${TD} font-mono">${escapeHTML(t.transferNo)}</td>
            <td class="${TD}">${escapeHTML(branchName(t.from))} → ${escapeHTML(branchName(t.to))}</td>
            <td class="${TD}">${t.lines.map(l => `${l.qty} × ${escapeHTML(l.name)}`).join("<br>")}</td>
            <td class="${TD}">${escapeHTML({ in_transit: "On the way", received: "Received", cancelled: "Cancelled" }[t.status] || t.status)}</td>
            <td class="${TD} text-right whitespace-nowrap">${t.status === "in_transit" ? `<button class="${BTN_SECONDARY} h-8" data-tr="receive" data-id="${escapeHTML(t.id)}">Received</button> <button class="h-8 px-2 text-sm text-error hover:underline" data-tr="cancel" data-id="${escapeHTML(t.id)}">Cancel</button>` : ""}</td>
        </tr>`).join("") : emptyRow(5, "No transfers yet.")}</tbody></table>`;

    const newBranch = panel.querySelector('[data-role="new-branch"]');
    if (newBranch) newBranch.addEventListener("submit", async e => {
        e.preventDefault();
        const res = await apiJson("/api/v1/branches", { method: "POST", body: JSON.stringify({ name: newBranch.querySelector('[data-role="name"]').value.trim() }) });
        if (!res.ok) { showToast(res.data.error || "Could not add the branch.", "error"); return; }
        showToast(`Branch ${res.data.branch.name} added.`, "success");
        await loadStore();
        openBackOffice("branches");
    });
    const transfer = panel.querySelector('[data-role="transfer"]');
    if (transfer) transfer.addEventListener("submit", async e => {
        e.preventDefault();
        const v = r => transfer.querySelector(`[data-role="${r}"]`).value;
        const res = await apiJson("/api/v1/transfers", { method: "POST", body: JSON.stringify({ from: v("from"), to: v("to"), lines: [{ sku: v("sku"), qty: Number(v("qty")) }] }) });
        if (!res.ok) { showToast(res.data.error || "Could not send the stock.", "error"); return; }
        showToast(`${res.data.transfer.transferNo} is on the way.`, "success");
        openBackOffice("branches");
    });
    panel.querySelectorAll("[data-tr]").forEach(btn => btn.addEventListener("click", async () => {
        const res = await apiJson(`/api/v1/transfers/${encodeURIComponent(btn.dataset.id)}/${btn.dataset.tr}`, { method: "POST" });
        if (!res.ok) { showToast(res.data.error || "Could not update the transfer.", "error"); return; }
        showToast(btn.dataset.tr === "receive" ? "Stock received." : "Transfer cancelled; stock returned.", "success");
        openBackOffice("branches");
    }));
}

async function boReconcile(panel) {
    const from = todayISO().slice(0, 8) + "01";
    const draw = async (f, t) => {
        const res = await apiJson(`/api/v1/reports/reconciliation?from=${f}&to=${t}`);
        if (!res.ok) { panel.innerHTML = `<p class="text-sm text-error">${escapeHTML(res.data.error || "Could not load.")}</p>`; return; }
        const r = res.data.reconciliation;
        const m = r.mpesa;
        panel.innerHTML = `
            <form class="flex gap-2 items-end" data-role="range">
                <label class="text-sm">From <input type="date" class="${INPUT} mt-1" data-role="from" value="${f}"></label>
                <label class="text-sm">To <input type="date" class="${INPUT} mt-1" data-role="to" value="${t}"></label>
                <button class="${BTN_SECONDARY}">Show</button>
            </form>
            <div class="grid grid-cols-2 gap-6">
                <div><h4 class="text-sm font-semibold text-on-surface mb-1">Takings by method</h4>
                    ${Object.entries(r.recordedByMethod).map(([k, v]) => statRow(k, money(v))).join("") || `<p class="text-sm text-on-surface-variant">No sales in this period.</p>`}
                    ${Object.keys(r.refundsByMethod).length ? `<h4 class="text-sm font-semibold text-on-surface mt-3 mb-1">Refunds</h4>${Object.entries(r.refundsByMethod).map(([k, v]) => statRow(k, `−${money(v)}`)).join("")}` : ""}
                </div>
                <div><h4 class="text-sm font-semibold text-on-surface mb-1">M-Pesa against the statement</h4>
                    ${statRow("Confirmed by Safaricom", `${m.confirmedCount} · ${money(m.confirmedTotal)}`)}
                    ${statRow("Matched to sales", money(m.matchedTotal))}
                    ${statRow("Received but no sale", money(m.receivedWithoutSale.reduce((s, x) => s + x.amount, 0)), m.receivedWithoutSale.length > 0)}
                    ${statRow("Sales without confirmation", String(m.salesWithoutConfirmation.length), m.salesWithoutConfirmation.length > 0)}
                </div>
            </div>
            ${m.receivedWithoutSale.length ? `<h4 class="text-sm font-semibold text-on-surface">Money received with no sale: follow up</h4>
                <table class="${TABLE}"><tbody>${m.receivedWithoutSale.map(x => `<tr><td class="${TD} font-mono">${escapeHTML(x.receipt || x.id)}</td><td class="${TD}">${new Date(x.at).toLocaleString()}</td><td class="${TD}">${escapeHTML(x.registerId || "")}</td><td class="${TD} text-right font-mono">${money(x.amount)}</td></tr>`).join("")}</tbody></table>` : ""}
            ${m.salesWithoutConfirmation.length ? `<h4 class="text-sm font-semibold text-on-surface">Mobile money sales with no Safaricom confirmation: check the statement</h4>
                <table class="${TABLE}"><tbody>${m.salesWithoutConfirmation.map(x => `<tr><td class="${TD} font-mono">${escapeHTML(x.receiptNo)}</td><td class="${TD}">${new Date(x.at).toLocaleString()}</td><td class="${TD}">${escapeHTML(x.reference || "")}</td><td class="${TD} text-right font-mono">${money(x.amount)}</td></tr>`).join("")}</tbody></table>` : ""}`;
        panel.querySelector('[data-role="range"]').addEventListener("submit", e => {
            e.preventDefault();
            draw(panel.querySelector('[data-role="from"]').value, panel.querySelector('[data-role="to"]').value);
        });
    };
    await draw(from, todayISO());
}

async function boPayments(panel) {
    const res = await apiJson("/api/v1/payments/settings");
    if (!res.ok) { panel.innerHTML = `<p class="text-sm text-error">${escapeHTML(res.data.error || "Could not load.")}</p>`; return; }
    const m = res.data.settings.mpesa;
    const secret = (key, label) => `<label class="text-sm">${label}<input type="password" autocomplete="off" class="${INPUT} mt-1 font-mono" data-k="${key}" placeholder="${m[`${key}Set`] ? "Saved. Leave blank to keep" : ""}"></label>`;
    panel.innerHTML = `
        <p class="text-sm text-on-surface-variant">Connect your Safaricom Daraja app so the till sends a payment prompt to the customer's phone and the sale only completes once Safaricom confirms it. Keys are stored encrypted and never shown again.</p>
        ${res.data.callbackUrlBase ? "" : `<p class="text-sm text-error">The server has no public web address (OMNIPOS_PUBLIC_URL), so Safaricom can't send confirmations. Payments will be confirmed by status checks instead, which is slower.</p>`}
        <form class="grid grid-cols-2 gap-3" data-role="form">
            <label class="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" data-k="enabled" ${m.enabled ? "checked" : ""}> Use M-Pesa prompts at the till</label>
            <label class="text-sm">Environment<select class="${INPUT} mt-1" data-k="environment"><option value="sandbox" ${m.environment === "sandbox" ? "selected" : ""}>Sandbox (testing)</option><option value="production" ${m.environment === "production" ? "selected" : ""}>Live</option></select></label>
            <label class="text-sm">Account type<select class="${INPUT} mt-1" data-k="type"><option value="paybill" ${m.type === "paybill" ? "selected" : ""}>Paybill</option><option value="till" ${m.type === "till" ? "selected" : ""}>Buy Goods (till)</option></select></label>
            <label class="text-sm">Business shortcode<input class="${INPUT} mt-1 font-mono" data-k="shortcode" value="${escapeHTML(m.shortcode || "")}"></label>
            <label class="text-sm">Till number (Buy Goods only)<input class="${INPUT} mt-1 font-mono" data-k="till" value="${escapeHTML(m.till || "")}"></label>
            ${secret("consumerKey", "Consumer key")}${secret("consumerSecret", "Consumer secret")}
            ${secret("passkey", "Passkey")}
            <label class="flex items-center gap-2 text-sm mt-6"><input type="checkbox" data-k="requireConfirmation" ${m.requireConfirmation !== false ? "checked" : ""}> Refuse mobile money sales Safaricom hasn't confirmed</label>
            <div class="col-span-2 flex justify-end"><button class="${BTN_PRIMARY}">Save</button></div>
        </form>`;
    const form = panel.querySelector('[data-role="form"]');
    form.addEventListener("submit", async e => {
        e.preventDefault();
        const mpesa = {};
        form.querySelectorAll("[data-k]").forEach(el => {
            const k = el.dataset.k;
            if (el.type === "checkbox") mpesa[k] = el.checked;
            else if (el.type === "password") { if (el.value.trim()) mpesa[k] = el.value.trim(); }
            else mpesa[k] = el.value.trim();
        });
        const saved = await apiJson("/api/v1/payments/settings", { method: "PUT", body: JSON.stringify({ mpesa }) });
        if (!saved.ok) { showToast(saved.data.error || "Could not save.", "error"); return; }
        showToast("M-Pesa settings saved.", "success");
        await loadStore();
        boPayments(panel);
    });
}

async function boWebsite(panel) {
    const [keys, settings] = await Promise.all([apiJson("/api/v1/api-keys"), apiJson("/api/v1/online/settings")]);
    if (!keys.ok) { panel.innerHTML = `<p class="text-sm text-error">${escapeHTML(keys.data.error || "Could not load.")}</p>`; return; }
    const s = settings.data.settings || {};
    panel.innerHTML = `
        <p class="text-sm text-on-surface-variant">Let your online shop read your catalog and stock and send orders here for pickup or delivery. Give your web developer an API key and these addresses: <span class="font-mono text-xs">GET /api/v1/online/catalog</span>, <span class="font-mono text-xs">POST /api/v1/online/orders</span>.</p>
        <div data-role="new-key"></div>
        <div class="flex items-center justify-between"><h4 class="text-sm font-semibold text-on-surface">API keys</h4>
            <form class="flex gap-2" data-role="create"><input required maxlength="60" placeholder="Name, e.g. Shop website" class="${INPUT} w-56" data-role="name"><button class="${BTN_SECONDARY}">Create key</button></form></div>
        <table class="${TABLE}"><thead><tr><th class="${TH}">Name</th><th class="${TH}">Key</th><th class="${TH}">Last used</th><th class="${TH}"></th></tr></thead>
        <tbody>${keys.data.keys.length ? keys.data.keys.map(k => `<tr class="${k.active ? "" : "opacity-50"}">
            <td class="${TD}">${escapeHTML(k.name)}</td><td class="${TD} font-mono text-xs">${escapeHTML(k.prefix)}</td>
            <td class="${TD}">${k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "Never"}</td>
            <td class="${TD} text-right">${k.active ? `<button class="h-8 px-2 text-sm text-error hover:underline" data-revoke="${escapeHTML(k.id)}">Revoke</button>` : "Revoked"}</td></tr>`).join("") : emptyRow(4, "No keys yet.")}</tbody></table>
        <h4 class="text-sm font-semibold text-on-surface">Stock updates to your website</h4>
        <form class="flex gap-2 items-end" data-role="hook">
            <label class="flex-1 text-sm">Webhook address (https)<input type="url" class="${INPUT} mt-1 font-mono" data-role="url" value="${escapeHTML(s.webhookUrl || "")}" placeholder="https://yourshop.example/omnipos/stock"></label>
            <button class="${BTN_SECONDARY}">Save</button>
        </form>
        <p class="text-xs text-on-surface-variant">Each update is signed with a secret in the X-OmniPOS-Signature header (HMAC-SHA256)${s.webhookSecretSet ? ". The secret is set; saving a new address shows a new one" : ""}.</p>`;

    panel.querySelector('[data-role="create"]').addEventListener("submit", async e => {
        e.preventDefault();
        const res = await apiJson("/api/v1/api-keys", { method: "POST", body: JSON.stringify({ name: e.target.querySelector('[data-role="name"]').value.trim() }) });
        if (!res.ok) { showToast(res.data.error || "Could not create the key.", "error"); return; }
        await boWebsite(panel);
        panel.querySelector('[data-role="new-key"]').innerHTML = `<div class="p-3 rounded-md bg-primary-container text-on-primary-container text-sm">Copy this key now; it won't be shown again:<br><span class="font-mono break-all select-all">${escapeHTML(res.data.key.key)}</span></div>`;
    });
    panel.querySelectorAll("[data-revoke]").forEach(btn => btn.addEventListener("click", async () => {
        if (!confirm("Revoke this key? The website using it stops working until it gets a new one.")) return;
        const res = await apiJson(`/api/v1/api-keys/${encodeURIComponent(btn.dataset.revoke)}/revoke`, { method: "POST" });
        if (!res.ok) { showToast(res.data.error || "Could not revoke.", "error"); return; }
        boWebsite(panel);
    }));
    panel.querySelector('[data-role="hook"]').addEventListener("submit", async e => {
        e.preventDefault();
        const res = await apiJson("/api/v1/online/settings", { method: "PUT", body: JSON.stringify({ webhookUrl: e.target.querySelector('[data-role="url"]').value.trim() }) });
        if (!res.ok) { showToast(res.data.error || "Could not save.", "error"); return; }
        await boWebsite(panel);
        if (res.data.settings.webhookSecret) {
            panel.querySelector('[data-role="new-key"]').innerHTML = `<div class="p-3 rounded-md bg-primary-container text-on-primary-container text-sm">Webhook secret (give it to your developer; it won't be shown again):<br><span class="font-mono break-all select-all">${escapeHTML(res.data.settings.webhookSecret)}</span></div>`;
        } else showToast("Saved.", "success");
    });
}

// =============================================================================
// Ask about the business (AI assistant)
// =============================================================================

function openAssistant() {
    if (!needsServer("The assistant")) return;
    const { dialog, body } = commerceDialog("assistant-dialog", "Ask about your business", "max-w-xl");
    const examples = ["How did this week compare with last week?", "What should I reorder before the weekend?", "Which products are slow movers?"];
    body.innerHTML = `
        <p class="text-sm text-on-surface-variant">Answers come from your own sales, stock and alerts. Customer names and phone numbers are not sent.</p>
        <div class="flex flex-wrap gap-2">${examples.map(q => `<button type="button" class="h-8 px-3 rounded-full border border-outline-variant text-xs hover:border-primary" data-q="${escapeHTML(q)}">${escapeHTML(q)}</button>`).join("")}</div>
        <form class="flex gap-2" data-role="form"><input required maxlength="500" class="${INPUT}" data-role="q" placeholder="Ask a question"><button class="${BTN_PRIMARY}">Ask</button></form>
        <div data-role="answer" class="text-sm text-on-surface whitespace-pre-wrap min-h-[3rem]"></div>`;
    const answer = body.querySelector('[data-role="answer"]');
    const ask = async q => {
        answer.textContent = "Thinking…";
        const res = await apiJson("/api/v1/assistant", { method: "POST", body: JSON.stringify({ question: q, branchId: multiBranch() ? currentBranch() : undefined }) });
        answer.textContent = res.ok ? res.data.answer : (res.data.error || "No answer.");
    };
    body.querySelectorAll("[data-q]").forEach(b => b.addEventListener("click", () => { body.querySelector('[data-role="q"]').value = b.dataset.q; ask(b.dataset.q); }));
    body.querySelector('[data-role="form"]').addEventListener("submit", e => { e.preventDefault(); ask(body.querySelector('[data-role="q"]').value.trim()); });
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// Receipt printer (ESC/POS over USB/serial) and cash drawer
// =============================================================================

const printer = {
    port: null,
    settings: (() => { try { return { width: 42, autoPrint: true, drawer: true, ...JSON.parse(localStorage.getItem(PRINTER_KEY) || "{}") }; } catch { return { width: 42, autoPrint: true, drawer: true }; } })(),
    save() { localStorage.setItem(PRINTER_KEY, JSON.stringify(this.settings)); },
    supported: () => "serial" in navigator,
    async reconnect() {
        if (!this.supported() || this.port) return;
        const [port] = await navigator.serial.getPorts();
        if (port) await this.open(port).catch(() => {});
    },
    async open(port) {
        await port.open({ baudRate: 9600 });
        this.port = port;
    },
    async write(bytes) {
        if (!this.port || !this.port.writable) throw new Error("Printer not connected");
        const writer = this.port.writable.getWriter();
        try { await writer.write(bytes); } finally { writer.releaseLock(); }
    }
};

const ESC = 0x1b, GS = 0x1d;
function escposReceipt(tx, { kick }) {
    const width = printer.settings.width;
    const store = state.serverStore || {};
    const out = [ESC, 0x40]; // initialise
    const text = s => { for (const ch of String(s).normalize("NFKD").replace(/[^\x20-\x7e\n]/g, "")) out.push(ch.charCodeAt(0)); };
    const line = (s = "") => text(`${s}\n`);
    const cols = (l, r) => { l = String(l); r = String(r); line(l.slice(0, Math.max(1, width - r.length - 1)).padEnd(width - r.length) + r); };
    const align = n => out.push(ESC, 0x61, n);
    const bold = on => out.push(ESC, 0x45, on ? 1 : 0);
    const amt = n => (Number(n) || 0).toFixed(2);

    align(1); bold(true); line(store.name || "Receipt"); bold(false);
    if (store.address) line(store.address);
    if (store.taxId) line(`Tax ID ${store.taxId}`);
    line(tx.receiptNo ? `Receipt ${tx.receiptNo}` : `Sale ${tx.txId}`);
    line(new Date(tx.soldAt || Date.now()).toLocaleString());
    align(0); line("-".repeat(width));
    tx.items.forEach(i => { cols(`${i.qty} x ${i.name}`, amt(i.price * i.qty)); });
    line("-".repeat(width));
    cols("Subtotal", amt(tx.subtotal));
    if (tx.discount) cols("Discount", `-${amt(tx.discount)}`);
    cols("Tax", amt(tx.tax));
    bold(true); cols("TOTAL", amt(tx.total)); bold(false);
    (tx.paymentDetails || []).forEach(p => cols(p.method, amt(p.amount)));
    line();
    align(1); if (store.receiptFooter) line(store.receiptFooter);
    out.push(0x0a, 0x0a, 0x0a, GS, 0x56, 0x42, 0x00); // feed and cut
    if (kick) out.push(ESC, 0x70, 0x00, 0x19, 0xfa); // open drawer on pin 2
    return new Uint8Array(out);
}

async function printReceiptToDevice(tx, { manual = false } = {}) {
    if (!printer.port) { if (manual) showToast("Connect the receipt printer first (menu → Receipt printer).", "warning"); return; }
    const kick = printer.settings.drawer && (tx.paymentDetails || []).some(p => normalizePaymentMethod(p.method) === "Cash");
    try { await printer.write(escposReceipt(tx, { kick })); }
    catch (err) { showToast(`Printer: ${err.message}`, "error"); }
}

const renderReceiptFeatureBase = renderReceipt;
renderReceipt = function (tx) {
    renderReceiptFeatureBase(tx);
    if (printer.settings.autoPrint) printReceiptToDevice(tx);
};

function openPrinterSettings() {
    const { dialog, body } = commerceDialog("printer-dialog", "Receipt printer & cash drawer", "max-w-md");
    const draw = () => {
        const s = printer.settings;
        body.innerHTML = printer.supported() ? `
            <p class="text-sm text-on-surface-variant">Works with ESC/POS thermal printers (Epson, Xprinter and most others) on USB or serial, in Chrome or Edge. A cash drawer plugged into the printer opens on cash sales.</p>
            <p class="text-sm">Status: <span class="font-semibold ${printer.port ? "text-primary" : "text-on-surface-variant"}">${printer.port ? "Connected" : "Not connected"}</span></p>
            <div class="flex flex-wrap gap-2">
                <button type="button" class="${BTN_PRIMARY}" data-role="connect">${printer.port ? "Choose another printer" : "Connect printer"}</button>
                <button type="button" class="${BTN_SECONDARY}" data-role="test" ${printer.port ? "" : "disabled"}>Test print</button>
                <button type="button" class="${BTN_SECONDARY}" data-role="drawer" ${printer.port ? "" : "disabled"}>Open drawer</button>
            </div>
            <label class="text-sm block">Paper width<select class="${INPUT} mt-1" data-role="width"><option value="42" ${s.width === 42 ? "selected" : ""}>80 mm</option><option value="32" ${s.width === 32 ? "selected" : ""}>58 mm</option></select></label>
            <label class="flex items-center gap-2 text-sm"><input type="checkbox" data-role="auto" ${s.autoPrint ? "checked" : ""}> Print every receipt automatically</label>
            <label class="flex items-center gap-2 text-sm"><input type="checkbox" data-role="kick" ${s.drawer ? "checked" : ""}> Open the cash drawer on cash sales</label>`
            : `<p class="text-sm text-on-surface-variant">This browser can't talk to USB printers. Use Chrome or Edge on a computer, or print receipts with the normal Print button.</p>`;
        if (!printer.supported()) return;
        body.querySelector('[data-role="connect"]').addEventListener("click", async () => {
            try {
                const port = await navigator.serial.requestPort();
                if (printer.port) await printer.port.close().catch(() => {});
                printer.port = null;
                await printer.open(port);
                showToast("Printer connected.", "success");
            } catch (err) { if (err.name !== "NotFoundError") showToast(`Could not connect: ${err.message}`, "error"); }
            draw();
        });
        body.querySelector('[data-role="test"]').addEventListener("click", () => printReceiptToDevice({
            txId: "TEST", soldAt: new Date().toISOString(), items: [{ qty: 1, name: "Test line", price: 1 }], subtotal: 1, tax: 0, total: 1, paymentDetails: []
        }, { manual: true }));
        body.querySelector('[data-role="drawer"]').addEventListener("click", () => printer.write(new Uint8Array([ESC, 0x70, 0x00, 0x19, 0xfa])).catch(err => showToast(err.message, "error")));
        body.querySelector('[data-role="width"]').addEventListener("change", e => { s.width = Number(e.target.value); printer.save(); });
        body.querySelector('[data-role="auto"]').addEventListener("change", e => { s.autoPrint = e.target.checked; printer.save(); });
        body.querySelector('[data-role="kick"]').addEventListener("change", e => { s.drawer = e.target.checked; printer.save(); });
    };
    draw();
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// Menu buttons and wiring
// =============================================================================

function addMenuButton(id, icon, label, onClick, { after = "backoffice-btn", badge = null, hidden = false } = {}) {
    const anchor = document.getElementById(after);
    if (!anchor || document.getElementById(id)) return;
    const btn = document.createElement("button");
    btn.id = id;
    btn.className = `w-full flex items-center gap-4 py-3 text-on-surface hover:text-primary transition-colors text-left${hidden ? " hidden" : ""}`;
    btn.innerHTML = `<span class="material-symbols-outlined">${icon}</span><span class="font-label-md text-label-md">${escapeHTML(label)}</span>${badge ? `<span id="${badge}" class="hidden text-[10px] font-semibold px-1.5 py-0.5 rounded bg-primary text-on-primary"></span>` : ""}`;
    btn.addEventListener("click", onClick);
    anchor.after(btn);
}

function updateFeatureVisibility() {
    const signedIn = Boolean(getApiToken());
    const show = (id, on) => { const el = document.getElementById(id); if (el) el.classList.toggle("hidden", !on); };
    show("online-orders-btn", signedIn);
    show("assistant-btn", signedIn && hasRoleAtLeast("Manager"));
    refreshOnlineBadge();
}

const applySignedInUserFeatures = applySignedInUser;
applySignedInUser = function (...args) { applySignedInUserFeatures(...args); updateFeatureVisibility(); };
const endSessionFeatures = endSession;
endSession = function () { endSessionFeatures(); updateFeatureVisibility(); renderStoreCodeLine(); };

const connectEventsBase = connectEvents;
connectEvents = async function () {
    await connectEventsBase();
    if (!eventSource) return;
    eventSource.addEventListener("ONLINE_ORDER", () => {
        showToast("New online order. Open Online orders to pick it.", "info");
        refreshOnlineBadge();
    });
};

window.addEventListener("DOMContentLoaded", () => {
    renderStoreCodeLine();
    addMenuButton("printer-btn", "print", "Receipt printer", openPrinterSettings);
    addMenuButton("assistant-btn", "insights", "Ask about the business", openAssistant, { hidden: true });
    addMenuButton("online-orders-btn", "local_shipping", "Online orders", openOnlineOrders, { badge: "online-badge", hidden: true });
    updateFeatureVisibility();
    printer.reconnect();

    // When M-Pesa is set up, the Mobile Money button sends a prompt instead of recording a typed reference.
    const mobile = document.getElementById("pm-mobile");
    if (mobile) mobile.addEventListener("click", e => {
        if (!getApiToken() || !isOnline() || !(state.serverStore && state.serverStore.mpesaEnabled)) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        openMpesaPrompt();
    }, true);

    // A print button on the receipt for the thermal printer.
    const print = document.getElementById("receipt-new-sale-btn");
    if (print && !document.getElementById("receipt-device-print-btn")) {
        const btn = document.createElement("button");
        btn.id = "receipt-device-print-btn";
        btn.type = "button";
        btn.className = "h-12 px-4 border border-outline-variant rounded-xl text-sm font-semibold hover:bg-surface-container flex items-center gap-2";
        btn.innerHTML = `<span class="material-symbols-outlined">receipt_long</span> Printer`;
        btn.addEventListener("click", () => lastReceipt ? printReceiptToDevice(lastReceipt, { manual: true }) : null);
        print.before(btn);
    }
    setInterval(refreshOnlineBadge, 60 * 1000);
});
