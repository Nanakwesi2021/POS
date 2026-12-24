/*
 * Wrong PINs, passwords and card numbers are counted in the database, so the count survives a
 * restart and is the same whichever server a guess reaches.
 *
 * Failures are not forgiven by a success: otherwise someone could guess four times, sign in as
 * themselves, and carry on forever. Each further lock lasts twice as long, up to an hour.
 */
const storage = require('./storage');
const { addDays, today } = require('./util');

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 5 * 60 * 1000;
const MAX_LOCK_MS = 60 * 60 * 1000;
const FORGET_LOCKS_MS = 6 * 60 * 60 * 1000;
const KNOWN_CLIENT_DAYS = 90;

async function isLocked(key) {
    const { rows } = await storage.query('SELECT 1 FROM sign_in_limits WHERE key = $1 AND locked_until > $2', [key, Date.now()]);
    return rows.length > 0;
}

/** Counts a failed attempt. Returns true when this one locked the key. */
async function recordFailure(key, max = MAX_ATTEMPTS) {
    // One statement, so guesses sent at the same moment are each counted.
    const { rows } = await storage.query(`
        INSERT INTO sign_in_limits AS l (key, failures, first_at, locked_until, locks) VALUES ($1, 1, $2, 0, 0)
        ON CONFLICT (key) DO UPDATE SET (failures, first_at, locked_until, locks) = (
            SELECT CASE WHEN n >= $3 THEN 0 ELSE n END, CASE WHEN n >= $3 THEN until ELSE first END,
                CASE WHEN n >= $3 THEN until ELSE CASE WHEN same THEN l.locked_until ELSE 0 END END, CASE WHEN n >= $3 THEN past + 1 ELSE past END
            FROM (SELECT same, CASE WHEN same THEN l.failures ELSE 0 END + 1 AS n, CASE WHEN same THEN l.first_at ELSE $2::bigint END AS first, past,
                    $2::bigint + least($5::bigint, $4::bigint * (2 ^ least(past, 20))::bigint) AS until
                FROM (SELECT $2::bigint - l.first_at <= $6::bigint AS same,
                    CASE WHEN $2::bigint - l.first_at <= $6::bigint OR $2::bigint - greatest(l.first_at, l.locked_until) < $7::bigint THEN l.locks ELSE 0 END AS past) a) b)
        RETURNING failures = 0 AS locked`, [key, Date.now(), max, LOCK_MS, MAX_LOCK_MS, WINDOW_MS, FORGET_LOCKS_MS]);
    return rows[0].locked;
}

/** Addresses a store's staff have signed in from. They keep working while strangers are locked out. */
async function isKnownClient(storeId, client) {
    const { rows } = await storage.query('SELECT 1 FROM known_clients WHERE store_id = $1 AND client = $2', [storeId, client]);
    return rows.length > 0;
}

function rememberClient(storeId, client) {
    return storage.query('INSERT INTO known_clients VALUES ($1, $2, $3) ON CONFLICT (store_id, client) DO UPDATE SET seen_day = excluded.seen_day', [storeId, client, today()]);
}

/** Forgets what no longer matters. */
async function tidy() {
    const now = Date.now();
    await storage.query('DELETE FROM sign_in_limits WHERE greatest(first_at, locked_until) < $1', [now - FORGET_LOCKS_MS]);
    await storage.query('DELETE FROM used_approvals WHERE expires_at < $1', [now]);
    await storage.query('DELETE FROM known_clients WHERE seen_day < $1', [addDays(today(), -KNOWN_CLIENT_DAYS)]);
}

module.exports = { isLocked, recordFailure, isKnownClient, rememberClient, tidy };
