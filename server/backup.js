/*
 * Backups. While the server runs it saves the whole database (every store, staff, audit log and the
 * store list) to one file when it starts and once a day after that, and keeps the last 14.
 *
 * On by default for the database on this computer. For DATABASE_URL set OMNIPOS_BACKUPS=1, or use
 * your database provider's own backups. A backup on the same disk doesn't survive losing the disk:
 * copy the folder somewhere else as well, with .token-secret, which unlocks the M-Pesa settings.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const storage = require('./storage');
const { DATA_DIR } = require('./security');
const { findTool, run } = require('./storage/local-postgres');

const DIR = path.join(DATA_DIR, 'backups', 'database');
const KEPT = 14;
const EVERY_MS = 24 * 60 * 60 * 1000;
const NAME = /^omnipos-[\dT-]+Z-([0-9a-f]{12})\.dump$/;

/** Where the database is, as arguments and environment for PostgreSQL's own programs. Passwords stay out of the argument list. */
function target() {
    const c = storage.connectionInfo();
    if (!c.connectionString) return { args: ['-h', c.host, '-p', String(c.port), '-U', c.user], database: c.database, env: process.env };
    const url = new URL(c.connectionString);
    const env = { ...process.env, PGPASSWORD: decodeURIComponent(url.password), PGSSLMODE: url.searchParams.get('sslmode') || (process.env.DATABASE_SSL === 'no-verify' ? 'require' : 'prefer') };
    return { args: ['-h', url.searchParams.get('host') || url.hostname, '-p', url.port || '5432', '-U', decodeURIComponent(url.username)], database: decodeURIComponent(url.pathname.slice(1)), env };
}

const list = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter(f => NAME.test(f)).sort().reverse() : []);

/** Changes whenever anything worth backing up does. */
async function fingerprint() {
    const { rows } = await storage.query(`SELECT
        (SELECT string_agg(id || ':' || version || ':' || md5(doc::text), ',' ORDER BY id) FROM stores) AS stores,
        (SELECT string_agg(md5(doc::text), ',' ORDER BY id) FROM operators) AS operators`);
    return crypto.createHash('sha256').update(JSON.stringify(rows[0])).digest('hex').slice(0, 12);
}

/** Saves a backup unless nothing has changed since the newest one. Returns its path, or null. */
async function backup({ always = false } = {}) {
    const mark = await fingerprint();
    const [newest] = list();
    if (!always && newest && newest.match(NAME)[1] === mark) return null;
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const file = path.join(DIR, `omnipos-${new Date().toISOString().replace(/[:.]/g, '-')}-${mark}.dump`);
    const { args, database, env } = target();
    try {
        // Written under another name first, so a half-finished file never looks like a backup.
        await run(findTool('pg_dump'), [...args, '--format=custom', '--no-owner', '--no-privileges', '--file', `${file}.part`, database], { env });
        fs.chmodSync(`${file}.part`, 0o600);
        fs.renameSync(`${file}.part`, file);
    } finally {
        fs.rmSync(`${file}.part`, { force: true });
    }
    list().slice(KEPT).forEach(f => fs.unlinkSync(path.join(DIR, f)));
    return file;
}

/** Replaces everything in the database with a backup, all or nothing. The server must be stopped. */
async function restore(file) {
    if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
    const client = new Client(storage.connectionInfo());
    await client.connect();
    try {
        const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS free', [storage.RUNNING_LOCK]);
        if (!rows[0].free) throw new Error('Stop the OmniPOS server first: restoring under it could lose sales.');
        const before = await backup({ always: true });
        const { args, database, env } = target();
        await run(findTool('pg_restore'), [...args, '--clean', '--if-exists', '--single-transaction', '--no-owner', '--no-privileges', '--dbname', database, file], { env });
        return { before };
    } finally {
        await client.end();
    }
}

/** A backup now and every day. Trouble is reported and never stops the server. */
function schedule() {
    if (process.env.OMNIPOS_BACKUPS === '0' || (!storage.isLocal() && process.env.OMNIPOS_BACKUPS !== '1')) return;
    const go = () => backup().then(
        file => console.log(file ? `Backup saved: ${file}` : 'Backup: nothing has changed since the last one'),
        err => console.error(`WARNING: the backup failed. ${err.message}`)
    );
    go();
    setInterval(go, EVERY_MS).unref();
}

module.exports = { backup, restore, schedule, list, DIR };
