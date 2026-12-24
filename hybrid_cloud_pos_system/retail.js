/*
 * OmniPOS retail features: customers, extra tenders (gift cards, store credit, points,
 * on account, QR), deposit sales, voids, exchanges, WhatsApp/email receipts, gift card
 * sales and the manager back office (alerts, reorder, purchase orders, suppliers, stock
 * counts, exports). Loaded after commerce.js and uses its helpers.
 */
"use strict";

const needsServer = what => {
    if (getApiToken() && isOnline()) return true;
    showToast(`${what} needs a connection to the server.`, "warning");
    return false;
};

const money = n => fmt(Number(n) || 0);
const round2 = n => Math.round(Number(n) * 100) / 100;

function tabsHTML(tabs, active) {
    return `<div class="flex gap-1 border-b border-outline-variant -mt-2 mb-2 overflow-x-auto">${tabs.map(([key, label]) =>
        `<button type="button" data-tab="${key}" class="px-3 h-9 text-sm whitespace-nowrap border-b-2 ${key === active ? "border-primary text-primary font-semibold" : "border-transparent text-on-surface-variant hover:text-on-surface"}">${escapeHTML(label)}</button>`).join("")}</div>`;
}

function emptyRow(cols, text) {
    return `<tr><td colspan="${cols}" class="py-6 text-center text-sm text-on-surface-variant">${escapeHTML(text)}</td></tr>`;
}

const TABLE = "w-full text-sm";
const TH = "text-left text-xs text-on-surface-variant font-semibold py-2 border-b border-outline-variant";
const TD = "py-2 border-b border-outline-variant align-top";

// =============================================================================
// Customers at the till
// =============================================================================

function setSaleCustomer(c) {
    if (!c) {
        state.currentCustomer = null;
        elements.customerNameDisplay.innerText = "Guest Checkout";
        return;
    }
    state.currentCustomer = {
        id: c.id, serverId: c.id, name: c.name, phone: c.phone || "", email: c.email || "",
        loyaltyPoints: c.loyaltyPoints, storeCredit: c.storeCredit, accountBalance: c.accountBalance, creditLimit: c.creditLimit
    };
    elements.customerNameDisplay.innerText = `${c.name} · ${c.loyaltyPoints} pts`;
    addLogEntry(`Customer on sale: ${c.name} (${c.id})`);
}

function customerFormHTML() {
    return `
        <form class="grid grid-cols-2 gap-2" data-role="new-customer">
            <input required maxlength="120" placeholder="Full name" class="${INPUT} col-span-2" data-f="name">
            <input maxlength="30" placeholder="Phone (for WhatsApp receipts)" class="${INPUT}" data-f="phone" inputmode="tel">
            <input maxlength="120" type="email" placeholder="Email" class="${INPUT}" data-f="email">
            <div class="col-span-2 flex justify-end"><button type="submit" class="${BTN_PRIMARY}">Add customer</button></div>
        </form>`;
}

function bindCustomerForm(root, onCreated) {
    root.querySelector('[data-role="new-customer"]').addEventListener("submit", async e => {
        e.preventDefault();
        const f = k => root.querySelector(`[data-f="${k}"]`).value.trim();
        const res = await apiJson("/api/v1/customers", { method: "POST", body: JSON.stringify({ name: f("name"), phone: f("phone"), email: f("email") }) });
        if (!res.ok) { showToast(res.data.error || "Could not add the customer.", "error"); return; }
        showToast(`${res.data.customer.name} added.`, "success");
        onCreated(res.data.customer);
    });
}

async function openCustomerPicker({ startNew = false } = {}) {
    if (!needsServer("Customer lookup")) return;
    const { dialog, body } = commerceDialog("customer-picker", "Customer", "max-w-lg");
    body.innerHTML = `
        <input type="search" placeholder="Search name, phone or email" class="${INPUT}" data-role="q">
        <div data-role="results" class="max-h-72 overflow-y-auto divide-y divide-outline-variant"></div>
        <div class="flex justify-between items-center">
            <button type="button" class="${BTN_SECONDARY}" data-role="guest">Sell to a guest</button>
            <button type="button" class="${BTN_SECONDARY}" data-role="toggle-new">New customer</button>
        </div>
        <div data-role="new" class="${startNew ? "" : "hidden"} border-t border-outline-variant pt-4">${customerFormHTML()}</div>`;
    const results = body.querySelector('[data-role="results"]');
    const search = async () => {
        const q = body.querySelector('[data-role="q"]').value.trim();
        const res = await apiJson(`/api/v1/customers?q=${encodeURIComponent(q)}`);
        if (!res.ok) return;
        results.innerHTML = res.data.customers.map(c => `
            <button type="button" data-id="${escapeHTML(c.id)}" class="w-full text-left py-2.5 px-1 hover:bg-surface-container-low flex justify-between gap-4">
                <span><span class="font-semibold text-on-surface">${escapeHTML(c.name)}</span>
                    <span class="block text-xs text-on-surface-variant">${escapeHTML(c.phone || c.email || c.id)}</span></span>
                <span class="text-xs text-right text-on-surface-variant">${c.loyaltyPoints} pts${c.storeCredit ? ` · credit ${money(c.storeCredit)}` : ""}${c.accountBalance ? ` · owes ${money(c.accountBalance)}` : ""}</span>
            </button>`).join("") || `<p class="py-4 text-sm text-on-surface-variant text-center">No customers found.</p>`;
        results.querySelectorAll("[data-id]").forEach(btn => btn.addEventListener("click", () => {
            setSaleCustomer(res.data.customers.find(c => c.id === btn.dataset.id));
            dialog.close();
        }));
    };
    let timer;
    body.querySelector('[data-role="q"]').addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(search, 250); });
    body.querySelector('[data-role="guest"]').addEventListener("click", () => { setSaleCustomer(null); dialog.close(); });
    body.querySelector('[data-role="toggle-new"]').addEventListener("click", () => body.querySelector('[data-role="new"]').classList.toggle("hidden"));
    bindCustomerForm(body, c => { setSaleCustomer(c); dialog.close(); renderCustomersTable(); });
    if (!dialog.open) dialog.showModal();
    search();
}

// =============================================================================
// Extra tenders and deposit sales
// =============================================================================

async function openTenderDialog() {
    if (!needsServer("Gift cards, store credit and points")) return;
    const totals = getOrderTotals();
    const total = round2(totals.total);
    let customer = null;
    if (state.currentCustomer && state.currentCustomer.serverId) {
        const res = await apiJson(`/api/v1/customers/${encodeURIComponent(state.currentCustomer.serverId)}`);
        if (res.ok) { customer = res.data.customer; setSaleCustomer(customer); }
    }
    const store = state.serverStore || {};
    const pointValue = (store.loyalty && store.loyalty.pointValue) || 0.01;
    const minDepositPct = store.layawayMinDepositPercent ?? 20;
    const rows = [];

    elements.paymentDialog.close();
    const { dialog, body } = commerceDialog("tender-dialog", `Take payment · ${money(total)}`, "max-w-xl");
    const methods = [["Cash", "Cash"], ["Card", "Card"], ["Mobile Money", "Mobile Money"], ["QR", "QR payment"], ["Gift Card", "Gift card"]];
    if (customer) {
        if (customer.storeCredit > 0) methods.push(["Store Credit", `Store credit (${money(customer.storeCredit)})`]);
        if (customer.loyaltyPoints > 0) methods.push(["Loyalty Points", `Points (${customer.loyaltyPoints} = ${money(customer.loyaltyPoints * pointValue)})`]);
        if (customer.creditLimit > 0) methods.push(["On Account", `On account (${money(Math.max(0, customer.creditLimit - customer.accountBalance))} left)`]);
    }

    const render = () => {
        const paid = round2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0));
        const layaway = body.querySelector('[data-role="layaway"]') && body.querySelector('[data-role="layaway"]').checked;
        const remaining = round2(total - paid);
        body.querySelector('[data-role="rows"]').innerHTML = rows.map((r, i) => `
            <div class="grid grid-cols-[140px_110px_1fr_32px] gap-2 items-center">
                <span class="text-sm font-semibold text-on-surface">${escapeHTML(r.label)}</span>
                <input type="number" step="0.01" min="0" value="${r.amount}" data-i="${i}" data-k="amount" class="${INPUT} font-mono">
                ${r.method === "Gift Card" ? `<input placeholder="Gift card number" inputmode="numeric" maxlength="20" value="${escapeHTML(r.reference || "")}" data-i="${i}" data-k="reference" class="${INPUT} font-mono">`
                    : r.method === "Card" || r.method === "Mobile Money" || r.method === "QR" ? `<input placeholder="Reference (optional)" maxlength="60" value="${escapeHTML(r.reference || "")}" data-i="${i}" data-k="reference" class="${INPUT}">` : "<span></span>"}
                <button type="button" data-remove="${i}" class="w-8 h-8 rounded hover:bg-surface-container" aria-label="Remove"><span class="material-symbols-outlined text-[18px]">close</span></button>
            </div>`).join("") || `<p class="text-sm text-on-surface-variant">Add how the customer is paying.</p>`;
        body.querySelector('[data-role="status"]').innerHTML = layaway
            ? `Deposit ${money(paid)} · balance due later ${money(Math.max(0, remaining))} · minimum deposit ${money(total * minDepositPct / 100)}`
            : remaining > 0 ? `Still to pay <strong>${money(remaining)}</strong>` : remaining < 0 ? `Change due <strong>${money(-remaining)}</strong>` : "Paid in full";
        body.querySelectorAll("[data-i]").forEach(input => input.addEventListener("change", () => {
            rows[input.dataset.i][input.dataset.k] = input.dataset.k === "amount" ? round2(input.value) : input.value.trim();
            render();
        }));
        body.querySelectorAll("[data-remove]").forEach(btn => btn.addEventListener("click", () => { rows.splice(Number(btn.dataset.remove), 1); render(); }));
    };

    body.innerHTML = `
        ${customer ? `<p class="text-sm text-on-surface-variant">Customer: <span class="font-semibold text-on-surface">${escapeHTML(customer.name)}</span></p>`
            : `<p class="text-sm text-on-surface-variant">Store credit, points, credit accounts and deposits need a customer on the sale. <button type="button" class="text-primary font-semibold hover:underline" data-role="pick">Add customer</button></p>`}
        <div class="flex flex-wrap gap-2">${methods.map(([m, label]) => `<button type="button" data-add="${escapeHTML(m)}" data-label="${escapeHTML(label)}" class="h-9 px-3 rounded-md border border-outline-variant text-sm hover:border-primary">${escapeHTML(label)}</button>`).join("")}</div>
        <div data-role="rows" class="space-y-2"></div>
        ${customer ? `<label class="flex items-center gap-2 text-sm"><input type="checkbox" data-role="layaway"> Take a deposit now; the customer pays the rest later (stock is set aside)</label>` : ""}
        <p class="text-sm" data-role="status"></p>
        <p class="text-sm text-error min-h-[1.25rem]" data-role="error"></p>
        <div class="flex justify-between">
            <button type="button" class="${BTN_SECONDARY}" data-role="back">Back</button>
            <button type="button" class="${BTN_PRIMARY}" data-role="complete">Complete sale</button>
        </div>`;

    body.querySelectorAll("[data-add]").forEach(btn => btn.addEventListener("click", () => {
        const paid = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
        let amount = Math.max(0, round2(total - paid));
        if (btn.dataset.add === "Store Credit") amount = Math.min(amount, customer.storeCredit);
        if (btn.dataset.add === "Loyalty Points") amount = Math.min(amount, Math.floor(customer.loyaltyPoints * pointValue * 100) / 100);
        if (btn.dataset.add === "On Account") amount = Math.min(amount, Math.max(0, customer.creditLimit - customer.accountBalance));
        rows.push({ method: btn.dataset.add, label: btn.dataset.label.replace(/ \(.*\)$/, ""), amount: round2(amount), reference: "" });
        render();
    }));
    const pick = body.querySelector('[data-role="pick"]');
    if (pick) pick.addEventListener("click", () => { dialog.close(); openCustomerPicker(); });
    const layawayBox = body.querySelector('[data-role="layaway"]');
    if (layawayBox) layawayBox.addEventListener("change", render);
    body.querySelector('[data-role="back"]').addEventListener("click", () => { dialog.close(); openCheckoutFlowNow(); });
    body.querySelector('[data-role="complete"]').addEventListener("click", async () => {
        const error = body.querySelector('[data-role="error"]');
        const layaway = layawayBox ? layawayBox.checked : false;
        const payments = rows.filter(r => r.amount > 0).map(r => ({ method: r.method, amount: r.amount, reference: r.reference || undefined }));
        const paid = round2(payments.reduce((s, p) => s + p.amount, 0));
        if (payments.some(p => p.method === "Gift Card" && !p.reference)) { error.textContent = "Enter the gift card number."; return; }
        if (!layaway && paid + 0.009 < total) { error.textContent = `Still ${money(total - paid)} to pay.`; return; }
        const cash = payments.filter(p => p.method === "Cash").reduce((s, p) => s + p.amount, 0);
        if (paid - total > 0.009 && paid - total > cash + 0.009) { error.textContent = "Only cash can be more than the total."; return; }

        // Send the sale first: if a balance or limit is short the server says so and nothing is rung up.
        state.tender = { payments, layaway };
        const record = buildTransactionRecord(getOrderTotals());
        const res = await apiJson("/api/v1/orders", { method: "POST", body: JSON.stringify(record) });
        if (!res.ok) {
            state.tender = null;
            error.textContent = res.data.error || "The server refused this sale.";
            return;
        }
        dialog.close();
        if (layaway) showToast(`Deposit taken. ${money(res.data.order.balanceDue)} due on ${res.data.order.receiptNo}.`, "success");
        finalizeTransaction(); // re-sends the same sale; the server recognises it and returns the receipt number
        state.tender = null;
    });
    render();
    dialog.showModal();
}

// =============================================================================
// Receipts by WhatsApp or email
// =============================================================================

let lastReceipt = null;
const renderReceiptBase = renderReceipt;
renderReceipt = function (tx) {
    lastReceipt = tx;
    renderReceiptBase(tx);
    const contact = document.getElementById("digital-receipt-contact");
    if (contact) contact.value = state.currentCustomer ? (state.currentCustomer.phone || state.currentCustomer.email || "") : "";
};

function localReceiptText(tx) {
    const store = state.serverStore || {};
    return [store.name || "Receipt", tx.receiptNo ? `Receipt ${tx.receiptNo}` : `Sale ${tx.txId}`, new Date(tx.soldAt || Date.now()).toLocaleString(), "",
        ...tx.items.map(i => `${i.qty} x ${i.name}  ${money(i.price * i.qty)}`), "",
        `Subtotal ${money(tx.subtotal)}`, tx.discount ? `Discount -${money(tx.discount)}` : "", `Tax ${money(tx.tax)}`, `TOTAL ${money(tx.total)}`,
        ...(tx.paymentDetails || []).map(p => `${p.method} ${money(p.amount)}`), "", store.receiptFooter || ""].filter(l => l !== null).join("\n");
}

async function sendDigitalReceipt(contact, receiptNoOrTx) {
    let text;
    const receiptNo = typeof receiptNoOrTx === "string" ? receiptNoOrTx : receiptNoOrTx && receiptNoOrTx.receiptNo;
    if (receiptNo && getApiToken() && isOnline()) {
        const res = await apiJson(`/api/v1/orders/${encodeURIComponent(receiptNo)}/receipt-text`);
        if (res.ok) text = res.data.text;
    }
    if (!text && receiptNoOrTx && typeof receiptNoOrTx === "object") text = localReceiptText(receiptNoOrTx);
    if (!text) { showToast("Receipt not found.", "error"); return; }
    const value = contact.trim();
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
        window.open(`mailto:${encodeURIComponent(value)}?subject=${encodeURIComponent("Your receipt")}&body=${encodeURIComponent(text)}`, "_blank");
    } else {
        const digits = value.replace(/[^\d]/g, "");
        if (digits.length < 7) { showToast("Enter a phone number with country code, or an email.", "error"); return; }
        window.open(`https://wa.me/${digits}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
    }
    addLogEntry(`Receipt ${receiptNo || ""} opened for sending.`);
}

// =============================================================================
// Find a sale: refund, exchange, void, take payment, resend receipt
// =============================================================================

renderRefundForm = function (target, order, refunds) {
    const refunded = {};
    refunds.forEach(r => r.lines.forEach(l => { refunded[l.sku] = (refunded[l.sku] || 0) + l.qty; }));
    const statusLabel = { completed: "Completed", partially_refunded: "Part refunded", refunded: "Refunded", voided: "Voided", layaway: "Deposit taken" };
    const actions = [];
    if (order.status === "layaway") actions.push(["pay", "Take payment"]);
    if (["completed", "partially_refunded"].includes(order.status)) actions.push(["refund", "Refund"], ["exchange", "Exchange"]);
    if (["completed", "layaway"].includes(order.status) && !order.refundedTotal) actions.push(["void", "Void"]);
    actions.push(["receipt", "Send receipt"]);
    let active = actions[0][0];

    const lineRows = () => order.items.map(item => {
        const left = item.qty - (refunded[item.sku] || 0);
        return `<tr><td class="${TD}">${escapeHTML(item.name)}<div class="text-xs text-on-surface-variant font-mono">${escapeHTML(item.sku)}</div></td>
            <td class="${TD} text-right font-mono-price">${money(item.price)}</td>
            <td class="${TD} text-right text-on-surface-variant">${item.qty} sold${refunded[item.sku] ? `, ${refunded[item.sku]} back` : ""}</td>
            <td class="${TD} text-right"><input type="number" min="0" max="${left}" value="0" ${left ? "" : "disabled"} data-sku="${escapeHTML(item.sku)}" class="w-16 h-8 px-2 border border-outline-variant rounded text-right font-mono"></td></tr>`;
    }).join("");
    const chosenLines = () => [...target.querySelectorAll("input[data-sku]")].map(i => ({ sku: i.dataset.sku, qty: parseInt(i.value, 10) || 0 })).filter(l => l.qty > 0);
    const linesTable = `<table class="${TABLE}"><thead><tr><th class="${TH}">Item</th><th class="${TH} text-right">Price</th><th class="${TH}"></th><th class="${TH} text-right">Qty back</th></tr></thead><tbody>${lineRows()}</tbody></table>`;
    const done = html => { target.innerHTML = `<div class="p-4 rounded-md bg-primary-container text-on-primary-container text-sm">${html}</div>`; refreshShift(); loadCatalog(); renderReportsTab(); };

    const panels = {
        refund: () => `${linesTable}
            <form class="space-y-3 mt-3" data-role="form">
                <input required maxlength="200" placeholder="Reason (required)" class="${INPUT}" data-f="reason">
                <div class="flex gap-3 items-center flex-wrap">
                    <select class="${INPUT} w-44" data-f="method">${["Cash", "Card", "Mobile Money", "QR", "Store Credit", "Gift Card", ...(order.payments.some(p => p.method === "On Account") ? ["On Account"] : [])].map(m => `<option ${m === ((order.payments[0] || {}).method) ? "selected" : ""}>${m}</option>`).join("")}</select>
                    <input placeholder="Gift card number" class="${INPUT} w-48 font-mono hidden" data-f="reference">
                    <label class="flex items-center gap-2 text-sm"><input type="checkbox" checked data-f="restock"> Put items back in stock</label>
                </div>
                ${order.customerId ? "" : `<p class="text-xs text-on-surface-variant">Store credit needs a customer on the sale.</p>`}
                <div class="flex justify-end"><button type="submit" class="${BTN_PRIMARY}">Refund</button></div>
            </form>`,
        exchange: () => `${linesTable}
            <form class="space-y-3 mt-3" data-role="form">
                <div class="flex gap-2"><select class="${INPUT}" data-f="newSku">${state.products.map(p => `<option value="${escapeHTML(p.sku)}">${escapeHTML(p.name)} · ${money(p.price)}</option>`).join("")}</select>
                    <input type="number" min="1" value="1" class="${INPUT} w-20" data-f="newQty"><button type="button" class="${BTN_SECONDARY}" data-role="add-new">Add</button></div>
                <div data-role="new-items" class="text-sm text-on-surface-variant">No new items yet.</div>
                <input maxlength="200" placeholder="Reason" class="${INPUT}" data-f="reason">
                <div class="grid grid-cols-2 gap-2">
                    <label class="text-sm">If the customer pays more
                        <select class="${INPUT} mt-1" data-f="payMethod">${["Cash", "Card", "Mobile Money", "QR"].map(m => `<option>${m}</option>`).join("")}</select></label>
                    <label class="text-sm">If the customer gets money back
                        <select class="${INPUT} mt-1" data-f="balanceMethod">${["Cash", "Card", "Mobile Money", "Store Credit", ...(order.payments.some(p => p.method === "On Account") ? ["On Account"] : [])].map(m => `<option>${m}</option>`).join("")}</select></label>
                </div>
                <div class="flex justify-end"><button type="submit" class="${BTN_PRIMARY}">Exchange</button></div>
            </form>`,
        void: () => `<p class="text-sm text-on-surface-variant">Voiding cancels the whole sale as if it never happened: stock, gift cards, credit and points go back. Only sales from the current open shift with nothing refunded can be voided.</p>
            <form class="space-y-3" data-role="form"><input required maxlength="200" placeholder="Reason (required)" class="${INPUT}" data-f="reason">
            <div class="flex justify-end"><button type="submit" class="${BTN_PRIMARY} bg-error">Void sale</button></div></form>`,
        pay: () => `<p class="text-sm">Balance due: <strong>${money(order.balanceDue)}</strong></p>
            <form class="flex gap-2" data-role="form">
                <select class="${INPUT} w-40" data-f="method">${["Cash", "Card", "Mobile Money", "QR"].map(m => `<option>${m}</option>`).join("")}</select>
                <input type="number" step="0.01" min="0.01" required value="${order.balanceDue}" class="${INPUT} font-mono" data-f="amount">
                <button type="submit" class="${BTN_PRIMARY}">Take payment</button></form>`,
        receipt: () => `<form class="flex gap-2" data-role="form"><input required placeholder="WhatsApp number with country code, or email" class="${INPUT}" data-f="contact">
            <button type="submit" class="${BTN_PRIMARY}">Send</button></form>`
    };

    const draw = () => {
        target.innerHTML = `
            <div class="text-sm text-on-surface-variant mb-2">Sale <span class="font-mono text-on-surface">${escapeHTML(order.receiptNo)}</span> · ${escapeHTML(new Date(order.soldAt).toLocaleString())} · ${money(order.total)} · ${escapeHTML(statusLabel[order.status] || order.status)}${order.customer && order.customer !== "Guest" ? ` · ${escapeHTML(order.customer)}` : ""}</div>
            ${tabsHTML(actions, active)}
            <div data-role="panel">${panels[active]()}</div>`;
        target.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => { active = b.dataset.tab; draw(); }));
        const form = target.querySelector('[data-role="form"]');
        const f = k => form.querySelector(`[data-f="${k}"]`);
        if (active === "refund") {
            f("method").addEventListener("change", () => f("reference").classList.toggle("hidden", f("method").value !== "Gift Card"));
            f("method").dispatchEvent(new Event("change"));
        }
        const newItems = [];
        if (active === "exchange") {
            form.querySelector('[data-role="add-new"]').addEventListener("click", () => {
                const qty = parseInt(f("newQty").value, 10) || 1;
                const existing = newItems.find(i => i.sku === f("newSku").value);
                if (existing) existing.qty += qty; else newItems.push({ sku: f("newSku").value, qty });
                form.querySelector('[data-role="new-items"]').innerHTML = newItems.map(i => {
                    const p = state.products.find(x => x.sku === i.sku);
                    return `${escapeHTML(p ? p.name : i.sku)} × ${i.qty}`;
                }).join("<br>");
            });
        }
        form.addEventListener("submit", async e => {
            e.preventDefault();
            const receipt = encodeURIComponent(order.receiptNo);
            if (active === "receipt") { sendDigitalReceipt(f("contact").value, order.receiptNo); return; }
            if (active === "pay") {
                const res = await apiJson(`/api/v1/orders/${receipt}/payments`, { method: "POST", body: JSON.stringify({ registerId: REGISTER_ID, payments: [{ method: f("method").value, amount: Number(f("amount").value) }] }) });
                if (!res.ok) { showToast(res.data.error || "Payment refused.", "error"); return; }
                done(res.data.order.status === "completed" ? `Paid in full. The customer can take the goods.${res.data.change ? ` Change ${money(res.data.change)}.` : ""}` : `Payment taken. ${money(res.data.order.balanceDue)} still due.`);
                return;
            }
            if (active === "void") {
                const res = await withApproval("Manager", `Voiding ${order.receiptNo}`, token =>
                    apiJson(`/api/v1/orders/${receipt}/void`, { method: "POST", body: JSON.stringify({ reason: f("reason").value.trim() }), approvalToken: token }));
                if (!res) return;
                if (!res.ok) { showToast(res.data.error || "Void refused.", "error"); return; }
                done(`Sale ${escapeHTML(order.receiptNo)} voided. Give back any cash taken (${money(order.payments.filter(p => p.method === "Cash").reduce((s, p) => s + p.amount, 0) - (order.change || 0))}).`);
                return;
            }
            const lines = chosenLines();
            if (!lines.length) { showToast("Set a quantity for at least one item.", "info"); return; }
            if (active === "refund") {
                const payload = { lines, reason: f("reason").value.trim(), method: f("method").value, reference: f("reference").value.trim() || undefined, restock: f("restock").checked, registerId: REGISTER_ID };
                const res = await withApproval("Manager", `Refund on ${order.receiptNo}`, token =>
                    apiJson(`/api/v1/orders/${receipt}/refund`, { method: "POST", body: JSON.stringify(payload), approvalToken: token }));
                if (!res) return;
                if (!res.ok) { showToast(res.data.error || "Refund refused.", "error"); return; }
                const r = res.data.refund;
                addLogEntry(`Refund ${r.refundNo} of ${money(r.amount)} on ${order.receiptNo}.`);
                done(`Refund <span class="font-mono">${escapeHTML(r.refundNo)}</span>: ${r.method === "Store Credit" ? `${money(r.amount)} added to store credit` : r.method === "Gift Card" ? `${money(r.amount)} loaded on the gift card` : r.method === "On Account" ? `${money(r.amount)} taken off what the customer owes` : `give the customer <strong>${money(r.amount)}</strong> by ${escapeHTML(r.method)}`}.`);
                return;
            }
            if (active === "exchange") {
                if (!newItems.length) { showToast("Add the new items.", "info"); return; }
                // Price the swap first so the customer knows what to pay.
                const returnValue = lines.reduce((s, l) => {
                    const item = order.items.find(i => i.sku === l.sku);
                    return s + item.price * l.qty * (1 - (order.discount || 0) / (order.subtotal || 1)) * (1 + (order.taxRate || 0) / 100);
                }, 0);
                const quote = await apiJson("/api/v1/orders/quote", { method: "POST", body: JSON.stringify({ items: newItems }) });
                if (!quote.ok) { showToast(quote.data.error || "Could not price the new items.", "error"); return; }
                const difference = round2(quote.data.quote.total - returnValue);
                const payload = {
                    returnLines: lines, items: newItems, reason: f("reason").value.trim() || "Exchange", registerId: REGISTER_ID,
                    balanceMethod: f("balanceMethod").value,
                    payments: difference > 0.009 ? [{ method: f("payMethod").value, amount: difference }] : []
                };
                const ok = await showCustomConfirm("Exchange items?", difference > 0.009 ? `The customer pays about ${money(difference)} by ${payload.payments[0].method}.` : `The customer gets about ${money(-difference)} back by ${payload.balanceMethod}.`, "Exchange", "Cancel", "info");
                if (!ok) return;
                const res = await withApproval("Manager", `Exchange on ${order.receiptNo}`, token =>
                    apiJson(`/api/v1/orders/${receipt}/exchange`, { method: "POST", body: JSON.stringify(payload), approvalToken: token }));
                if (!res) return;
                if (!res.ok) { showToast(res.data.error || "Exchange refused.", "error"); return; }
                done(`Exchange done. New receipt <span class="font-mono">${escapeHTML(res.data.order.receiptNo)}</span>. ${res.data.owedBack ? `Give the customer <strong>${money(res.data.owedBack)}</strong> by ${escapeHTML(payload.balanceMethod)}.` : ""}`);
            }
        });
    };
    draw();
};

// =============================================================================
// Customers tab (server records)
// =============================================================================

const renderCustomersTableLocal = renderCustomersTable;
renderCustomersTable = function () {
    if (!getApiToken() || !isOnline()) { renderCustomersTableLocal(); return; }
    const body = document.getElementById("customers-list-body");
    apiJson(`/api/v1/customers?q=${encodeURIComponent(state.searchQuery || "")}`).then(res => {
        if (!res.ok) return;
        body.innerHTML = res.data.customers.map(c => `
            <tr class="hover:bg-surface-container-low align-middle">
                <td class="p-4 pl-6"><div class="font-semibold text-on-surface">${escapeHTML(c.name)}</div><div class="text-xs text-on-surface-variant font-mono">${escapeHTML(c.id)}</div></td>
                <td class="p-4 text-on-surface-variant">${escapeHTML(c.phone || "")}<div class="text-xs">${escapeHTML(c.email || "")}</div></td>
                <td class="p-4 text-right font-mono-price">${c.loyaltyPoints}</td>
                <td class="p-4 text-right font-mono-price">${c.storeCredit ? money(c.storeCredit) : "—"}${c.accountBalance ? `<div class="text-xs text-error">owes ${money(c.accountBalance)}</div>` : ""}</td>
                <td class="p-4 pr-6 text-center whitespace-nowrap">
                    <button class="text-primary font-semibold hover:underline text-sm mr-3" data-select="${escapeHTML(c.id)}">Select</button>
                    <button class="text-on-surface-variant hover:text-primary text-sm" data-details="${escapeHTML(c.id)}">Details</button>
                </td>
            </tr>`).join("") || `<tr><td colspan="5" class="p-8 text-center text-on-surface-variant">No customers yet. Add one with New Customer.</td></tr>`;
        body.querySelectorAll("[data-select]").forEach(b => b.addEventListener("click", () => {
            setSaleCustomer(res.data.customers.find(c => c.id === b.dataset.select));
            switchTab("sales");
        }));
        body.querySelectorAll("[data-details]").forEach(b => b.addEventListener("click", () => openCustomerDetails(b.dataset.details)));
    });
};

async function openCustomerDetails(id) {
    const res = await apiJson(`/api/v1/customers/${encodeURIComponent(id)}`);
    if (!res.ok) { showToast(res.data.error || "Customer not found.", "error"); return; }
    const { customer: c, stats, orders, ledger } = res.data;
    const manager = hasRoleAtLeast("Manager");
    const { dialog, body } = commerceDialog("customer-details", c.name, "max-w-3xl");
    body.innerHTML = `
        <div class="grid grid-cols-4 gap-3 text-sm">
            <div class="border border-outline-variant rounded-md p-3"><div class="text-on-surface-variant text-xs">Visits</div><div class="font-semibold">${stats.visits}</div></div>
            <div class="border border-outline-variant rounded-md p-3"><div class="text-on-surface-variant text-xs">Spent</div><div class="font-semibold font-mono-price">${money(stats.totalSpent)}</div></div>
            <div class="border border-outline-variant rounded-md p-3"><div class="text-on-surface-variant text-xs">Points · credit</div><div class="font-semibold">${c.loyaltyPoints} · ${money(c.storeCredit)}</div></div>
            <div class="border border-outline-variant rounded-md p-3"><div class="text-on-surface-variant text-xs">Owes · limit</div><div class="font-semibold ${c.accountBalance ? "text-error" : ""}">${money(c.accountBalance)} · ${money(c.creditLimit)}</div></div>
        </div>
        ${stats.favourites.length ? `<p class="text-sm text-on-surface-variant">Buys most: ${stats.favourites.map(f => `${escapeHTML(f.name)} (${f.qty})`).join(", ")}</p>` : ""}
        ${c.accountBalance > 0 ? `
        <form class="flex gap-2 items-end" data-role="repay">
            <label class="text-sm flex-1">Take a repayment<input type="number" step="0.01" min="0.01" max="${c.accountBalance}" required value="${c.accountBalance}" class="${INPUT} mt-1 font-mono" data-f="amount"></label>
            <select class="${INPUT} w-40" data-f="method">${["Cash", "Card", "Mobile Money", "QR"].map(m => `<option>${m}</option>`).join("")}</select>
            <button class="${BTN_PRIMARY}">Record</button>
        </form>` : ""}
        ${manager ? priceGroupForm(c.group) : ""}
        ${manager ? `
        <div class="grid grid-cols-2 gap-4 border-t border-outline-variant pt-4">
            <form class="space-y-2" data-role="limit"><label class="text-sm">Credit limit (0 = no credit account)<input type="number" step="0.01" min="0" value="${c.creditLimit}" class="${INPUT} mt-1 font-mono" data-f="limit"></label><button class="${BTN_SECONDARY}">Save limit</button></form>
            <form class="space-y-2" data-role="credit"><label class="text-sm">Add or remove store credit<input type="number" step="0.01" required placeholder="e.g. 10 or -5" class="${INPUT} mt-1 font-mono" data-f="amount"></label>
                <input required maxlength="200" placeholder="Reason" class="${INPUT}" data-f="reason"><button class="${BTN_SECONDARY}">Apply</button></form>
        </div>` : ""}
        <h4 class="text-sm font-semibold mt-2">Purchases</h4>
        <table class="${TABLE}"><thead><tr><th class="${TH}">Receipt</th><th class="${TH}">Date</th><th class="${TH}">Items</th><th class="${TH} text-right">Total</th><th class="${TH}">Status</th></tr></thead><tbody>
        ${orders.map(o => `<tr><td class="${TD} font-mono"><button class="text-primary hover:underline" data-receipt="${escapeHTML(o.receiptNo)}">${escapeHTML(o.receiptNo)}</button></td><td class="${TD}">${escapeHTML(new Date(o.soldAt).toLocaleDateString())}</td><td class="${TD} text-on-surface-variant">${escapeHTML(o.items)}</td><td class="${TD} text-right font-mono-price">${money(o.total)}</td><td class="${TD} text-xs">${escapeHTML(o.status.replace("_", " "))}${o.balanceDue ? ` · ${money(o.balanceDue)} due` : ""}</td></tr>`).join("") || emptyRow(5, "No purchases yet.")}
        </tbody></table>
        <h4 class="text-sm font-semibold mt-2">Points, credit and account history</h4>
        <table class="${TABLE}"><tbody>
        ${ledger.slice(0, 30).map(e => `<tr><td class="${TD} text-xs">${escapeHTML(new Date(e.at).toLocaleString())}</td><td class="${TD}">${escapeHTML(e.note)}</td><td class="${TD} text-right font-mono">${e.type === "points" ? `${e.delta > 0 ? "+" : ""}${e.delta} pts` : `${e.delta > 0 ? "+" : ""}${money(e.delta)}${e.type === "account" ? " owed" : ""}`}</td><td class="${TD} text-xs text-on-surface-variant">${escapeHTML(e.reference || "")}</td></tr>`).join("") || emptyRow(4, "Nothing yet.")}
        </tbody></table>`;
    const reopen = () => { openCustomerDetails(id); renderCustomersTable(); };
    const bind = (role, run) => { const form = body.querySelector(`[data-role="${role}"]`); if (form) form.addEventListener("submit", e => { e.preventDefault(); run(k => form.querySelector(`[data-f="${k}"]`).value); }); };
    bind("repay", async f => {
        const r = await takeOutsidePayment(`/api/v1/customers/${encodeURIComponent(id)}/repayments`, { amount: Number(f("amount")), method: f("method"), registerId: REGISTER_ID }, `A ${f("method").toLowerCase()} repayment`, c.phone || "");
        if (!r) return;
        if (!r.ok) { showToast(r.data.error || "Repayment refused.", "error"); return; }
        showToast(`Repayment ${r.data.reference} recorded.`, "success"); refreshShift(); reopen();
    });
    bind("group", async f => {
        const group = matchPriceGroup(f("group"));
        const r = await apiJson(`/api/v1/customers/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ group }) });
        if (!r.ok) { showToast(r.data.error || "Could not save.", "error"); return; }
        showToast(group ? `${c.name} now gets ${group} prices.` : `${c.name} pays normal prices.`, "success");
        if (state.currentCustomer && state.currentCustomer.serverId === id) { state.currentCustomer.group = group || null; renderCart(); }
        reopen();
    });
    bind("limit", async f => {
        const r = await apiJson(`/api/v1/customers/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ creditLimit: Number(f("limit")) }) });
        if (!r.ok) { showToast(r.data.error || "Could not save.", "error"); return; }
        showToast("Credit limit saved.", "success"); reopen();
    });
    bind("credit", async f => {
        const r = await apiJson(`/api/v1/customers/${encodeURIComponent(id)}/store-credit`, { method: "POST", body: JSON.stringify({ amount: Number(f("amount")), reason: f("reason") }) });
        if (!r.ok) { showToast(r.data.error || "Could not change credit.", "error"); return; }
        showToast("Store credit updated.", "success"); reopen();
    });
    body.querySelectorAll("[data-receipt]").forEach(b => b.addEventListener("click", () => { dialog.close(); openRefundDialog(b.dataset.receipt); }));
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// Gift cards
// =============================================================================

function openGiftCards() {
    if (!needsServer("Gift cards")) return;
    const { dialog, body } = commerceDialog("giftcard-dialog", "Gift cards", "max-w-md");
    body.innerHTML = `
        <form class="space-y-2" data-role="sell">
            <h4 class="text-sm font-semibold">Sell a gift card</h4>
            <div class="flex gap-2"><input type="number" step="0.01" min="1" required placeholder="Amount" class="${INPUT} font-mono" data-f="amount">
                <select class="${INPUT} w-40" data-f="method">${["Cash", "Card", "Mobile Money", "QR"].map(m => `<option>${m}</option>`).join("")}</select></div>
            <label class="text-sm block">Expires (optional)<input type="date" class="${INPUT} mt-1" data-f="expires"></label>
            <button class="${BTN_PRIMARY}">Sell card</button>
        </form>
        <div data-role="issued"></div>
        <form class="space-y-2 border-t border-outline-variant pt-4" data-role="check">
            <h4 class="text-sm font-semibold">Check a balance</h4>
            <div class="flex gap-2"><input required inputmode="numeric" maxlength="20" placeholder="Card number" class="${INPUT} font-mono" data-f="code"><button class="${BTN_SECONDARY}">Check</button></div>
            <p class="text-sm" data-role="balance"></p>
        </form>`;
    const sell = body.querySelector('[data-role="sell"]');
    sell.addEventListener("submit", async e => {
        e.preventDefault();
        const f = k => sell.querySelector(`[data-f="${k}"]`).value;
        const res = await takeOutsidePayment("/api/v1/gift-cards", { amount: Number(f("amount")), method: f("method"), expiresOn: f("expires") || undefined, registerId: REGISTER_ID }, `A gift card paid by ${f("method").toLowerCase()}`);
        if (!res) return;
        if (!res.ok) { showToast(res.data.error || "Could not sell the card.", "error"); return; }
        const card = res.data.giftCard;
        const number = card.number.replace(/(\d{4})(?=\d)/g, "$1 ");
        body.querySelector('[data-role="issued"]').innerHTML = `
            <div class="p-4 rounded-md border border-primary bg-primary-container/40 text-sm space-y-2">
                <div>Card for <strong>${money(card.balance)}</strong>. Write or print this number for the customer. It is shown only once.</div>
                <div class="font-mono text-lg tracking-wider">${escapeHTML(number)}</div>
                <button type="button" class="${BTN_SECONDARY}" data-role="print">Print card slip</button>
            </div>`;
        body.querySelector('[data-role="print"]').addEventListener("click", () => printReport("Gift card", `<p>Gift card</p><h2 style="font-family:monospace">${escapeHTML(number)}</h2><p>Value ${escapeHTML(money(card.balance))}${card.expiresOn ? ` · expires ${escapeHTML(card.expiresOn)}` : ""}</p>`));
        refreshShift();
        sell.reset();
    });
    const check = body.querySelector('[data-role="check"]');
    check.addEventListener("submit", async e => {
        e.preventDefault();
        const res = await apiJson("/api/v1/gift-cards/balance", { method: "POST", body: JSON.stringify({ code: check.querySelector('[data-f="code"]').value.replace(/\s/g, "") }) });
        check.querySelector('[data-role="balance"]').innerHTML = res.ok
            ? `Card ${escapeHTML(res.data.giftCard.code)}: <strong>${money(res.data.giftCard.balance)}</strong> left${res.data.giftCard.expiresOn ? ` · expires ${escapeHTML(res.data.giftCard.expiresOn)}` : ""}`
            : `<span class="text-error">${escapeHTML(res.data.error || "Not found")}</span>`;
    });
    if (!dialog.open) dialog.showModal();
}

// =============================================================================
// Back office (managers)
// =============================================================================

const BACKOFFICE_TABS = [["alerts", "Alerts"], ["reorder", "Reorder"], ["orders", "Purchase orders"], ["suppliers", "Suppliers"], ["count", "Stock count"], ["exports", "Exports"]];

async function openBackOffice(tab = "alerts") {
    if (!needsServer("The back office")) return;
    const { dialog, body } = commerceDialog("backoffice-dialog", "Back office", "max-w-5xl");
    body.innerHTML = `${tabsHTML(BACKOFFICE_TABS, tab)}<div data-role="panel"><p class="text-sm text-on-surface-variant">Loading…</p></div>`;
    body.querySelectorAll("[data-tab]").forEach(b => b.addEventListener("click", () => openBackOffice(b.dataset.tab)));
    if (!dialog.open) dialog.showModal();
    const panel = body.querySelector('[data-role="panel"]');
    await ({ alerts: boAlerts, reorder: boReorder, orders: boOrders, suppliers: boSuppliers, count: boCount, exports: boExports })[tab](panel);
}

async function boAlerts(panel) {
    const res = await apiJson("/api/v1/alerts");
    if (!res.ok) { panel.innerHTML = `<p class="text-error text-sm">${escapeHTML(res.data.error || "Could not load alerts")}</p>`; return; }
    const label = { refund: "Refund", void: "Void", discount: "Discount", stock_adjustment: "Stock", cash_variance: "Cash", price_variance: "Price", pattern: "Pattern", low_stock: "Low stock", expiring: "Expiring", expired: "Expired", over_limit: "Credit" };
    panel.innerHTML = `
        <h4 class="text-sm font-semibold">To review</h4>
        <table class="${TABLE}"><tbody>${res.data.alerts.map(a => `<tr><td class="${TD} w-24"><span class="text-xs font-semibold px-1.5 py-0.5 rounded bg-error-container text-on-error-container">${escapeHTML(label[a.type] || a.type)}</span></td>
            <td class="${TD}">${escapeHTML(a.message)}<div class="text-xs text-on-surface-variant">${escapeHTML(new Date(a.at).toLocaleString())} · ${escapeHTML(a.userName || "")}</div></td>
            <td class="${TD} text-right"><button class="${BTN_SECONDARY} h-8" data-ack="${escapeHTML(a.id)}">Reviewed</button></td></tr>`).join("") || emptyRow(3, "Nothing unusual.")}</tbody></table>
        <h4 class="text-sm font-semibold mt-4">Stock and accounts right now</h4>
        <table class="${TABLE}"><tbody>${res.data.live.map(a => `<tr><td class="${TD} w-24"><span class="text-xs font-semibold px-1.5 py-0.5 rounded bg-surface-container-high">${escapeHTML(label[a.type] || a.type)}</span></td><td class="${TD}">${escapeHTML(a.message)}</td></tr>`).join("") || emptyRow(2, "All fine.")}</tbody></table>
        <p class="text-xs text-on-surface-variant mt-2">Alerts fire on refunds of ${money(res.data.settings.refundAmount)} or more, discounts of ${res.data.settings.discountPercent}% or more, stock changes of ${res.data.settings.adjustmentUnits}+ units or for theft/damage, cash variances of ${money(res.data.settings.varianceAmount)} or more, every void, and more than ${res.data.settings.refundsPerCashierPerDay} refunds or voids by one person in a day.</p>`;
    panel.querySelectorAll("[data-ack]").forEach(b => b.addEventListener("click", async () => {
        const r = await apiJson(`/api/v1/alerts/${encodeURIComponent(b.dataset.ack)}/ack`, { method: "POST" });
        if (r.ok) { boAlerts(panel); refreshAlertBadge(); }
    }));
}

async function boReorder(panel) {
    const [res, sup] = await Promise.all([apiJson("/api/v1/reorder-suggestions"), apiJson("/api/v1/suppliers")]);
    if (!res.ok) return;
    const suppliers = sup.ok ? sup.data.suppliers : [];
    panel.innerHTML = `
        <p class="text-sm text-on-surface-variant">Based on the last 30 days of sales, each supplier's lead time plus two weeks of cover, and what's already on order.</p>
        <table class="${TABLE}"><thead><tr><th class="${TH}"></th><th class="${TH}">Product</th><th class="${TH} text-right">In stock</th><th class="${TH} text-right">Sold / day</th><th class="${TH} text-right">Days left</th><th class="${TH} text-right">On order</th><th class="${TH} text-right">Order</th></tr></thead><tbody>
        ${res.data.suggestions.map(s => `<tr><td class="${TD}"><input type="checkbox" data-sku="${escapeHTML(s.sku)}" checked></td><td class="${TD}">${escapeHTML(s.name)}${s.urgent ? ' <span class="text-xs text-error font-semibold">urgent</span>' : ""}</td>
            <td class="${TD} text-right">${s.stock}</td><td class="${TD} text-right">${s.perDay}</td><td class="${TD} text-right">${s.daysLeft ?? "—"}</td><td class="${TD} text-right">${s.onOrder}</td>
            <td class="${TD} text-right"><input type="number" min="1" value="${s.suggestedQty}" data-qty="${escapeHTML(s.sku)}" class="w-20 h-8 px-2 border border-outline-variant rounded text-right font-mono"></td></tr>`).join("") || emptyRow(7, "Nothing needs ordering.")}
        </tbody></table>
        ${res.data.suggestions.length ? `<div class="flex gap-2 justify-end items-center">${suppliers.length ? `<select class="${INPUT} w-64" data-role="supplier">${suppliers.map(s => `<option value="${escapeHTML(s.id)}">${escapeHTML(s.name)}</option>`).join("")}</select>
            <button class="${BTN_PRIMARY}" data-role="create">Draft purchase order</button>` : `<span class="text-sm text-on-surface-variant">Add a supplier first.</span>`}</div>` : ""}`;
    const create = panel.querySelector('[data-role="create"]');
    if (create) create.addEventListener("click", async () => {
        const lines = [...panel.querySelectorAll("input[data-sku]:checked")].map(c => ({ sku: c.dataset.sku, qty: parseInt(panel.querySelector(`[data-qty="${c.dataset.sku}"]`).value, 10) || 1 }));
        if (!lines.length) return;
        const r = await apiJson("/api/v1/purchase-orders", { method: "POST", body: JSON.stringify({ supplierId: panel.querySelector('[data-role="supplier"]').value, lines }) });
        if (!r.ok) { showToast(r.data.error || "Could not create the order.", "error"); return; }
        showToast(`${r.data.purchaseOrder.poNo} drafted.`, "success");
        openBackOffice("orders");
    });
}

async function boOrders(panel, openId = null) {
    const [res, sup] = await Promise.all([apiJson("/api/v1/purchase-orders"), apiJson("/api/v1/suppliers")]);
    if (!res.ok) return;
    const suppliers = sup.ok ? sup.data.suppliers : [];
    const statusLabel = { draft: "Draft", ordered: "Sent", partially_received: "Part received", received: "Received", cancelled: "Cancelled" };
    panel.innerHTML = `
        <div class="grid grid-cols-[1fr_1.3fr] gap-6">
            <div>
                <table class="${TABLE}"><thead><tr><th class="${TH}">Order</th><th class="${TH}">Supplier</th><th class="${TH} text-right">Value</th><th class="${TH}">Status</th></tr></thead><tbody>
                ${res.data.purchaseOrders.map(p => `<tr class="cursor-pointer hover:bg-surface-container-low" data-po="${escapeHTML(p.poNo)}"><td class="${TD} font-mono">${escapeHTML(p.poNo)}</td><td class="${TD}">${escapeHTML(p.supplierName)}</td><td class="${TD} text-right font-mono-price">${money(p.total)}</td><td class="${TD} text-xs">${statusLabel[p.status] || escapeHTML(p.status)}</td></tr>`).join("") || emptyRow(4, "No purchase orders yet.")}
                </tbody></table>
                ${suppliers.length ? `<form class="mt-4 space-y-2 border-t border-outline-variant pt-3" data-role="new">
                    <h4 class="text-sm font-semibold">New purchase order</h4>
                    <select class="${INPUT}" data-f="supplier">${suppliers.map(s => `<option value="${escapeHTML(s.id)}">${escapeHTML(s.name)}</option>`).join("")}</select>
                    <div class="flex gap-2"><select class="${INPUT}" data-f="sku">${state.products.filter(hasOwnStock).map(p => `<option value="${escapeHTML(p.sku)}">${escapeHTML(p.name)}</option>`).join("")}</select>
                        <input type="number" min="1" value="10" class="${INPUT} w-20" data-f="qty"><button type="button" class="${BTN_SECONDARY}" data-role="add">Add</button></div>
                    <div class="text-sm text-on-surface-variant" data-role="lines">No items yet.</div>
                    <button class="${BTN_PRIMARY}">Draft order</button>
                </form>` : `<p class="text-sm text-on-surface-variant mt-3">Add a supplier to start ordering.</p>`}
            </div>
            <div data-role="detail" class="text-sm text-on-surface-variant">Choose an order to see it, send it or receive goods.</div>
        </div>`;
    panel.querySelectorAll("[data-po]").forEach(row => row.addEventListener("click", () => showPo(row.dataset.po)));
    const form = panel.querySelector('[data-role="new"]');
    if (form) {
        const lines = [];
        const f = k => form.querySelector(`[data-f="${k}"]`);
        form.querySelector('[data-role="add"]').addEventListener("click", () => {
            const existing = lines.find(l => l.sku === f("sku").value);
            const qty = parseInt(f("qty").value, 10) || 1;
            if (existing) existing.qty += qty; else lines.push({ sku: f("sku").value, qty });
            form.querySelector('[data-role="lines"]').innerHTML = lines.map(l => `${escapeHTML((state.products.find(p => p.sku === l.sku) || {}).name || l.sku)} × ${l.qty}`).join("<br>");
        });
        form.addEventListener("submit", async e => {
            e.preventDefault();
            if (!lines.length) { showToast("Add at least one item.", "info"); return; }
            const r = await apiJson("/api/v1/purchase-orders", { method: "POST", body: JSON.stringify({ supplierId: f("supplier").value, lines }) });
            if (!r.ok) { showToast(r.data.error || "Could not create the order.", "error"); return; }
            boOrders(panel, r.data.purchaseOrder.poNo);
        });
    }

    async function showPo(id) {
        const r = await apiJson(`/api/v1/purchase-orders/${encodeURIComponent(id)}`);
        if (!r.ok) return;
        const po = r.data.purchaseOrder;
        const detail = panel.querySelector('[data-role="detail"]');
        const receiving = ["ordered", "partially_received"].includes(po.status);
        detail.innerHTML = `
            <div class="text-on-surface"><span class="font-mono font-semibold">${escapeHTML(po.poNo)}</span> · ${escapeHTML(po.supplierName)} · ${statusLabel[po.status]}${po.expectedOn ? ` · expected ${escapeHTML(po.expectedOn)}` : ""}</div>
            <table class="${TABLE} mt-2"><thead><tr><th class="${TH}">Item</th><th class="${TH} text-right">Ordered</th><th class="${TH} text-right">Received</th><th class="${TH} text-right">Unit cost</th>${receiving ? `<th class="${TH} text-right">Arrived</th><th class="${TH}">Batch / lot</th><th class="${TH}">Expires</th>` : ""}</tr></thead><tbody>
            ${po.lines.map(l => `<tr><td class="${TD}">${escapeHTML(l.name)}</td><td class="${TD} text-right">${l.qty}</td><td class="${TD} text-right">${l.received}</td><td class="${TD} text-right font-mono-price">${money(l.cost)}</td>
                ${receiving ? `<td class="${TD} text-right"><input type="number" min="0" max="${l.qty - l.received}" value="${l.qty - l.received}" data-recv="${escapeHTML(l.sku)}" class="w-16 h-8 px-2 border border-outline-variant rounded text-right font-mono"></td>
                <td class="${TD}"><input maxlength="40" data-batch="${escapeHTML(l.sku)}" class="w-24 h-8 px-2 border border-outline-variant rounded"></td>
                <td class="${TD}"><input type="date" data-exp="${escapeHTML(l.sku)}" class="h-8 px-1 border border-outline-variant rounded"></td>` : ""}</tr>`).join("")}
            </tbody></table>
            <div class="flex gap-2 justify-end mt-3">
                ${po.status === "draft" ? `<button class="${BTN_SECONDARY}" data-status="cancelled">Cancel</button><button class="${BTN_PRIMARY}" data-status="ordered">Mark as sent</button>` : ""}
                ${po.status === "ordered" ? `<button class="${BTN_SECONDARY}" data-status="cancelled">Cancel</button>` : ""}
                ${receiving ? `<button class="${BTN_PRIMARY}" data-role="receive">Receive goods</button>` : ""}
            </div>`;
        detail.querySelectorAll("[data-status]").forEach(b => b.addEventListener("click", async () => {
            const u = await apiJson(`/api/v1/purchase-orders/${encodeURIComponent(po.poNo)}`, { method: "PUT", body: JSON.stringify({ status: b.dataset.status }) });
            if (!u.ok) { showToast(u.data.error || "Could not update.", "error"); return; }
            boOrders(panel, po.poNo);
        }));
        const receive = detail.querySelector('[data-role="receive"]');
        if (receive) receive.addEventListener("click", async () => {
            const lines = po.lines.map(l => ({
                sku: l.sku, qty: parseInt(detail.querySelector(`[data-recv="${l.sku}"]`).value, 10) || 0,
                batch: detail.querySelector(`[data-batch="${l.sku}"]`).value.trim() || undefined,
                expiresOn: detail.querySelector(`[data-exp="${l.sku}"]`).value || undefined
            })).filter(l => l.qty > 0);
            const u = await apiJson(`/api/v1/purchase-orders/${encodeURIComponent(po.poNo)}/receive`, { method: "POST", body: JSON.stringify({ lines }) });
            if (!u.ok) { showToast(u.data.error || "Could not receive.", "error"); return; }
            showToast("Goods received and added to stock.", "success");
            loadCatalog();
            boOrders(panel, po.poNo);
        });
    }
    if (openId) showPo(openId);
}

async function boSuppliers(panel) {
    const res = await apiJson("/api/v1/suppliers");
    if (!res.ok) return;
    panel.innerHTML = `
        <table class="${TABLE}"><thead><tr><th class="${TH}">Supplier</th><th class="${TH}">Contact</th><th class="${TH} text-right">Lead time</th></tr></thead><tbody>
        ${res.data.suppliers.map(s => `<tr><td class="${TD}">${escapeHTML(s.name)}<div class="text-xs text-on-surface-variant font-mono">${escapeHTML(s.id)}</div></td><td class="${TD}">${escapeHTML([s.contact, s.phone, s.email].filter(Boolean).join(" · "))}</td><td class="${TD} text-right">${s.leadTimeDays} days</td></tr>`).join("") || emptyRow(3, "No suppliers yet.")}
        </tbody></table>
        <form class="grid grid-cols-2 gap-2 border-t border-outline-variant pt-4" data-role="form">
            <input required maxlength="120" placeholder="Supplier name" class="${INPUT}" data-f="name">
            <input maxlength="120" placeholder="Contact person" class="${INPUT}" data-f="contact">
            <input maxlength="30" placeholder="Phone" class="${INPUT}" data-f="phone">
            <input maxlength="120" type="email" placeholder="Email" class="${INPUT}" data-f="email">
            <label class="text-sm">Lead time (days)<input type="number" min="0" max="365" value="7" class="${INPUT} mt-1" data-f="lead"></label>
            <div class="flex items-end justify-end"><button class="${BTN_PRIMARY}">Add supplier</button></div>
        </form>`;
    const form = panel.querySelector('[data-role="form"]');
    form.addEventListener("submit", async e => {
        e.preventDefault();
        const f = k => form.querySelector(`[data-f="${k}"]`).value.trim();
        const r = await apiJson("/api/v1/suppliers", { method: "POST", body: JSON.stringify({ name: f("name"), contact: f("contact"), phone: f("phone"), email: f("email"), leadTimeDays: parseInt(f("lead"), 10) || 0 }) });
        if (!r.ok) { showToast(r.data.error || "Could not add the supplier.", "error"); return; }
        boSuppliers(panel);
    });
}

async function boCount(panel) {
    await loadCatalog();
    panel.innerHTML = `
        <p class="text-sm text-on-surface-variant">Count what's on the shelf and enter it. Leave a row blank to skip it. Differences are recorded as count adjustments with your name.</p>
        <table class="${TABLE}"><thead><tr><th class="${TH}">Product</th><th class="${TH}">SKU</th><th class="${TH} text-right">System says</th><th class="${TH} text-right">Counted</th></tr></thead><tbody>
        ${state.products.filter(hasOwnStock).map(p => `<tr><td class="${TD}">${escapeHTML(p.name)}</td><td class="${TD} font-mono text-xs">${escapeHTML(p.sku)}</td><td class="${TD} text-right">${p.stock}</td>
            <td class="${TD} text-right"><input type="number" min="0" data-count="${escapeHTML(p.sku)}" class="w-20 h-8 px-2 border border-outline-variant rounded text-right font-mono"></td></tr>`).join("")}
        </tbody></table>
        <div class="flex gap-2 justify-end"><input maxlength="200" placeholder="Note (e.g. monthly count, aisle 3)" class="${INPUT} w-80" data-role="note"><button class="${BTN_PRIMARY}" data-role="save">Save count</button></div>
        <div data-role="result"></div>`;
    panel.querySelector('[data-role="save"]').addEventListener("click", async () => {
        const lines = [...panel.querySelectorAll("[data-count]")].filter(i => i.value !== "").map(i => ({ sku: i.dataset.count, counted: parseInt(i.value, 10) }));
        if (!lines.length) { showToast("Enter at least one count.", "info"); return; }
        const r = await apiJson("/api/v1/stock-counts", { method: "POST", body: JSON.stringify({ lines, note: panel.querySelector('[data-role="note"]').value }) });
        if (!r.ok) { showToast(r.data.error || "Could not save the count.", "error"); return; }
        const c = r.data.count;
        panel.querySelector('[data-role="result"]').innerHTML = `<div class="p-4 rounded-md bg-primary-container text-on-primary-container text-sm">Count ${escapeHTML(c.id)} saved: ${c.itemsWithVariance} of ${c.itemsCounted} items differed, worth ${money(c.valueVariance)} at cost.
            ${c.lines.filter(l => l.variance).map(l => `<div>${escapeHTML(l.name)}: ${l.variance > 0 ? "+" : ""}${l.variance}</div>`).join("")}</div>`;
        loadCatalog();
    });
}

function boExports(panel) {
    const kinds = [["sales", "Sales (one row per sale)"], ["sale-lines", "Sale lines (one row per item)"], ["refunds", "Refunds and exchanges"], ["shifts", "Shifts and cash-ups"],
        ["stock", "Stock on hand and value"], ["stock-movements", "Stock movements"], ["customers", "Customers and balances"], ["gift-cards", "Gift cards (numbers masked)"]];
    const first = new Date(); first.setDate(1);
    panel.innerHTML = `
        <p class="text-sm text-on-surface-variant">CSV files open in Excel, Google Sheets, QuickBooks and Xero imports. Dates filter sales, refunds, shifts and movements.</p>
        <div class="flex gap-2 items-end"><label class="text-sm">From<input type="date" class="${INPUT} mt-1" data-role="from" value="${first.toISOString().slice(0, 10)}"></label>
            <label class="text-sm">To<input type="date" class="${INPUT} mt-1" data-role="to" value="${todayISO()}"></label></div>
        <div class="grid grid-cols-2 gap-2">${kinds.map(([k, label]) => `<button class="${BTN_SECONDARY} text-left" data-export="${k}">${escapeHTML(label)}</button>`).join("")}</div>`;
    panel.querySelectorAll("[data-export]").forEach(b => b.addEventListener("click", async () => {
        const from = panel.querySelector('[data-role="from"]').value;
        const to = panel.querySelector('[data-role="to"]').value;
        const res = await apiFetch(`/api/v1/exports/${b.dataset.export}.csv?from=${from}&to=${to}`).catch(() => null);
        if (!res || !res.ok) { showToast("Export failed.", "error"); return; }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement("a");
        a.href = url;
        a.download = `omnipos-${b.dataset.export}-${from}-to-${to}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
}

async function refreshAlertBadge() {
    const badge = document.getElementById("alerts-badge");
    if (!badge) return;
    if (!getApiToken() || !isOnline() || !hasRoleAtLeast("Manager")) { badge.classList.add("hidden"); return; }
    const res = await apiJson("/api/v1/alerts");
    const count = res.ok ? res.data.alerts.length : 0;
    badge.textContent = String(count);
    badge.classList.toggle("hidden", count === 0);
}

function updateRetailVisibility() {
    const btn = document.getElementById("backoffice-btn");
    if (btn) btn.classList.toggle("hidden", !hasRoleAtLeast("Manager"));
    refreshAlertBadge();
}

// Sign-in and sign-out also update the back office button and drop the customer.
const applySignedInUserBase = applySignedInUser;
applySignedInUser = function (...args) { applySignedInUserBase(...args); updateRetailVisibility(); };
const endSessionBase = endSession;
endSession = function () { endSessionBase(); setSaleCustomer(null); updateRetailVisibility(); };

window.addEventListener("DOMContentLoaded", () => {
    // Our handlers run first (capture) and replace the browser-only versions when online.
    const take = (id, handler, onlyOnline = true) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener("click", e => {
            if (onlyOnline && (!getApiToken() || !isOnline())) return; // fall back to the offline behaviour
            e.stopImmediatePropagation();
            e.preventDefault();
            handler();
        }, true);
    };
    take("select-customer-btn", () => openCustomerPicker());
    take("add-customer-btn", () => openCustomerPicker({ startNew: true }));
    take("pm-giftcard", () => openTenderDialog(), false);
    take("send-digital-receipt-btn", () => {
        const contact = document.getElementById("digital-receipt-contact").value;
        if (!contact.trim()) { showToast("Enter a WhatsApp number or email.", "error"); return; }
        sendDigitalReceipt(contact, lastReceipt);
    }, false);
    document.getElementById("giftcards-btn").addEventListener("click", openGiftCards);
    document.getElementById("backoffice-btn").addEventListener("click", () => openBackOffice());
    setInterval(refreshAlertBadge, 2 * 60 * 1000);
});
