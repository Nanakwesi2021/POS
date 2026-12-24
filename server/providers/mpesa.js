/*
 * Safaricom M-Pesa (Daraja) client: STK push ("Lipa na M-Pesa Online"), status query and
 * callback parsing. Credentials come from each store's payment settings.
 * OMNIPOS_MPESA_BASE_URL overrides the Safaricom host (used by the tests' fake server).
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');

const HOSTS = { sandbox: 'https://sandbox.safaricom.co.ke', production: 'https://api.safaricom.co.ke' };
const tokens = new Map(); // hash of the credentials -> { token, expires }

function baseUrl(env) {
    return process.env.OMNIPOS_MPESA_BASE_URL || HOSTS[env] || HOSTS.sandbox;
}

function timestamp(date = new Date()) {
    // Daraja wants East Africa Time as YYYYMMDDHHmmss.
    const eat = new Date(date.getTime() + 3 * 3600 * 1000);
    return eat.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
}

/** 07XXXXXXXX, +2547XXXXXXXX or 2547XXXXXXXX -> 2547XXXXXXXX. */
function normalisePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    const phone = digits.startsWith('0') ? `254${digits.slice(1)}` : digits;
    if (!/^254[17]\d{8}$/.test(phone)) throw new HttpError(400, 'Enter a Safaricom number like 0712 345 678');
    return phone;
}

async function call(url, options) {
    let res;
    try {
        res = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
    } catch {
        throw new HttpError(502, 'Could not reach M-Pesa. Check the connection and try again.');
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw new HttpError(502, `M-Pesa refused the request: ${data.errorMessage || data.ResponseDescription || res.status}`);
    return data;
}

async function accessToken(cfg) {
    // Keyed on the whole credential: a store with only another store's key must not get its token.
    const cacheKey = crypto.createHash('sha256').update(JSON.stringify([cfg.environment, cfg.consumerKey, cfg.consumerSecret])).digest('hex');
    const cached = tokens.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.token;
    const auth = Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString('base64');
    const data = await call(`${baseUrl(cfg.environment)}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${auth}` } });
    if (!data.access_token) throw new HttpError(502, 'M-Pesa did not return an access token. Check the consumer key and secret.');
    tokens.set(cacheKey, { token: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3599) * 1000 - 60000 });
    return data.access_token;
}

function password(cfg, ts) {
    return Buffer.from(`${cfg.shortcode}${cfg.passkey}${ts}`).toString('base64');
}

/** Sends the payment prompt to the customer's phone. */
async function stkPush(cfg, { amount, phone, reference, description, callbackUrl }) {
    const ts = timestamp();
    const buyGoods = cfg.type === 'till';
    const body = {
        BusinessShortCode: cfg.shortcode,
        Password: password(cfg, ts),
        Timestamp: ts,
        TransactionType: buyGoods ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
        Amount: amount,
        PartyA: phone,
        PartyB: buyGoods ? (cfg.till || cfg.shortcode) : cfg.shortcode,
        PhoneNumber: phone,
        CallBackURL: callbackUrl,
        AccountReference: String(reference).slice(0, 12),
        TransactionDesc: String(description || 'Payment').slice(0, 13)
    };
    const data = await call(`${baseUrl(cfg.environment)}/mpesa/stkpush/v1/processrequest`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await accessToken(cfg)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (String(data.ResponseCode) !== '0') throw new HttpError(502, data.ResponseDescription || data.CustomerMessage || 'M-Pesa could not send the prompt');
    return { checkoutRequestId: data.CheckoutRequestID, merchantRequestId: data.MerchantRequestID };
}

/** Asks M-Pesa what happened to a prompt. Returns { done, success, description }. */
async function stkQuery(cfg, checkoutRequestId) {
    const ts = timestamp();
    let data;
    try {
        data = await call(`${baseUrl(cfg.environment)}/mpesa/stkpushquery/v1/query`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${await accessToken(cfg)}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ BusinessShortCode: cfg.shortcode, Password: password(cfg, ts), Timestamp: ts, CheckoutRequestID: checkoutRequestId })
        });
    } catch (err) {
        // While the customer is still deciding, Daraja answers with an error.
        if (err.status === 502) return { done: false, success: false, description: 'Waiting for the customer' };
        throw err;
    }
    if (data.ResultCode === undefined) return { done: false, success: false, description: 'Waiting for the customer' };
    return { done: true, success: String(data.ResultCode) === '0', description: data.ResultDesc || '' };
}

/** Reads Safaricom's callback body. */
function parseCallback(body) {
    const cb = body && body.Body && body.Body.stkCallback;
    if (!cb || !cb.CheckoutRequestID) return null;
    const items = Object.fromEntries([].concat((cb.CallbackMetadata && cb.CallbackMetadata.Item) || []).filter(i => i && typeof i === 'object').map(i => [i.Name, i.Value]));
    return {
        checkoutRequestId: cb.CheckoutRequestID,
        success: String(cb.ResultCode) === '0',
        description: cb.ResultDesc || '',
        amount: items.Amount !== undefined ? Number(items.Amount) : null,
        receipt: items.MpesaReceiptNumber ? String(items.MpesaReceiptNumber) : null,
        phone: items.PhoneNumber ? String(items.PhoneNumber) : null
    };
}

module.exports = { stkPush, stkQuery, parseCallback, normalisePhone, timestamp, _tokens: tokens };
