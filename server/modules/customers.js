/*
 * Customers, loyalty points, store credit, gift cards and credit ("on account") sales.
 * Methods are added to the database object; money is integer cents inside, dollars outside.
 */
const crypto = require('crypto');
const { HttpError } = require('../errors');
const { cents, dollars, isMoney, cleanText, today, DATE } = require('../util');

const LEDGER_FIELDS = { points: 'loyaltyPoints', credit: 'storeCredit', account: 'accountBalance' };
const CUSTOMER_TENDERS = ['Store Credit', 'Loyalty Points', 'On Account'];
const TAKING_METHODS = ['Cash', 'Card', 'Mobile Money', 'QR'];

function loyalty(db) {
    return { enabled: true, pointsPerUnit: 1, pointValue: 0.01, ...(db.data.store.loyalty || {}) };
}

const methods = {
    // ------------------------------------------------------------ profiles
    getCustomer(id) {
        return this.data.customers.find(c => c.id === String(id)) || null;
    },

    listCustomers(query) {
        const q = cleanText(query, 60).toLowerCase();
        const list = this.data.customers.filter(c => c.active !== false);
        if (!q) return list.slice(0, 200);
        return list.filter(c => c.name.toLowerCase().includes(q) || (c.phone || '').includes(q) || (c.email || '').toLowerCase().includes(q) || c.id.toLowerCase() === q).slice(0, 50);
    },

    validateContact(input, exceptId) {
        const phone = cleanText(input.phone, 30).replace(/[^\d+]/g, '');
        const email = cleanText(input.email, 120).toLowerCase();
        if (phone && !/^\+?\d{7,15}$/.test(phone)) throw new HttpError(400, 'Phone number looks wrong');
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Email looks wrong');
        if (phone && this.data.customers.some(c => c.phone === phone && c.id !== exceptId)) throw new HttpError(409, 'A customer with this phone number already exists');
        return { phone: phone || null, email: email || null };
    },

    createCustomer(input, actor) {
        const name = cleanText(input.name, 120);
        if (!name) throw new HttpError(400, 'Customer name is required');
        const contact = this.validateContact(input);
        const customer = {
            id: this.nextNumber('customer', 'CUS'),
            name,
            ...contact,
            notes: cleanText(input.notes, 500),
            loyaltyPoints: 0,
            storeCredit: 0,
            accountBalance: 0,
            creditLimit: 0,
            group: null,
            active: true,
            createdAt: new Date().toISOString(),
            createdBy: actor
        };
        this.data.customers.push(customer);
        this.addAuditLog('CUSTOMER', `Customer ${customer.id} created: ${name}`, actor, 'INFO', false);
        this.save();
        return customer;
    },

    updateCustomer(id, input, actor, { canSetLimit }) {
        const customer = this.getCustomer(id);
        if (!customer) throw new HttpError(404, 'Customer not found');
        if (input.name !== undefined) customer.name = cleanText(input.name, 120) || customer.name;
        if (input.phone !== undefined || input.email !== undefined) {
            Object.assign(customer, this.validateContact({ phone: input.phone ?? customer.phone, email: input.email ?? customer.email }, customer.id));
        }
        if (input.notes !== undefined) customer.notes = cleanText(input.notes, 500);
        if (input.group !== undefined) {
            // Groups unlock special prices, so only managers set them.
            if (!canSetLimit) throw new HttpError(403, 'Only a manager can change a customer\'s price group');
            const group = cleanText(input.group, 30);
            if (group && !/^[A-Za-z0-9 -]{1,30}$/.test(group)) throw new HttpError(400, 'Group names are 1-30 letters, digits, spaces or dashes');
            customer.group = group || null;
            this.addAuditLog('CUSTOMER', `Price group for ${customer.id} set to ${customer.group || 'none'}`, actor, 'WARN', false);
        }
        if (input.creditLimit !== undefined) {
            if (!canSetLimit) throw new HttpError(403, 'Only a manager can change a credit limit');
            if (!isMoney(input.creditLimit)) throw new HttpError(400, 'Credit limit must be a non-negative amount');
            customer.creditLimit = dollars(cents(input.creditLimit));
            this.addAuditLog('CUSTOMER', `Credit limit for ${customer.id} set to ${customer.creditLimit.toFixed(2)}`, actor, 'WARN', false);
        }
        if (input.active !== undefined) {
            if (!canSetLimit) throw new HttpError(403, 'Only a manager can archive customers');
            if (input.active === false && cents(customer.accountBalance) > 0) throw new HttpError(409, 'This customer still owes money');
            customer.active = Boolean(input.active);
        }
        this.addAuditLog('CUSTOMER', `Customer ${customer.id} updated`, actor, 'INFO', false);
        this.save();
        return customer;
    },

    customerHistory(id) {
        const customer = this.getCustomer(id);
        if (!customer) throw new HttpError(404, 'Customer not found');
        const orders = this.data.orders.filter(o => o.customerId === customer.id);
        const live = orders.filter(o => !['voided', 'cancelled'].includes(o.status));
        const spent = live.reduce((s, o) => s + cents(o.total) - cents(o.refundedTotal || 0), 0);
        const products = {};
        live.forEach(o => o.items.forEach(i => { products[i.name] = (products[i.name] || 0) + i.qty; }));
        return {
            customer,
            stats: {
                visits: live.length,
                totalSpent: dollars(spent),
                averageSale: live.length ? dollars(spent / live.length) : 0,
                lastVisit: live[0] ? live[0].soldAt : null,
                favourites: Object.entries(products).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, qty]) => ({ name, qty }))
            },
            orders: orders.slice(0, 100).map(o => ({
                receiptNo: o.receiptNo, soldAt: o.soldAt, total: o.total, status: o.status, balanceDue: o.balanceDue || 0,
                items: o.items.map(i => `${i.name} × ${i.qty}`).join(', ')
            })),
            ledger: this.data.customerLedger.filter(e => e.customerId === customer.id).slice(0, 100),
            loyalty: loyalty(this)
        };
    },

    /** Changes a customer balance and keeps a line-by-line record. delta: points, or cents. */
    ledger(customer, type, delta, reference, note, actor) {
        const field = LEDGER_FIELDS[type];
        const next = type === 'points' ? customer[field] + delta : dollars(cents(customer[field]) + delta);
        if (next < 0 && type !== 'account') throw new HttpError(409, `Not enough ${type === 'points' ? 'loyalty points' : 'store credit'}`);
        customer[field] = next;
        const entry = {
            id: `LED-${crypto.randomUUID()}`,
            customerId: customer.id,
            at: new Date().toISOString(),
            type,
            delta: type === 'points' ? delta : dollars(delta),
            balance: next,
            reference: reference || null,
            note: cleanText(note, 200),
            userId: actor
        };
        this.data.customerLedger.unshift(entry);
        if (this.data.customerLedger.length > 100000) this.data.customerLedger.length = 100000;
        return entry;
    },

    // ------------------------------------------------------------ loyalty
    pointsFor(amountCents) {
        return Math.ceil(amountCents / Math.max(1, cents(loyalty(this).pointValue)));
    },

    earnPoints(order, actor) {
        const settings = loyalty(this);
        const customer = order.customerId ? this.getCustomer(order.customerId) : null;
        if (!customer || !settings.enabled) return;
        // No points on what was paid with points or exchange credit.
        const notEarning = order.payments.filter(p => p.method === 'Loyalty Points' || p.method === 'Exchange').reduce((s, p) => s + cents(p.amount), 0);
        const points = Math.floor((cents(order.total) - notEarning) / 100 * settings.pointsPerUnit);
        if (points <= 0) return;
        this.ledger(customer, 'points', points, order.receiptNo, 'Points earned', actor);
        order.pointsEarned = points;
    },

    // ------------------------------------------------------------ tenders used at the till
    /** Throws if a customer or gift card can't cover what the payments ask of it. */
    checkTenders(payments, customer) {
        const need = { credit: 0, points: 0, account: 0 };
        const cards = {};
        payments.forEach(p => {
            if (CUSTOMER_TENDERS.includes(p.method) && !customer) throw new HttpError(400, `${p.method} needs a customer on the sale`);
            if (p.method === 'Store Credit') need.credit += cents(p.amount);
            if (p.method === 'Loyalty Points') need.points += this.pointsFor(cents(p.amount));
            if (p.method === 'On Account') need.account += cents(p.amount);
            // Spaces don't matter in a card number, so they mustn't make one card look like two.
            if (p.method === 'Gift Card') p.reference = String(p.reference).replace(/\s/g, '');
            if (p.method === 'Gift Card') cards[p.reference] = (cards[p.reference] || 0) + cents(p.amount);
        });
        if (need.credit && need.credit > cents(customer.storeCredit)) throw new HttpError(409, `${customer.name} has ${customer.storeCredit.toFixed(2)} store credit`);
        if (need.points) {
            if (!loyalty(this).enabled) throw new HttpError(409, 'Loyalty points are switched off');
            if (need.points > customer.loyaltyPoints) throw new HttpError(409, `${customer.name} has ${customer.loyaltyPoints} points; this needs ${need.points}`);
        }
        if (need.account) {
            const available = cents(customer.creditLimit) - cents(customer.accountBalance);
            if (customer.creditLimit <= 0) throw new HttpError(409, `${customer.name} has no credit account`);
            if (need.account > available) throw new HttpError(409, `${customer.name} can charge up to ${dollars(Math.max(0, available)).toFixed(2)} more on account`);
        }
        Object.entries(cards).forEach(([code, amount]) => {
            const card = this.usableGiftCard(code);
            if (amount > cents(card.balance)) throw new HttpError(409, `Gift card ${maskCode(code)} has ${card.balance.toFixed(2)} left`);
        });
    },

    /** sign -1 takes the money from the balance; +1 gives it back (voids). */
    applyTenders(payments, customer, reference, actor, sign) {
        payments.forEach(p => {
            const amount = cents(p.amount);
            if (p.method === 'Store Credit') this.ledger(customer, 'credit', sign * amount, reference, sign < 0 ? 'Paid with store credit' : 'Sale voided', actor);
            if (p.method === 'On Account') this.ledger(customer, 'account', -sign * amount, reference, sign < 0 ? 'Bought on account' : 'Sale voided', actor);
            if (p.method === 'Loyalty Points') {
                if (sign < 0) p.points = this.pointsFor(amount);
                this.ledger(customer, 'points', sign * (p.points || this.pointsFor(amount)), reference, sign < 0 ? 'Points redeemed' : 'Sale voided', actor);
            }
            if (p.method === 'Gift Card') this.moveGiftCard(p.reference, sign * amount, reference, actor);
        });
    },

    /** Pays a refund back onto store credit or a gift card. Other methods are paid out by staff. */
    returnFunds(method, amountCents, customer, reference, refundRef, actor) {
        if (method === 'Store Credit') {
            if (!customer) throw new HttpError(400, 'Store credit needs a customer');
            this.ledger(customer, 'credit', amountCents, refundRef, 'Refund to store credit', actor);
        }
        if (method === 'On Account') this.ledger(customer, 'account', -amountCents, refundRef, 'Refund taken off the account', actor);
        if (method === 'Gift Card') this.moveGiftCard(cleanText(reference, 64), amountCents, refundRef, actor, { allowInactive: false });
    },

    adjustStoreCredit(id, amount, reason, actor) {
        const customer = this.getCustomer(id);
        if (!customer) throw new HttpError(404, 'Customer not found');
        const delta = cents(amount);
        if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1e8) throw new HttpError(400, 'Enter a non-zero amount');
        const why = cleanText(reason, 200);
        if (!why) throw new HttpError(400, 'A reason is required');
        const entry = this.ledger(customer, 'credit', delta, null, why, actor);
        this.addAuditLog('CUSTOMER', `Store credit ${delta > 0 ? '+' : ''}${dollars(delta).toFixed(2)} for ${customer.id}: ${why}`, actor, 'WARN', false);
        this.save();
        return { customer, entry };
    },

    /** Customer pays off money owed on their credit account. */
    recordRepayment(id, input, actor) {
        const customer = this.getCustomer(id);
        if (!customer) throw new HttpError(404, 'Customer not found');
        if (!isMoney(input.amount) || cents(input.amount) === 0) throw new HttpError(400, 'Enter an amount');
        const amount = cents(input.amount);
        if (amount > cents(customer.accountBalance)) throw new HttpError(409, `${customer.name} owes ${customer.accountBalance.toFixed(2)}`);
        const method = this.takingMethod(input.method);
        const intents = this.checkOutsideSale(method, amount, input.reference);
        return this.transaction(() => {
            const ref = this.nextNumber('repayment', 'PAY');
            this.markIntentsUsed(intents, ref, { actor });
            this.takeMoney(method, amount, input.registerId, `Account repayment ${ref} from ${customer.name}`, actor);
            const entry = this.ledger(customer, 'account', -amount, ref, `Repayment by ${method}`, actor);
            this.addAuditLog('CUSTOMER', `Repayment ${ref} of ${dollars(amount).toFixed(2)} from ${customer.id} (${method})`, actor, 'INFO', false);
            this.save();
            return { customer, entry, reference: ref };
        });
    },

    takingMethod(raw) {
        const method = TAKING_METHODS.find(m => m.toLowerCase() === String(raw || 'Cash').toLowerCase());
        if (!method) throw new HttpError(400, `Method must be one of: ${TAKING_METHODS.join(', ')}`);
        return method;
    },

    /** M-Pesa for a gift card or repayment must be confirmed, just like on a sale. */
    checkOutsideSale(method, amountCents, reference) {
        const list = [{ method, amount: dollars(amountCents), reference: cleanText(reference, 64) || null }];
        this.checkIntents(list);
        return list;
    },

    /** Money taken outside a sale (gift cards, repayments). Cash goes into the open drawer. */
    takeMoney(method, amountCents, registerId, reason, actor) {
        const shift = this.getOpenShift(cleanText(registerId, 40) || 'REG-01');
        if (!shift) throw new HttpError(409, 'Open a shift before taking payments', { code: 'NO_OPEN_SHIFT' });
        if (method === 'Cash') {
            shift.cashMovements.push({ id: `CSH-${crypto.randomUUID()}`, at: new Date().toISOString(), type: 'in', amount: dollars(amountCents), reason, userId: actor });
        } else {
            shift.otherTakings = shift.otherTakings || [];
            shift.otherTakings.push({ at: new Date().toISOString(), method, amount: dollars(amountCents), reason, userId: actor });
        }
    },

    // ------------------------------------------------------------ gift cards
    getGiftCard(code) {
        return this.data.giftCards.find(g => g.code === String(code || '').replace(/\s/g, '')) || null;
    },

    usableGiftCard(code) {
        const card = this.getGiftCard(code);
        if (!card || !card.active) throw new HttpError(404, 'Gift card not found');
        if (card.expiresOn && card.expiresOn < today()) throw new HttpError(410, 'Gift card has expired');
        return card;
    },

    moveGiftCard(code, deltaCents, reference, actor) {
        const card = this.usableGiftCard(code);
        const next = cents(card.balance) + deltaCents;
        if (next < 0) throw new HttpError(409, `Gift card ${maskCode(card.code)} has ${card.balance.toFixed(2)} left`);
        card.balance = dollars(next);
        card.history.unshift({ at: new Date().toISOString(), delta: dollars(deltaCents), balance: card.balance, reference, userId: actor });
    },

    issueGiftCard(input, actor) {
        if (!isMoney(input.amount) || cents(input.amount) < 100) throw new HttpError(400, 'Gift cards start at 1.00');
        if (cents(input.amount) > 100000000) throw new HttpError(400, 'Amount too large');
        if (input.expiresOn && !DATE.test(input.expiresOn)) throw new HttpError(400, 'Expiry must be YYYY-MM-DD');
        const method = this.takingMethod(input.method);
        const customer = input.customerId ? this.getCustomer(input.customerId) : null;
        if (input.customerId && !customer) throw new HttpError(404, 'Customer not found');
        const intents = this.checkOutsideSale(method, cents(input.amount), input.reference);
        return this.transaction(() => {
            let code;
            do { code = String(crypto.randomInt(1e11, 1e12)) + String(crypto.randomInt(1000, 10000)); } while (this.getGiftCard(code));
            const amount = cents(input.amount);
            this.markIntentsUsed(intents, `Gift card ${maskCode(code)}`, { actor });
            this.takeMoney(method, amount, input.registerId, `Gift card ${maskCode(code)} sold`, actor);
            const card = {
                code,
                initial: dollars(amount),
                balance: dollars(amount),
                active: true,
                customerId: customer ? customer.id : null,
                issuedAt: new Date().toISOString(),
                issuedBy: actor,
                paidBy: method,
                expiresOn: input.expiresOn || null,
                history: [{ at: new Date().toISOString(), delta: dollars(amount), balance: dollars(amount), reference: 'Issued', userId: actor }]
            };
            this.data.giftCards.push(card);
            this.addAuditLog('FINANCIAL', `Gift card ${maskCode(code)} issued for ${card.initial.toFixed(2)} (${method})`, actor, 'INFO', false);
            this.save();
            return card;
        });
    }
};

function maskCode(code) {
    const s = String(code || '');
    return s.length > 4 ? `••••${s.slice(-4)}` : s;
}

function install(proto) {
    Object.assign(proto, methods);
}

module.exports = { install, maskCode, CUSTOMER_TENDERS };
