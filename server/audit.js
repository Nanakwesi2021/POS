/*
 * The audit log is a chain: each entry carries the hash of the one before, so changing, removing or
 * reordering any entry shows. The store keeps the end of the chain (state.audit), which also shows
 * when the newest entries have been cut off.
 */
const crypto = require('crypto');
const { cleanText, uid } = require('./util');

const GENESIS_HASH = '0'.repeat(64);

function hashEntry(entry) {
    const { hash, ...body } = entry;
    return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/** Makes the next entry and moves the end of the chain to it. */
function nextEntry(state, category, action, userId = 'SYSTEM', severity = 'INFO') {
    const end = state.audit || { seq: 0, hash: GENESIS_HASH };
    const entry = {
        id: uid('LOG'),
        seq: end.seq + 1,
        timestamp: new Date().toISOString(),
        category: cleanText(category, 30),
        action: cleanText(action, 500),
        userId: cleanText(userId, 40),
        severity: cleanText(severity, 10),
        prevHash: end.hash
    };
    entry.hash = hashEntry(entry);
    state.audit = { seq: entry.seq, hash: entry.hash };
    return entry;
}

/** Follows the chain entry by entry, oldest first. check() returns what is wrong, or null. */
function chainChecker() {
    let older = null;
    let entries = 0;
    return {
        check(entry) {
            entries++;
            if (hashEntry(entry) !== entry.hash) return { brokenAt: entry.seq, problem: 'entry was modified' };
            if (older && (entry.prevHash !== older.hash || entry.seq !== older.seq + 1)) return { brokenAt: entry.seq, problem: 'entries missing or reordered' };
            older = entry;
            return null;
        },
        get entries() { return entries; },
        get end() { return older ? { seq: older.seq, hash: older.hash } : { seq: 0, hash: GENESIS_HASH }; }
    };
}

module.exports = { GENESIS_HASH, nextEntry, chainChecker };
