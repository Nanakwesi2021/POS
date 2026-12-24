/*
 * Provider-confirmed payments and reconciliation.
 *
 * A payment intent is a request sent to a provider (M-Pesa STK push) that the provider later
 * confirms or rejects. When a store turns confirmation on, a live Mobile Money payment is only
 * accepted if its reference is a confirmed, unused intent for at least that amount.
 * Provider credentials are encrypted at rest and never returned in full.
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');
const { cents, dollars, cleanText, uid } = require('../util');
const { encryptSecret, decryptSecret } = require('../security');

const SECRET_FIELDS = ['consumerKey', 'consumerSecret', 'passkey'];
const { LIVE, between, centsOf } = require('../storage/sql');

const INTENT_TTL_MS = 30 * 60 * 1000;

const methods = {
    paymentConfig(provider = 'mpesa') {
        const raw = (this.state.paymentSettings || {})[provider];
        if (!raw) return null;
        const cfg = { ...raw };
        SECRET_FIELDS.forEach(k => { cfg[k] = decryptSecret(raw[k]); });
        return cfg;
    },

    /** Settings as the Admin screen sees them: secrets show only whether they are set. */
    publicPaymentSettings() {
        const raw = (this.state.paymentSettings || {}).mpesa || {};
        const view = { enabled: false, environment: 'sandbox', type: 'paybill', shortcode: '', till: '', requireConfirmation: true, ...raw };
        SECRET_FIELDS.forEach(k => { view[k] = raw[k] ? '••••••' : ''; view[`${k}Set`] = Boolean(raw[k]); });
        return { mpesa: view };
    },

    updatePaymentSettings(input, actor) {
        const m = (input && input.mpesa) || {};
        this.state.paymentSettings = this.state.paymentSettings || {};
        const cur = this.state.paymentSettings.mpesa || {};
        const next = { ...cur };
        if (m.enabled !== undefined) next.enabled = Boolean(m.enabled);
        if (m.environment !== undefined) {
            if (!['sandbox', 'production'].includes(m.environment)) throw new HttpError(400, 'Environment must be sandbox or production');
            next.environment = m.environment;
        }
        if (m.type !== undefined) {
            if (!['paybill', 'till'].includes(m.type)) throw new HttpError(400, 'Type must be paybill or till');
            next.type = m.type;
        }
        if (m.shortcode !== undefined) {
            if (m.shortcode && !/^\d{5,7}$/.test(String(m.shortcode))) throw new HttpError(400, 'Shortcode must be 5-7 digits');
            next.shortcode = String(m.shortcode || '');
        }
        if (m.till !== undefined) {
            if (m.till && !/^\d{5,7}$/.test(String(m.till))) throw new HttpError(400, 'Till number must be 5-7 digits');
            next.till = String(m.till || '');
        }
        if (m.requireConfirmation !== undefined) next.requireConfirmation = Boolean(m.requireConfirmation);
        SECRET_FIELDS.forEach(k => {
            // Blank or the mask keeps the stored value.
            if (typeof m[k] === 'string' && m[k] && !m[k].includes('•')) next[k] = encryptSecret(m[k].trim().slice(0, 200));
        });
        if (next.enabled && (!next.shortcode || SECRET_FIELDS.some(k => !next[k]))) {
            throw new HttpError(400, 'Fill in the shortcode, consumer key, consumer secret and passkey before turning M-Pesa on');
        }
        this.state.paymentSettings.mpesa = next;
        this.addAuditLog('CONFIG', `M-Pesa settings updated (${next.enabled ? 'on' : 'off'}, ${next.environment || 'sandbox'})`, actor, 'WARN');
        return this.publicPaymentSettings();
    },

    mpesaRequired() {
        const s = (this.state.paymentSettings || {}).mpesa;
        return Boolean(s && s.enabled && s.requireConfirmation !== false);
    },

    // ------------------------------------------------------------ intents
    async getIntent(id) {
        return this.table('paymentIntents').first('id = ? OR checkout_request_id = ?', [id, id]);
    },

    publicIntent(i) {
        const { callbackToken, ...rest } = i;
        return { ...rest, phone: i.phone ? `${i.phone.slice(0, 5)}•••${i.phone.slice(-3)}` : null };
    },

    createIntent({ amount, phone, registerId, reference }, actor) {
        const whole = Math.ceil(Number(amount));
        if (!(whole >= 1 && whole <= 250000)) throw new HttpError(400, 'M-Pesa amounts are 1 to 250,000');
        const intent = {
            id: uid('PAY'), provider: 'mpesa', status: 'pending', amount: whole, phone, registerId: cleanText(registerId, 40),
            reference: cleanText(reference, 40), callbackToken: crypto.randomBytes(24).toString('hex'),
            createdAt: new Date().toISOString(), createdBy: actor, checkoutRequestId: null, receipt: null, usedBy: null, description: ''
        };
        return this.table('paymentIntents').add(intent);
    },

    /** Records the provider's answer. Amount must match what was asked for. */
    settleIntent(intent, { success, description, amount, receipt }, source) {
        if (intent.status === 'confirmed') {
            // A status check confirms without a receipt number; the callback brings it later.
            if (success && receipt && !intent.receipt) { intent.receipt = cleanText(receipt, 40); }
            return intent;
        }
        // Money that arrives after a prompt was cancelled, timed out or seemed to fail is still money.
        const late = intent.status !== 'pending' ? intent.status : null;
        if (late && !success) return intent;
        if (success && amount !== null && amount !== undefined && Math.round(Number(amount)) !== intent.amount) {
            intent.status = 'failed';
            intent.description = `Amount mismatch: asked ${intent.amount}, provider reported ${amount}`;
            this.raiseAlert('payment', `M-Pesa payment ${intent.id} reported ${amount} instead of ${intent.amount}`, 'SYSTEM', intent.id);
        } else {
            intent.status = success ? 'confirmed' : 'failed';
            intent.description = cleanText(description, 200);
            if (receipt) intent.receipt = cleanText(receipt, 40);
        }
        if (late && intent.status === 'confirmed') {
            this.raiseAlert('payment', `M-Pesa payment of ${intent.amount} arrived after the prompt was marked ${late}. Use it on a sale or refund the customer.`, 'SYSTEM', intent.id);
        }
        intent.settledAt = new Date().toISOString();
        intent.settledBy = source;
        this.addAuditLog('FINANCIAL', `M-Pesa ${intent.id} ${intent.status}${intent.receipt ? ` (${intent.receipt})` : ''} via ${source}`, 'SYSTEM', intent.status === 'confirmed' ? 'INFO' : 'WARN');
        return intent;
    },

    async expireIntents() {
        const cutoff = Date.now() - INTENT_TTL_MS;
        (await this.table('paymentIntents').where("status = 'pending'")).forEach(i => {
            if (Date.parse(i.createdAt) < cutoff) { i.status = 'expired'; i.description = 'No answer from the customer'; }
        });
    },

    /** Checks Mobile Money payments against confirmed intents (when the store requires it). */
    async checkIntents(list, { offline = false } = {}) {
        const mm = list.filter(p => p.method === 'Mobile Money');
        if (!mm.length || !this.mpesaRequired()) return;
        if (offline) return; // flagged in markIntentsUsed
        const seen = new Set();
        for (const p of mm) {
            const intent = p.reference && await this.getIntent(p.reference);
            if (!intent || intent.status !== 'confirmed') throw new HttpError(409, 'Mobile Money must be confirmed by M-Pesa first. Send the prompt to the customer\'s phone.', { code: 'PAYMENT_NOT_CONFIRMED' });
            if (intent.usedBy) throw new HttpError(409, `M-Pesa payment ${intent.receipt || intent.id} is already used on ${intent.usedBy}`);
            if (seen.has(intent.id)) throw new HttpError(409, 'The same M-Pesa payment is listed twice');
            seen.add(intent.id);
            if (cents(p.amount) > intent.amount * 100) throw new HttpError(409, `M-Pesa confirmed ${intent.amount}, less than ${p.amount}`);
            p.reference = intent.id;
        }
    },

    async markIntentsUsed(list, receiptNo, { offline = false, actor = 'SYSTEM' } = {}) {
        for (const p of list.filter(x => x.method === 'Mobile Money')) {
            const intent = p.reference && await this.getIntent(p.reference);
            if (intent && intent.status === 'confirmed' && !intent.usedBy) {
                intent.usedBy = receiptNo;
                p.confirmation = intent.receipt;
            } else if (offline && this.mpesaRequired()) {
                this.raiseAlert('payment', `Offline sale ${receiptNo} recorded ${p.amount} Mobile Money with no M-Pesa confirmation`, actor, receiptNo);
            }
        }
    },

    /**
     * Matches what the registers recorded with what providers confirmed: confirmed money with
     * no sale, Mobile Money sales with no confirmation, and totals per method.
     */
    async reconciliation({ from, to }) {
        const inRange = iso => (!from || iso.slice(0, 10) >= from) && (!to || iso.slice(0, 10) <= to);
        // A sale's last payment can't be before the range, nor the sale itself after it.
        const paid = between('last_paid_day', from, null);
        const payments = await this.table('orders').sql(`
            SELECT p.day, p.method, sum(p.amount) AS amount, json_agg(json_build_object('receiptNo', receipt_no, 'at', p.at, 'amount', p.amount / 100, 'reference', p.reference) ORDER BY ord DESC)
                FILTER (WHERE p.method = 'Mobile Money' AND p.confirmation IS NULL) AS unconfirmed
            FROM orders, LATERAL (SELECT coalesce(x->>'at', doc->>'soldAt') AS at, left(coalesce(x->>'at', doc->>'soldAt'), 10) AS day, x->>'method' AS method,
                ${centsOf("x->>'amount'")} AS amount, x->>'reference' AS reference, nullif(x->>'confirmation', '') AS confirmation FROM json_array_elements(doc->'payments') x) p
            WHERE store_id = $1 AND ${LIVE} AND ${paid.sql} GROUP BY 1, 2 ORDER BY 1 DESC`, paid.params);
        const recorded = {};
        const unconfirmed = [];
        payments.filter(p => inRange(p.day)).forEach(p => {
            recorded[p.method] = (recorded[p.method] || 0) + Number(p.amount);
            unconfirmed.push(...(p.unconfirmed || []));
        });
        const settled = between('settled_day', from, to);
        const confirmed = await this.table('paymentIntents').where(`status = 'confirmed' AND ${settled.sql}`, settled.params);
        const unmatched = confirmed.filter(i => !i.usedBy);
        const refunded = between('created_day', from, to);
        const refundsByMethod = Object.fromEntries((await this.table('refunds').sql(`SELECT doc->>'method' AS method, sum(${centsOf("doc->>'amount'")}) AS amount
            FROM refunds WHERE store_id = $1 AND ${refunded.sql} GROUP BY 1`, refunded.params)).map(r => [r.method, Number(r.amount)]));
        return {
            from: from || null, to: to || null,
            recordedByMethod: Object.fromEntries(Object.entries(recorded).map(([k, v]) => [k, dollars(v)])),
            refundsByMethod: Object.fromEntries(Object.entries(refundsByMethod).map(([k, v]) => [k, dollars(v)])),
            mpesa: {
                confirmedCount: confirmed.length,
                confirmedTotal: confirmed.reduce((s, i) => s + i.amount, 0),
                matchedTotal: confirmed.filter(i => i.usedBy).reduce((s, i) => s + i.amount, 0),
                receivedWithoutSale: unmatched.map(i => ({ id: i.id, receipt: i.receipt, amount: i.amount, at: i.settledAt || i.createdAt, registerId: i.registerId })),
                salesWithoutConfirmation: unconfirmed
            }
        };
    }
};

module.exports = { install: proto => Object.assign(proto, methods) };
