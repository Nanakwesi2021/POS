const crypto = require('crypto');

// All money is handled in integer cents to avoid floating-point drift.
const cents = value => Math.round(Number(value) * 100);
const dollars = c => Math.round(c) / 100;

function isMoney(value) {
    const n = Number(value);
    return value !== null && value !== '' && Number.isFinite(n) && n >= 0 && n < 1e9;
}

function cleanText(value, max = 200) {
    // Cutting can split a character that takes two units; toWellFormed replaces the half left over.
    return String(value ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max).toWellFormed();
}

function uid(prefix) {
    return `${prefix}-${crypto.randomUUID()}`;
}

function today() {
    return new Date().toISOString().slice(0, 10);
}

function addDays(isoDate, days) {
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

module.exports = { cents, dollars, isMoney, cleanText, uid, today, addDays, DATE };
