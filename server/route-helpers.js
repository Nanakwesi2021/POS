const { hasRole, isLocked, clientKey } = require('./security');
const { checkApproval } = require('./http-utils');
const { HttpError } = require('./errors');
const { DATE } = require('./util');

const APPROVAL_TTL_MS = 2 * 60 * 1000;
const MAX_BATCH = 200;

function dateRange(url) {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if ((from && !DATE.test(from)) || (to && !DATE.test(to))) throw new HttpError(400, 'Dates must be YYYY-MM-DD');
    return { from: from || undefined, to: to || undefined };
}

function throttle(req, kind) {
    const key = `${kind}:${clientKey(req)}`;
    if (isLocked(key)) throw new HttpError(429, 'Too many failed attempts. Try again in a few minutes.');
    return key;
}

/**
 * Who approved a privileged action: the caller if their role is high enough, otherwise
 * a short-lived approval token from a supervisor's PIN (header X-Approval-Token).
 */
function approver(ctx, role) {
    if (hasRole(ctx.auth.role, role)) return ctx.auth.user;
    const token = ctx.req.headers['x-approval-token'];
    if (!token) throw new HttpError(403, `${role} approval required`, { code: 'APPROVAL_REQUIRED', role });
    const approval = checkApproval(token, ctx.auth, role);
    if (!approval) throw new HttpError(403, 'That approval is no longer valid. Ask for it again.', { code: 'APPROVAL_INVALID', role });
    ctx.approval = approval; // spent once the action succeeds, so a typo doesn't need a second PIN
    return approval.user;
}

module.exports = { APPROVAL_TTL_MS, MAX_BATCH, dateRange, throttle, approver };
