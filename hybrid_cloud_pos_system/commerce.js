/*
 * OmniPOS commercial features. Loaded after the main register script and uses its globals
 * (state, elements, apiFetch, escapeHTML, fmt, showToast, ...).
 *
 * The server is the authority for staff, prices, promotions, shifts, refunds and reports.
 * The register keeps working offline: sales queue locally and staff who signed in on this
 * register before can unlock it with a locally cached, PBKDF2-hashed PIN.
 */
"use strict";

const REGISTER_ID = localStorage.getItem("omnipos_register_id") || "REG-01";
const OFFLINE_CREDS_KEY = "omnipos_offline_creds";
const OFFLINE_LOCK_KEY = "omnipos_offline_lock";
const ROLE_RANK = { Cashier: 1, Manager: 2, Admin: 3, Administrator: 3 };

state.currentShift = null;
state.serverStore = null;

// =============================================================================
// Small helpers
// =============================================================================

function isOnline() {
    return state.networkStatus !== "offline";
}

function hasRoleAtLeast(role) {
    const current = (state.settings.userProfile || {}).role;
    return (ROLE_RANK[current] || 0) >= (ROLE_RANK[role] || 99);
}

/** fetch wrapper: always resolves to { ok, status, data }. status 0 means the server was unreachable. */
function apiJson(path, options = {}) {
    const { approvalToken, ...rest } = options;
    const headers = { ...(rest.headers || {}) };
    if (approvalToken) headers["X-Approval-Token"] = approvalToken;
    return apiFetch(path, { ...rest, headers })
        .then(res => res.json().catch(() => ({})).then(data => {
            if (res.status === 401 && data.code === "AUTH_REQUIRED" && path !== "/api/v1/auth/login") handleSessionExpired();
            return { ok: res.ok && data.success !== false, status: res.status, data };
        }))
        .catch(() => ({ ok: false, status: 0, data: { error: "Server unreachable" } }));
}

const SERVER_METHODS = ["Cash", "Card", "Mobile Money", "QR", "Gift Card", "Store Credit", "Loyalty Points", "On Account"];

function normalizePaymentMethod(method) {
    const exact = SERVER_METHODS.find(x => x.toLowerCase() === String(method || "").toLowerCase());
    if (exact) return exact;
    const m = String(method || "").toLowerCase();
    if (m.includes("card") && !m.includes("gift")) return "Card";
    if (m.includes("gift")) return "Gift Card";
    if (m.includes("mobile")) return "Mobile Money";
    return "Cash";
}

function cartLines() {
    return state.cart.map(i => ({ sku: i.product.sku, qty: i.quantity }));
}

function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Creates (once) a dialog with a header and a body we can re-render. */
function commerceDialog(id, title, width = "max-w-lg") {
    let dialog = document.getElementById(id);
    if (!dialog) {
        dialog = document.createElement("dialog");
        dialog.id = id;
        dialog.className = `bg-white w-full ${width} rounded-lg shadow-2xl border border-outline-variant p-0 z-[190]`;
        dialog.innerHTML = `
            <div class="flex items-center justify-between px-6 py-4 border-b border-outline-variant">
                <h3 class="font-headline-md text-headline-md text-on-surface" data-role="title"></h3>
                <button type="button" data-role="close" class="w-8 h-8 flex items-center justify-center rounded hover:bg-surface-container" aria-label="Close">
                    <span class="material-symbols-outlined">close</span>
                </button>
            </div>
            <div data-role="body" class="p-6 space-y-4 max-h-[75vh] overflow-y-auto"></div>`;
        document.body.appendChild(dialog);
        dialog.querySelector('[data-role="close"]').addEventListener("click", () => dialog.close());
    }
    dialog.querySelector('[data-role="title"]').textContent = title;
    return { dialog, body: dialog.querySelector('[data-role="body"]') };
}

const INPUT = "w-full h-10 px-3 bg-white border border-outline-variant rounded-md text-sm text-on-surface focus:outline-none focus:ring-2 focus:ring-primary/40";
const BTN = "h-10 px-4 rounded-md text-sm font-semibold transition-colors";
const BTN_PRIMARY = `${BTN} bg-primary text-on-primary hover:bg-primary-hover`;
const BTN_SECONDARY = `${BTN} bg-white border border-outline-variant text-on-surface hover:bg-surface-container`;

function statRow(label, value, strong = false) {
    return `<div class="flex justify-between py-1.5 text-sm ${strong ? "font-semibold text-on-surface" : "text-on-surface-variant"}">
        <span>${escapeHTML(label)}</span><span class="font-mono-price">${escapeHTML(value)}</span></div>`;
}

// =============================================================================
// Offline credential cache (PBKDF2, per-user salt; never the PIN itself)
// =============================================================================

const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function derivePinHash(pin, saltB64) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: unb64(saltB64), iterations: 150000, hash: "SHA-256" }, key, 256);
    return b64(new Uint8Array(bits));
}

function readOfflineCreds() {
    try { return JSON.parse(localStorage.getItem(OFFLINE_CREDS_KEY)) || {}; } catch { return {}; }
}

async function cacheOfflineCredential(pin, user) {
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const creds = readOfflineCreds();
    creds[user.id] = { salt, hash: await derivePinHash(pin, salt), user: { id: user.id, name: user.name, role: user.role, email: user.email }, at: Date.now() };
    localStorage.setItem(OFFLINE_CREDS_KEY, JSON.stringify(creds));
}

function forgetOfflineCredential(userId) {
    const creds = readOfflineCreds();
    delete creds[userId];
    localStorage.setItem(OFFLINE_CREDS_KEY, JSON.stringify(creds));
}

async function offlineVerify(pin) {
    const lock = JSON.parse(localStorage.getItem(OFFLINE_LOCK_KEY) || '{"fails":0,"until":0}');
    if (lock.until > Date.now()) {
        showToast("Too many wrong PINs. Wait a few minutes.", "error");
        return null;
    }
    for (const entry of Object.values(readOfflineCreds())) {
        if (await derivePinHash(pin, entry.salt) === entry.hash) {
            localStorage.setItem(OFFLINE_LOCK_KEY, JSON.stringify({ fails: 0, until: 0 }));
            return entry.user;
        }
    }
    lock.fails += 1;
    if (lock.fails >= 5) { lock.until = Date.now() + 5 * 60 * 1000; lock.fails = 0; }
    localStorage.setItem(OFFLINE_LOCK_KEY, JSON.stringify(lock));
    return null;
}

// =============================================================================
// Sign-in, PIN change, sessions
// =============================================================================

/** Why the last sign-in was refused, for the lock screen. Only a wrong PIN is called one. */
let unlockError = "";

async function commerceUnlock(pin) {
    unlockError = "Invalid PIN. Try again.";
    const res = await apiJson("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ pin }) });

    if (res.status === 0) {
        const cached = await offlineVerify(pin);
        if (!cached) {
            unlockError = "Can't reach the server, and this PIN hasn't been used on this register before.";
            return false;
        }
        applySignedInUser(cached, { offline: true });
        showToast(`Signed in offline as ${cached.name}. Sales will sync when the server is back.`, "warning");
        return true;
    }
    if (!res.ok) {
        if (res.data.code === "STORE_NOT_FOUND") unlockError = "No shop has that store code. Check the code above; your PIN wasn't checked.";
        else if (res.status !== 401) unlockError = res.data.error || "Could not sign in. Try again.";
        return false;
    }

    sessionStorage.setItem(API_TOKEN_KEY, res.data.token);
    let activePin = pin;
    if (res.data.mustChangePin) {
        const newPin = await forcePinChange(pin, res.data.user);
        if (!newPin) {
            sessionStorage.removeItem(API_TOKEN_KEY);
            unlockError = "Choose your own PIN to finish signing in.";
            return false;
        }
        activePin = newPin;
    }
    await cacheOfflineCredential(activePin, res.data.user);
    applySignedInUser(res.data.user, { offline: false });
    afterSignIn();
    return true;
}

/** True while this register is open in a shop whose PIN is turned off (manage.js pin-off). */
let openedWithoutPin = false;
let lastOpenAttempt = 0;

function showPinOff(on) {
    openedWithoutPin = on;
    document.getElementById("pin-off-pill").classList.toggle("hidden", !on);
}

/** Opens the register without a PIN if the server says this shop allows it on this computer. */
async function openWithoutPin() {
    if (Date.now() - lastOpenAttempt < 2000) return; // never loop if the server keeps refusing
    lastOpenAttempt = Date.now();
    const res = await apiJson("/api/v1/auth/open", { method: "POST", body: JSON.stringify({ storeCode: storeCode() }) });
    if (!res.ok || !res.data.pinOff || !elements.lockDialog.open || getApiToken()) return;
    sessionStorage.setItem(API_TOKEN_KEY, res.data.token);
    setStoreCode(res.data.store.code);
    applySignedInUser(res.data.user, { offline: false });
    showPinOff(true);
    const codeDialog = document.getElementById("store-code-dialog");
    if (codeDialog && codeDialog.open) codeDialog.close();
    elements.lockDialog.close();
    afterSignIn();
}

function applySignedInUser(user, { offline }) {
    state.settings.userProfile = { id: user.id, name: user.name, role: user.role, email: user.email || "", avatar: "" };
    if (!state.users.some(u => u.id === user.id)) {
        state.users.push({ id: user.id, name: user.name, role: user.role, email: user.email || "", status: "Active" });
    }
    saveStateToStorage();
    updateUserProfileUI();
    applyRolePermissions();
    resetIdleTimer();
    addLogEntry(`${user.name} signed in${offline ? " (offline)" : ""}.`);
}

function afterSignIn() {
    connectEvents();
    Promise.all([loadStore(), loadCatalog(), refreshShift()]).then(() => {
        if (hasRoleAtLeast("Manager")) loadStaff();
        if (unsyncedTransactions().length > 0 && isOnline()) simulateSyncProcess();
        renderReportsTab();
    });
}

function endSession() {
    sessionStorage.removeItem(API_TOKEN_KEY);
    showPinOff(false);
    state.settings.userProfile = { id: null, name: "Signed out", role: "Cashier", avatar: "" };
    updateUserProfileUI();
    applyRolePermissions();
    disconnectEvents();
    state.discountCode = null;
    state.promo = null;
}

function handleSessionExpired() {
    if (elements.lockDialog.open) return;
    showToast("Your session ended. Sign in again.", "warning");
    openLockScreen();
}

/** First sign-in (or after a reset): the person must pick their own PIN. Resolves to the new PIN or null. */
function forcePinChange(currentPin, user) {
    return new Promise(resolve => {
        const { dialog, body } = commerceDialog("pin-change-dialog", "Choose your own PIN", "max-w-sm");
        body.innerHTML = `
            <p class="text-sm text-on-surface-variant">${user ? `${escapeHTML(user.name)}, this` : "This"} PIN was set for you. Choose a new one only you know: 4 to 8 digits, not a repeated digit or a run like 1234.</p>
            <form class="space-y-3" data-role="form">
                <input type="password" inputmode="numeric" autocomplete="new-password" maxlength="8" required placeholder="New PIN" class="${INPUT} font-mono text-center tracking-widest" data-role="pin1">
                <input type="password" inputmode="numeric" autocomplete="new-password" maxlength="8" required placeholder="Repeat new PIN" class="${INPUT} font-mono text-center tracking-widest" data-role="pin2">
                <p class="text-sm text-error min-h-[1.25rem]" data-role="error"></p>
                <div class="flex justify-end gap-2">
                    <button type="button" class="${BTN_SECONDARY}" data-role="cancel">Cancel</button>
                    <button type="submit" class="${BTN_PRIMARY}">Save PIN</button>
                </div>
            </form>`;
        const form = body.querySelector('[data-role="form"]');
        const error = body.querySelector('[data-role="error"]');
        let settled = false;
        const finish = value => { if (settled) return; settled = true; dialog.close(); resolve(value); };
        body.querySelector('[data-role="cancel"]').addEventListener("click", () => finish(null));
        dialog.addEventListener("close", () => finish(null), { once: true });
        form.addEventListener("submit", async e => {
            e.preventDefault();
            const pin1 = body.querySelector('[data-role="pin1"]').value.trim();
            const pin2 = body.querySelector('[data-role="pin2"]').value.trim();
            if (pin1 !== pin2) { error.textContent = "The two PINs don't match."; return; }
            const res = await apiJson("/api/v1/auth/change-pin", { method: "POST", body: JSON.stringify({ currentPin, newPin: pin1 }) });
            if (!res.ok) { error.textContent = res.data.error || "Could not change the PIN."; return; }
            sessionStorage.setItem(API_TOKEN_KEY, res.data.token);
            showToast("PIN changed.", "success");
            finish(pin1);
        });
        dialog.showModal();
        body.querySelector('[data-role="pin1"]').focus();
    });
}

/** Voluntary PIN change from Settings: asks for the current PIN first. */
function openChangeMyPin() {
    if (!getApiToken()) { showToast("Changing a PIN needs a connection to the server.", "warning"); return; }
    const { dialog, body } = commerceDialog("current-pin-dialog", "Change my PIN", "max-w-sm");
    body.innerHTML = `
        <form class="space-y-3" data-role="form">
            <input type="password" inputmode="numeric" maxlength="8" required placeholder="Current PIN" class="${INPUT} font-mono text-center tracking-widest" data-role="pin">
            <div class="flex justify-end"><button type="submit" class="${BTN_PRIMARY}">Continue</button></div>
        </form>`;
    body.querySelector('[data-role="form"]').addEventListener("submit", async e => {
        e.preventDefault();
        const current = body.querySelector('[data-role="pin"]').value.trim();
        dialog.close();
        const newPin = await forcePinChange(current, null);
        if (newPin) await cacheOfflineCredential(newPin, state.settings.userProfile);
    });
    dialog.showModal();
}

/**
 * Supervisor approval. Online: the server checks the PIN and returns a 2-minute approval
 * token. Offline: the cached credentials are checked. Resolves to { name, token } or null.
 */
async function verifySupervisorPin(pin, role, label) {
    const res = await apiJson("/api/v1/auth/verify-pin", { method: "POST", body: JSON.stringify({ pin, requiredRole: role, actionLabel: label }) });
    if (res.ok) return { name: res.data.authorizedBy.name, token: res.data.approvalToken };
    if (res.status !== 0) return null;
    const cached = await offlineVerify(pin);
    return cached && (ROLE_RANK[cached.role] || 0) >= (ROLE_RANK[role] || 99) ? { name: cached.name, token: null } : null;
}

/** Asks a supervisor for their PIN. Resolves to an approval token, or null if cancelled/refused. */
function requestApproval(role, label) {
    return new Promise(resolve => {
        const { dialog, body } = commerceDialog("approval-dialog", `${role} approval`, "max-w-sm");
        body.innerHTML = `
            <p class="text-sm text-on-surface-variant">${escapeHTML(label)} needs a ${escapeHTML(role.toLowerCase())} to enter their PIN.</p>
            <form class="space-y-3" data-role="form">
                <input type="password" inputmode="numeric" maxlength="8" required placeholder="${escapeHTML(role)} PIN" class="${INPUT} font-mono text-center tracking-widest" data-role="pin">
                <p class="text-sm text-error min-h-[1.25rem]" data-role="error"></p>
                <div class="flex justify-end gap-2">
                    <button type="button" class="${BTN_SECONDARY}" data-role="cancel">Cancel</button>
                    <button type="submit" class="${BTN_PRIMARY}">Approve</button>
                </div>
            </form>`;
        let settled = false;
        const finish = v => { if (settled) return; settled = true; dialog.close(); resolve(v); };
        body.querySelector('[data-role="cancel"]').addEventListener("click", () => finish(null));
        dialog.addEventListener("close", () => finish(null), { once: true });
        body.querySelector('[data-role="form"]').addEventListener("submit", async e => {
            e.preventDefault();
            const pin = body.querySelector('[data-role="pin"]').value.trim();
            const result = await verifySupervisorPin(pin, role, label);
            if (!result || !result.token) {
                body.querySelector('[data-role="error"]').textContent = result ? "Approval needs a connection to the server." : "That PIN can't approve this.";
                body.querySelector('[data-role="pin"]').value = "";
                return;
            }
            finish(result.token);
        });
        dialog.showModal();
        body.querySelector('[data-role="pin"]').focus();
    });
}

/** Runs a request that may need manager approval; asks for it only when the server says so. */
async function withApproval(role, label, run) {
    let res = await run(null);
    if (res.status === 403 && res.data.code === "APPROVAL_REQUIRED") {
        const token = await requestApproval(role, label);
        if (!token) return null;
        res = await run(token);
    }
    return res;
}

// =============================================================================
// Store, catalog, live updates
// =============================================================================

async function loadStore() {
    const res = await apiJson("/api/v1/store");
    if (!res.ok) return;
    const store = res.data.store;
    state.serverStore = store;
    state.settings.taxRate = store.taxRate;
    state.settings.currency = store.currency;
    // Keep the browser copy in step so the Admin form and printed receipts match the server.
    state.storeProfile = {
        ...state.storeProfile, storeName: store.name, branchCode: store.branchCode, taxId: store.taxId, phone: store.phone,
        address: store.address, receiptFooter: store.receiptFooter, maxDiscount: store.maxDiscountPercent
    };
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text || ""; };
    set("receipt-store-name", store.name);
    set("receipt-store-address", store.address);
    set("receipt-store-meta", [store.taxId && `Tax ID ${store.taxId}`, store.branchCode, `Register ${REGISTER_ID}`].filter(Boolean).join(" · "));
    saveStateToStorage();
    renderCart();
}

async function saveStoreSettings(updates) {
    const res = await apiJson("/api/v1/store", { method: "PUT", body: JSON.stringify(updates) });
    if (!res.ok) { showToast(res.data.error || "Could not save store settings.", "error"); return; }
    showToast("Store tax and currency updated for every register.", "success");
    await loadStore();
}

function applyServerProducts(products) {
    state.products = products.map(p => ({
        id: p.id, sku: p.sku, barcode: p.barcode, name: p.name, category: p.category,
        price: p.price, stock: p.stock, reorderLevel: p.reorderLevel, image: p.image || "", initialStock: p.stock
    }));
    // Drop cart lines for products that no longer exist and refresh prices on the rest.
    state.cart = state.cart.filter(item => {
        const fresh = state.products.find(p => p.sku === item.product.sku);
        if (fresh) item.product = fresh;
        return Boolean(fresh);
    });
    saveStateToStorage();
    renderCatalog();
    renderCart();
    renderInventoryTable();
    renderNotifications();
}

async function loadCatalog() {
    const res = await apiJson("/api/v1/products");
    if (res.ok) applyServerProducts(res.data.products);
}

let eventSource = null;
let eventRetry = null;
let eventAttempt = 0;
/** Live updates. Each connection needs a fresh one-minute ticket, so reconnecting is done here, not by the browser. */
async function connectEvents() {
    disconnectEvents();
    if (!getApiToken() || typeof EventSource === "undefined") return;
    const attempt = ++eventAttempt;
    const retry = () => {
        if (attempt !== eventAttempt || !getApiToken()) return;
        disconnectEvents();
        eventRetry = setTimeout(async () => { await connectEvents(); loadCatalog(); }, 5000 + Math.random() * 10000);
    };
    const res = await apiJson("/api/v1/events/ticket", { method: "POST" });
    if (attempt !== eventAttempt) return; // signed out or reconnected meanwhile
    if (!res.ok) { retry(); return; }
    eventSource = new EventSource(`${API_BASE}/api/v1/events?ticket=${encodeURIComponent(res.data.ticket)}`);
    eventSource.addEventListener("error", retry);
    const onProducts = e => {
        try {
            const data = JSON.parse(e.data);
            if (Array.isArray(data.products)) applyServerProducts(data.products);
        } catch { /* ignore malformed event */ }
    };
    eventSource.addEventListener("CATALOG_UPDATED", onProducts);
    eventSource.addEventListener("INVENTORY_UPDATED", onProducts);
}

function disconnectEvents() {
    eventAttempt++;
    clearTimeout(eventRetry);
    if (eventSource) { eventSource.close(); eventSource = null; }
}

// =============================================================================
// Promotions and checkout guard
// =============================================================================

async function validatePromoCode(code) {
    if (!state.cart.length) { showToast("Add items before applying a promo code.", "info"); return; }
    if (!getApiToken() || !isOnline()) { showToast("Promo codes need a connection to the server.", "warning"); return; }
    const res = await apiJson("/api/v1/promotions/validate", { method: "POST", body: JSON.stringify({ items: cartLines(), code }) });
    if (!res.ok) {
        state.promo = null;
        state.discountCode = null;
        renderCart();
        showToast(res.data.error || "Promo code not accepted.", "error");
        return;
    }
    state.promo = res.data.promotion;
    state.discountCode = res.data.promotion.code;
    renderCart();
    showToast(`${res.data.promotion.code} applied: ${fmt(res.data.discount)} off.`, "success");
    addLogEntry(`Promo ${res.data.promotion.code} applied.`);
}

/** Before taking payment: needs an open shift and prices that match the server. Offline sales skip this. */
async function commerceBeforeCheckout() {
    if (!getApiToken() || !isOnline()) return true;
    if (!state.currentShift) {
        await refreshShift();
        if (!state.currentShift) {
            showToast("Open a shift before taking sales.", "warning");
            openShiftDialog();
            return false;
        }
    }
    const res = await apiJson("/api/v1/orders/quote", { method: "POST", body: JSON.stringify({ items: cartLines(), discountCode: state.promo ? state.promo.code : null }) });
    if (res.status === 0) return true; // went offline: the sale will queue
    if (!res.ok) {
        await loadCatalog();
        showToast(res.data.error || "Could not price this sale.", "error");
        return false;
    }
    const local = getOrderTotals();
    if (Math.abs(local.total - res.data.quote.total) > 0.009) {
        await loadCatalog();
        showToast("Prices were updated from the server. Check the new total.", "warning");
        return false;
    }
    return true;
}

// =============================================================================
// Shifts and cash drawer
// =============================================================================

async function refreshShift() {
    if (!getApiToken()) { updateShiftBadge(); return; }
    const res = await apiJson(`/api/v1/shifts/current?registerId=${encodeURIComponent(REGISTER_ID)}`);
    if (res.ok) state.currentShift = res.data.shift;
    updateShiftBadge();
}

function updateShiftBadge() {
    const badge = document.getElementById("shift-status-badge");
    if (!badge) return;
    const open = Boolean(state.currentShift);
    badge.textContent = open ? "Open" : "Closed";
    badge.className = `text-[10px] font-semibold px-1.5 py-0.5 rounded ${open ? "bg-primary-container text-on-primary-container" : "bg-surface-container-high text-on-surface-variant"}`;
}

function reportHTML(report, title) {
    const methods = Object.entries(report.byMethod || {}).map(([m, v]) => statRow(m, fmt(v))).join("") || statRow("No payments yet", "");
    const variance = report.cash.variance;
    return `
        <div class="space-y-4" data-role="report">
            <div>
                <p class="text-xs text-on-surface-variant">${escapeHTML(title)} · ${escapeHTML(report.registerId)} · opened ${escapeHTML(new Date(report.openedAt).toLocaleString())}${report.closedAt ? ` · closed ${escapeHTML(new Date(report.closedAt).toLocaleString())}` : ""}</p>
            </div>
            <div class="grid grid-cols-2 gap-6">
                <div>
                    <h4 class="text-sm font-semibold text-on-surface mb-1">Sales</h4>
                    ${statRow("Sales", String(report.salesCount))}
                    ${statRow("Gross", fmt(report.grossSales))}
                    ${statRow("Discounts", fmt(report.discounts))}
                    ${statRow(`Refunds (${report.refundsCount})`, fmt(report.refunds))}
                    ${statRow("Tax collected", fmt(report.tax))}
                    ${statRow("Net sales", fmt(report.netSales), true)}
                </div>
                <div>
                    <h4 class="text-sm font-semibold text-on-surface mb-1">Cash drawer</h4>
                    ${statRow("Opening float", fmt(report.cash.openingFloat))}
                    ${statRow("Cash sales", fmt(report.cash.cashSales))}
                    ${statRow("Cash refunds", `-${fmt(report.cash.cashRefunds)}`)}
                    ${statRow("Paid in", fmt(report.cash.paidIn))}
                    ${statRow("Paid out", `-${fmt(report.cash.paidOut)}`)}
                    ${statRow("Expected in drawer", fmt(report.cash.expected), true)}
                    ${report.cash.counted !== null ? statRow("Counted", fmt(report.cash.counted), true) : ""}
                    ${variance !== null ? `<div class="flex justify-between py-1.5 text-sm font-semibold ${Math.abs(variance) >= 0.01 ? "text-error" : "text-primary"}"><span>${variance < 0 ? "Short" : variance > 0 ? "Over" : "Balanced"}</span><span class="font-mono-price">${escapeHTML(fmt(Math.abs(variance)))}</span></div>` : ""}
                </div>
            </div>
            <div>
                <h4 class="text-sm font-semibold text-on-surface mb-1">By payment method</h4>
                ${methods}
            </div>
        </div>`;
}

function printReport(title, html) {
    const win = window.open("", "_blank", "width=480,height=720");
    if (!win) { showToast("Allow pop-ups to print reports.", "warning"); return; }
    win.document.write(`<!DOCTYPE html><html><head><title>${escapeHTML(title)}</title>
        <style>body{font:13px/1.5 ui-monospace,monospace;margin:24px;color:#1C1B19}h4{margin:12px 0 4px}div.flex{display:flex;justify-content:space-between}.grid{display:block}</style>
        </head><body><h3>${escapeHTML((state.serverStore && state.serverStore.name) || "OmniPOS")}</h3>${html}</body></html>`);
    win.document.close();
    win.focus();
    win.print();
}

async function openShiftDialog() {
    const { dialog, body } = commerceDialog("shift-dialog", "Shift & cash drawer", "max-w-2xl");
    if (!dialog.open) dialog.showModal();
    if (!getApiToken() || !isOnline()) {
        body.innerHTML = `<p class="text-sm text-on-surface-variant">Shifts are kept on the server. Sign in while connected to open or close one. Sales made offline are still recorded and sync later.</p>`;
        return;
    }
    body.innerHTML = `<p class="text-sm text-on-surface-variant">Loading…</p>`;
    await refreshShift();
    const shift = state.currentShift;

    if (!shift) {
        body.innerHTML = `
            <p class="text-sm text-on-surface-variant">No shift is open on register <span class="font-mono">${escapeHTML(REGISTER_ID)}</span>. Count the cash in the drawer and enter it as the opening float.</p>
            <form class="flex gap-2 items-end" data-role="open">
                <label class="flex-1 text-sm text-on-surface">Opening float
                    <input type="number" step="0.01" min="0" required class="${INPUT} mt-1 font-mono" data-role="float" value="0.00">
                </label>
                <button type="submit" class="${BTN_PRIMARY}">Open shift</button>
            </form>`;
        body.querySelector('[data-role="open"]').addEventListener("submit", async e => {
            e.preventDefault();
            const res = await apiJson("/api/v1/shifts/open", { method: "POST", body: JSON.stringify({ registerId: REGISTER_ID, openingFloat: Number(body.querySelector('[data-role="float"]').value) }) });
            if (!res.ok) { showToast(res.data.error || "Could not open the shift.", "error"); return; }
            showToast("Shift opened.", "success");
            addLogEntry(`Shift opened on ${REGISTER_ID}.`);
            openShiftDialog();
        });
        return;
    }

    body.innerHTML = `
        ${reportHTML(shift.report, "Current shift (X report)")}
        <div class="border-t border-outline-variant pt-4">
            <h4 class="text-sm font-semibold text-on-surface mb-2">Pay cash in or out</h4>
            <form class="grid grid-cols-[110px_120px_1fr_auto] gap-2" data-role="cash">
                <select class="${INPUT}" data-role="type"><option value="in">Pay in</option><option value="out">Pay out</option></select>
                <input type="number" step="0.01" min="0.01" required placeholder="Amount" class="${INPUT} font-mono" data-role="amount">
                <input type="text" required maxlength="200" placeholder="Reason (e.g. supplier delivery)" class="${INPUT}" data-role="reason">
                <button type="submit" class="${BTN_SECONDARY}">Record</button>
            </form>
            ${shift.report.movements.length ? `<div class="mt-2">${shift.report.movements.map(m => statRow(`${m.type === "in" ? "In" : "Out"} · ${m.reason}`, `${m.type === "in" ? "" : "-"}${fmt(m.amount)}`)).join("")}</div>` : ""}
        </div>
        <div class="border-t border-outline-variant pt-4">
            <h4 class="text-sm font-semibold text-on-surface mb-2">Close shift (Z report)</h4>
            <form class="grid grid-cols-[1fr_1fr_auto] gap-2 items-end" data-role="close">
                <label class="text-sm text-on-surface">Cash counted in drawer
                    <input type="number" step="0.01" min="0" required class="${INPUT} mt-1 font-mono" data-role="counted">
                </label>
                <label class="text-sm text-on-surface">Note (optional)
                    <input type="text" maxlength="300" class="${INPUT} mt-1" data-role="note">
                </label>
                <button type="submit" class="${BTN_PRIMARY}">Close shift</button>
            </form>
        </div>
        <div class="flex justify-end"><button type="button" class="${BTN_SECONDARY}" data-role="print">Print X report</button></div>`;

    body.querySelector('[data-role="print"]').addEventListener("click", () => printReport("X report", reportHTML(shift.report, "X report")));
    body.querySelector('[data-role="cash"]').addEventListener("submit", async e => {
        e.preventDefault();
        const payload = {
            type: body.querySelector('[data-role="type"]').value,
            amount: Number(body.querySelector('[data-role="amount"]').value),
            reason: body.querySelector('[data-role="reason"]').value.trim()
        };
        const res = await withApproval("Manager", `Paying ${fmt(payload.amount)} out of the drawer`, token =>
            apiJson(`/api/v1/shifts/${encodeURIComponent(shift.id)}/cash`, { method: "POST", body: JSON.stringify(payload), approvalToken: token }));
        if (!res) return;
        if (!res.ok) { showToast(res.data.error || "Could not record that.", "error"); return; }
        showToast(payload.type === "in" ? "Cash paid in." : "Cash paid out.", "success");
        openShiftDialog();
    });
    body.querySelector('[data-role="close"]').addEventListener("submit", async e => {
        e.preventDefault();
        const counted = Number(body.querySelector('[data-role="counted"]').value);
        const ok = await showCustomConfirm("Close this shift?", `You counted ${fmt(counted)}. Sales on this register will need a new shift after this.`, "Close shift", "Cancel");
        if (!ok) return;
        const res = await apiJson(`/api/v1/shifts/${encodeURIComponent(shift.id)}/close`, { method: "POST", body: JSON.stringify({ countedCash: counted, note: body.querySelector('[data-role="note"]').value }) });
        if (!res.ok) { showToast(res.data.error || "Could not close the shift.", "error"); return; }
        state.currentShift = null;
        updateShiftBadge();
        const z = res.data.report;
        addLogEntry(`Shift closed. Variance ${fmt(z.cash.variance)}.`);
        body.innerHTML = `${reportHTML(z, "Z report")}
            <div class="flex justify-end gap-2"><button type="button" class="${BTN_PRIMARY}" data-role="print">Print Z report</button></div>`;
        body.querySelector('[data-role="print"]').addEventListener("click", () => printReport("Z report", reportHTML(z, "Z report")));
    });
}

// =============================================================================
// Refunds
// =============================================================================

async function openRefundDialog(prefill = "") {
    const { dialog, body } = commerceDialog("refund-dialog", "Find a sale", "max-w-2xl");
    if (!dialog.open) dialog.showModal();
    if (!getApiToken() || !isOnline()) {
        body.innerHTML = `<p class="text-sm text-on-surface-variant">Refunds are checked against the original sale on the server, so they need a connection.</p>`;
        return;
    }
    body.innerHTML = `
        <form class="flex gap-2" data-role="find">
            <input type="text" required placeholder="Receipt number, e.g. R-000012" class="${INPUT} font-mono uppercase" data-role="receipt" value="${escapeHTML(prefill)}">
            <button type="submit" class="${BTN_SECONDARY}">Find sale</button>
        </form>
        <div data-role="sale"></div>`;
    const find = async receipt => {
        const res = await apiJson(`/api/v1/orders/${encodeURIComponent(receipt)}`);
        const target = body.querySelector('[data-role="sale"]');
        if (!res.ok) { target.innerHTML = `<p class="text-sm text-error">${escapeHTML(res.data.error || "Sale not found.")}</p>`; return; }
        renderRefundForm(target, res.data.order, res.data.refunds || []);
    };
    body.querySelector('[data-role="find"]').addEventListener("submit", e => {
        e.preventDefault();
        find(body.querySelector('[data-role="receipt"]').value.trim().toUpperCase());
    });
    if (prefill) find(prefill);
}

function renderRefundForm(target, order, refunds) {
    const refunded = {};
    refunds.forEach(r => r.lines.forEach(l => { refunded[l.sku] = (refunded[l.sku] || 0) + l.qty; }));
    const originalMethod = (order.payments && order.payments[0] && order.payments[0].method) || "Cash";
    const rows = order.items.map(item => {
        const left = item.qty - (refunded[item.sku] || 0);
        return `<tr class="border-b border-outline-variant">
            <td class="py-2">${escapeHTML(item.name)}<div class="text-xs text-on-surface-variant font-mono">${escapeHTML(item.sku)}</div></td>
            <td class="py-2 text-right font-mono-price">${fmt(item.price)}</td>
            <td class="py-2 text-right text-on-surface-variant">${item.qty} sold${refunded[item.sku] ? `, ${refunded[item.sku]} back` : ""}</td>
            <td class="py-2 text-right"><input type="number" min="0" max="${left}" value="0" ${left ? "" : "disabled"} data-sku="${escapeHTML(item.sku)}" class="w-16 h-8 px-2 border border-outline-variant rounded text-right font-mono"></td>
        </tr>`;
    }).join("");
    target.innerHTML = `
        <div class="text-sm text-on-surface-variant">Sale <span class="font-mono text-on-surface">${escapeHTML(order.receiptNo)}</span> · ${escapeHTML(new Date(order.soldAt).toLocaleString())} · ${fmt(order.total)} · ${escapeHTML(order.status.replace("_", " "))}</div>
        <table class="w-full text-sm mt-2"><thead><tr class="text-left text-on-surface-variant text-xs"><th class="py-1">Item</th><th class="py-1 text-right">Price</th><th></th><th class="py-1 text-right">Refund qty</th></tr></thead><tbody>${rows}</tbody></table>
        <form class="space-y-3 mt-3" data-role="refund">
            <input type="text" required maxlength="200" placeholder="Reason (required)" class="${INPUT}" data-role="reason">
            <div class="flex gap-3 items-center">
                <select class="${INPUT} w-48" data-role="method">${["Cash", "Card", "Mobile Money", "Gift Card"].map(m => `<option ${m === originalMethod ? "selected" : ""}>${m}</option>`).join("")}</select>
                <label class="flex items-center gap-2 text-sm text-on-surface"><input type="checkbox" checked data-role="restock"> Put items back in stock</label>
            </div>
            <div class="flex justify-end"><button type="submit" class="${BTN_PRIMARY}">Refund</button></div>
        </form>`;
    target.querySelector('[data-role="refund"]').addEventListener("submit", async e => {
        e.preventDefault();
        const lines = [...target.querySelectorAll("input[data-sku]")]
            .map(input => ({ sku: input.dataset.sku, qty: parseInt(input.value, 10) || 0 }))
            .filter(l => l.qty > 0);
        if (!lines.length) { showToast("Set a quantity for at least one item.", "info"); return; }
        const payload = {
            lines,
            reason: target.querySelector('[data-role="reason"]').value.trim(),
            method: target.querySelector('[data-role="method"]').value,
            restock: target.querySelector('[data-role="restock"]').checked,
            registerId: REGISTER_ID
        };
        const res = await withApproval("Manager", `Refund on ${order.receiptNo}`, token =>
            apiJson(`/api/v1/orders/${encodeURIComponent(order.receiptNo)}/refund`, { method: "POST", body: JSON.stringify(payload), approvalToken: token }));
        if (!res) return;
        if (!res.ok) { showToast(res.data.error || "Refund refused.", "error"); return; }
        const refund = res.data.refund;
        showToast(`Refund ${refund.refundNo}: give back ${fmt(refund.amount)} by ${refund.method}.`, "success");
        addLogEntry(`Refund ${refund.refundNo} of ${fmt(refund.amount)} on ${order.receiptNo}.`);
        refreshShift();
        loadCatalog();
        renderReportsTab();
        target.innerHTML = `<div class="p-4 rounded-md bg-primary-container text-on-primary-container text-sm">
            Refund <span class="font-mono">${escapeHTML(refund.refundNo)}</span> recorded. Give the customer <strong>${fmt(refund.amount)}</strong> by ${escapeHTML(refund.method)}.</div>`;
    });
}

// =============================================================================
// Reports (managers, from the server)
// =============================================================================

/** Returns true when it takes over rendering the Reports tab. */
function loadServerReports() {
    if (!getApiToken() || !isOnline() || !hasRoleAtLeast("Manager")) return false;
    const day = todayISO();
    Promise.all([
        apiJson(`/api/v1/reports/summary?from=${day}&to=${day}`),
        apiJson(`/api/v1/orders?limit=50`),
        apiJson(`/api/v1/audit/verify`)
    ]).then(([summaryRes, ordersRes, auditRes]) => {
        if (!summaryRes.ok || !ordersRes.ok) return;
        const s = summaryRes.data.summary;
        const set = (id, text) => { const el = document.getElementById(id); if (el) el.innerText = text; };
        set("report-gross-label", "Net sales today, all registers");
        set("report-gross", fmt(s.netSales));
        set("report-trend", `Gross ${fmt(s.grossSales)} · refunds ${fmt(s.refunds)} · today`);
        set("report-tx-count", `${s.salesCount} sale${s.salesCount === 1 ? "" : "s"}`);
        set("report-avg", `Average sale ${fmt(s.averageSale)}`);
        const pending = unsyncedTransactions().length;
        set("report-sync", pending ? `${pending} waiting` : "All synced");
        set("report-pending", s.flaggedSales ? `${s.flaggedSales} offline sale(s) charged a different price` : "No price differences");

        let breakdown = document.getElementById("report-breakdown");
        if (!breakdown) {
            breakdown = document.createElement("div");
            breakdown.id = "report-breakdown";
            breakdown.className = "grid grid-cols-1 lg:grid-cols-3 gap-gutter";
            const invoicesCard = document.getElementById("reports-invoices-body").closest(".bg-white");
            invoicesCard.parentNode.insertBefore(breakdown, invoicesCard);
        }
        const integrity = auditRes.ok ? auditRes.data.integrity : null;
        const card = (title, inner) => `<div class="bg-white border border-outline-variant rounded-lg p-5"><h4 class="text-sm font-semibold text-on-surface mb-2">${title}</h4>${inner}</div>`;
        breakdown.innerHTML =
            card("Payments today", Object.entries(s.byMethod).map(([m, v]) => statRow(m, fmt(v))).join("") || statRow("No sales yet", "")) +
            card("Top products today", s.topProducts.slice(0, 5).map(p => statRow(`${p.name} × ${p.qty}`, fmt(p.sales))).join("") || statRow("No sales yet", "")) +
            card("Needs attention", [
                statRow("Low stock items", String(s.lowStock.length)),
                ...s.lowStock.slice(0, 4).map(p => statRow(`  ${p.name}`, `${p.stock} left`)),
                statRow("Sales by staff", s.byCashier.map(c => `${c.name} ${fmt(c.sales)}`).join(", ") || "None"),
                integrity ? `<div class="flex justify-between py-1.5 text-sm ${integrity.valid ? "text-primary" : "text-error font-semibold"}"><span>Audit log</span><span>${integrity.valid ? `Intact (${integrity.entries} entries)` : `Tampered at #${integrity.brokenAt}`}</span></div>` : ""
            ].join(""));

        const body = document.getElementById("reports-invoices-body");
        const orders = ordersRes.data.orders;
        const local = unsyncedTransactions().map(tx => `
            <tr class="border-b border-outline-variant bg-amber-50/40">
                <td class="p-3 font-mono">${escapeHTML(tx.txId)}</td>
                <td class="p-3">${escapeHTML(tx.customer)}</td>
                <td class="p-3 text-right font-mono-price">${fmt(tx.total)}</td>
                <td class="p-3 text-on-surface-variant">${escapeHTML((tx.paymentDetails || []).map(p => p.method).join(", "))}</td>
                <td class="p-3 text-xs"><span class="px-2 py-0.5 bg-amber-50 text-amber-800 font-semibold rounded">Waiting to sync</span></td>
            </tr>`).join("");
        const statusLabel = { completed: "Completed", partially_refunded: "Part refunded", refunded: "Refunded" };
        body.innerHTML = local + (orders.map(o => `
            <tr class="border-b border-outline-variant hover:bg-surface-container-low">
                <td class="p-3 font-mono">${escapeHTML(o.receiptNo)}${o.flagged ? ' <span class="text-[10px] text-error font-semibold" title="Charged a different price than the catalog">PRICE</span>' : ""}</td>
                <td class="p-3">${escapeHTML(o.customer)}</td>
                <td class="p-3 text-right font-mono-price">${fmt(o.total)}</td>
                <td class="p-3 text-on-surface-variant">${escapeHTML(o.payments.map(p => p.method).join(", "))}</td>
                <td class="p-3 text-xs flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded font-semibold ${o.status === "completed" ? "bg-green-50 text-green-800" : "bg-surface-container-high text-on-surface-variant"}">${statusLabel[o.status] || escapeHTML(o.status)}</span>
                    ${o.status !== "refunded" ? `<button type="button" class="text-primary font-semibold hover:underline" data-refund="${escapeHTML(o.receiptNo)}">Refund</button>` : ""}
                </td>
            </tr>`).join("") || `<tr><td colspan="5" class="p-8 text-center text-on-surface-variant">No sales yet.</td></tr>`);
        body.querySelectorAll("[data-refund]").forEach(btn => btn.addEventListener("click", () => openRefundDialog(btn.dataset.refund)));
    });
    return true;
}

// =============================================================================
// Staff (Admin portal)
// =============================================================================

async function loadStaff() {
    const res = await apiJson("/api/v1/staff");
    if (!res.ok) return;
    state.users = res.data.users.map(u => ({ id: u.id, name: u.name, role: u.role, email: u.email, status: u.status, lastActive: u.mustChangePin ? "PIN not set yet" : "" }));
    saveStateToStorage();
    if (typeof renderStaffTable === "function") renderStaffTable();
}

async function saveStaffMember({ isEdit, userId, name, role, email, pin, status, statusOnly }) {
    if (!getApiToken() || !isOnline()) { showToast("Staff changes need a connection to the server.", "warning"); return false; }
    let res;
    if (!isEdit) {
        res = await apiJson("/api/v1/staff", { method: "POST", body: JSON.stringify({ name, role, email, pin }) });
    } else {
        const updates = statusOnly ? { status } : { name, role, email, status };
        res = await apiJson(`/api/v1/staff/${encodeURIComponent(userId)}`, { method: "PUT", body: JSON.stringify(updates) });
        if (res.ok && pin) {
            res = await apiJson(`/api/v1/staff/${encodeURIComponent(userId)}/reset-pin`, { method: "POST", body: JSON.stringify({ pin }) });
        }
        if (res.ok && status === "Inactive") forgetOfflineCredential(userId);
    }
    if (!res.ok) { showToast(res.data.error || "Could not save.", "error"); return false; }
    showToast(isEdit ? "Staff member updated." : `Added ${name}. They'll choose their own PIN at first sign-in.`, "success");
    await loadStaff();
    return true;
}

// =============================================================================
// Auto-lock when idle
// =============================================================================

let idleTimer = null;
function resetIdleTimer() {
    clearTimeout(idleTimer);
    const minutes = Number(state.settings.autoLockMinutes) || 5;
    idleTimer = setTimeout(() => {
        // Don't interrupt a payment in progress; check again shortly.
        const busy = ["payment-dialog", "split-dialog"].some(id => { const d = document.getElementById(id); return d && d.open; });
        if (busy || openedWithoutPin) { resetIdleTimer(); return; }
        if (!elements.lockDialog.open) {
            addLogEntry("Locked after inactivity.");
            openLockScreen();
        }
    }, minutes * 60 * 1000);
}

// Locking always ends the server session, so an unattended register can't be used.
const openLockScreenUnsafe = openLockScreen;
openLockScreen = function () {
    endSession();
    openLockScreenUnsafe();
    openWithoutPin();
};

window.addEventListener("DOMContentLoaded", () => {
    // The lock screen can only be dismissed by a correct PIN.
    elements.lockDialog.addEventListener("cancel", e => e.preventDefault());
    // Browsers may still close a modal on Escape; if nobody signed in, put the lock straight back.
    elements.lockDialog.addEventListener("close", () => {
        if (!(state.settings.userProfile || {}).id) setTimeout(openLockScreenUnsafe, 0);
    });

    ["pointerdown", "keydown", "touchstart"].forEach(evt => document.addEventListener(evt, () => {
        if (!elements.lockDialog.open) resetIdleTimer();
    }, { passive: true }));

    document.getElementById("pin-off-pill").addEventListener("click", () => askStoreCode());
    document.getElementById("shift-btn").addEventListener("click", openShiftDialog);
    document.getElementById("refund-btn").addEventListener("click", () => openRefundDialog());
    const changePinBtn = document.getElementById("change-my-pin-btn");
    if (changePinBtn) changePinBtn.addEventListener("click", openChangeMyPin);

    // Start locked: nobody is signed in when the register opens.
    openLockScreen();
});

// =============================================================================
// Catalog changes (Inventory tab) go to the server, which records who and why
// =============================================================================

async function saveProductToServer({ mode, sku, product, stockDelta = 0 }) {
    if (!getApiToken() || !isOnline()) { showToast("Catalog changes need a connection to the server.", "warning"); return false; }
    const body = { ...product };
    if (body.image && !/^https:\/\//.test(body.image)) delete body.image; // only https image links are stored
    let res;
    if (mode === "create") {
        res = await apiJson("/api/v1/products", { method: "POST", body: JSON.stringify({ ...body, sku: String(body.sku).toUpperCase() }) });
    } else {
        res = await apiJson(`/api/v1/products/${encodeURIComponent(sku)}`, { method: "PUT", body: JSON.stringify(body) });
        if (res.ok && stockDelta) {
            res = await apiJson(`/api/v1/products/${encodeURIComponent(sku)}/adjust`, { method: "POST", body: JSON.stringify({ delta: stockDelta, reason: "count", note: "Edited in Inventory" }) });
        }
    }
    if (!res.ok) { showToast(res.data.error || "Could not save the product.", "error"); return false; }
    showToast(mode === "create" ? "Product added." : "Product updated.", "success");
    await loadCatalog();
    return true;
}

async function saveBulkToServer(changes) {
    if (!changes.length) { showToast("No changes to save.", "info"); return true; }
    if (!getApiToken() || !isOnline()) { showToast("Catalog changes need a connection to the server.", "warning"); return false; }
    const res = await apiJson("/api/v1/products/bulk", { method: "PUT", body: JSON.stringify({ products: changes }) });
    if (!res.ok) { showToast(res.data.error || "Could not save changes.", "error"); return false; }
    showToast(`Saved ${changes.length} change(s). Stock changes are logged as counts.`, "success");
    applyServerProducts(res.data.products);
    return true;
}
