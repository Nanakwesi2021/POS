/*
 * Platform routes for the people who host OmniPOS for many stores: operator sign-in, the
 * store list with usage, creating and suspending stores, and recording subscription payments.
 * Operators never see inside a store's sales or staff; they get counts only.
 */
const stores = require('./stores');
const { issueToken, recordFailure, recordSuccess } = require('./security');
const { HttpError } = require('./errors');
const { throttle } = require('./route-helpers');

const OPERATOR_TTL_MS = 8 * 60 * 60 * 1000;

function storeView(store) {
    const { file, ...rest } = store;
    return { ...rest, billing: stores.billingState(store), usage: stores.usage(store) };
}

module.exports = [
    ['POST', /^\/api\/v1\/platform\/login$/, 'public', ctx => {
        const key = throttle(ctx.req, 'operator');
        const op = stores.verifyOperator(ctx.body.email, ctx.body.password);
        if (!op) {
            recordFailure(key);
            throw new HttpError(401, 'Invalid email or password');
        }
        recordSuccess(key);
        return { operator: { id: op.id, email: op.email, name: op.name }, token: issueToken({ ...op, role: 'Operator' }, OPERATOR_TTL_MS, { scope: 'platform' }) };
    }],

    ['GET', /^\/api\/v1\/platform\/stores$/, 'operator', () => ({
        stores: stores.listStores().map(storeView), plans: stores.PLANS, graceDays: stores.GRACE_DAYS
    })],
    ['POST', /^\/api\/v1\/platform\/stores$/, 'operator', ctx => {
        const { store, adminPin } = stores.createStore(ctx.body, ctx.operator.id);
        // The one-time PIN is returned once; the store admin must replace it at first sign-in.
        return { status: 201, store: storeView(store), adminPin };
    }],
    ['PUT', /^\/api\/v1\/platform\/stores\/([\w-]+)$/, 'operator', (ctx, id) => ({ store: storeView(stores.updateStore(id, ctx.body)) })],
    ['POST', /^\/api\/v1\/platform\/stores\/([\w-]+)\/payments$/, 'operator', (ctx, id) => ({
        status: 201, store: storeView(stores.recordPayment(id, ctx.body, ctx.operator.id))
    })],

    // Optional self-serve signup (OMNIPOS_ALLOW_SIGNUP=1): starts a trial store.
    ['POST', /^\/api\/v1\/platform\/signup$/, 'public', ctx => {
        if (process.env.OMNIPOS_ALLOW_SIGNUP !== '1') throw new HttpError(404, 'Route not found');
        const key = throttle(ctx.req, 'signup');
        recordFailure(key); // every signup counts, so one client can open at most a few stores at a time
        const { store, adminPin } = stores.createStore({
            name: ctx.body.storeName, ownerName: ctx.body.ownerName, ownerEmail: ctx.body.email, ownerPhone: ctx.body.phone,
            currency: ctx.body.currency, taxRate: ctx.body.taxRate, plan: 'basic', trial: true
        }, 'signup');
        return { status: 201, store: stores.publicStore(store), adminPin };
    }]
];
