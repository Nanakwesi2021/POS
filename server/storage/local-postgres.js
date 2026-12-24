/*
 * A private PostgreSQL for running OmniPOS on one computer, so there is nothing to set up.
 * It keeps its files in one folder and listens only on a socket inside a folder that only this
 * user can open, never on the network. Hosted installs set DATABASE_URL and don't use this.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const DATABASE = 'omnipos';
const USER = 'omnipos';
const PORT = 5432; // only names the socket file; nothing listens on this port
const MAX_SOCKET_PATH = 100;

function run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(command, args, { maxBuffer: 16 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
            if (err) reject(Object.assign(new Error(`${path.basename(command)} failed: ${(stderr || err.message).trim()}`), { code: err.code }));
            else resolve(stdout);
        });
        if (child.stdin) child.stdin.end();
    });
}

/** Finds a PostgreSQL program: OMNIPOS_PG_BIN, then the PATH, then the usual install folders. */
function findTool(name) {
    const versions = root => {
        try { return fs.readdirSync(root).sort((a, b) => parseFloat(b) - parseFloat(a)).map(v => path.join(root, v, 'bin')); } catch { return []; }
    };
    const dirs = [
        process.env.OMNIPOS_PG_BIN,
        ...(process.env.PATH || '').split(path.delimiter),
        '/opt/homebrew/bin', '/usr/local/bin',
        ...versions('/usr/lib/postgresql'), ...versions('/Library/PostgreSQL'), ...versions('C:\\Program Files\\PostgreSQL')
    ].filter(Boolean);
    const file = process.platform === 'win32' ? `${name}.exe` : name;
    const dir = dirs.find(d => fs.existsSync(path.join(d, file)));
    if (!dir) {
        throw new Error(`PostgreSQL is not installed (looked for "${name}"). Install it (macOS: brew install postgresql@16), `
            + 'set OMNIPOS_PG_BIN to its bin folder, or set DATABASE_URL to use a database elsewhere.');
    }
    return path.join(dir, file);
}

/** Socket paths have a short length limit, so a deep data folder uses a private folder in temp instead. */
function socketDir(dir) {
    if (path.join(dir, `.s.PGSQL.${PORT}`).length < MAX_SOCKET_PATH) return dir;
    const short = path.join('/tmp', `omnipos-${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 12)}`);
    fs.mkdirSync(short, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(short);
    if (!st.isDirectory() || st.uid !== os.userInfo().uid || (st.mode & 0o077)) throw new Error(`${short} is not private to this user`);
    return short;
}

/**
 * Starts the PostgreSQL kept in `dir`, creating it the first time. Safe to call when it is
 * already running. durable: false is for throwaway test data only.
 * Returns { connection, started, stop }.
 */
async function startLocal(dir, { durable = true } = {}) {
    if (process.platform === 'win32') throw new Error('Set DATABASE_URL to a PostgreSQL database: the built-in one needs macOS or Linux.');
    const pgCtl = findTool('pg_ctl');
    if (!fs.existsSync(path.join(dir, 'PG_VERSION'))) {
        // Built beside its final place, so an interrupted first start can't leave half a database.
        const fresh = `${dir}.new-${process.pid}`;
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.rmSync(fresh, { recursive: true, force: true });
        await run(findTool('initdb'), ['-D', fresh, '-U', USER, '--auth=trust', '--encoding=UTF8', '--locale=C', ...(durable ? ['--data-checksums'] : ['--no-sync'])]);
        fs.appendFileSync(path.join(fresh, 'postgresql.conf'), [
            '',
            '# OmniPOS',
            "listen_addresses = ''",
            'unix_socket_permissions = 0700',
            'max_connections = 60',
            'jit = off', // costs more than it saves on a shop's reports
            // A sale must survive a power cut. On a Mac only this method waits for the disk itself.
            ...(durable ? (process.platform === 'darwin' ? ['wal_sync_method = fsync_writethrough'] : [])
                : ['fsync = off', 'synchronous_commit = off', 'full_page_writes = off']),
            ''
        ].join('\n'));
        fs.renameSync(fresh, dir);
    }
    const sockets = socketDir(dir);
    const running = () => run(pgCtl, ['-D', dir, 'status']).then(() => true, () => false);
    let started = false;
    if (!await running()) {
        try {
            await run(pgCtl, ['-D', dir, '-w', '-t', '60', '-l', path.join(dir, 'server.log'), '-o', `-k "${sockets}" -p ${PORT}`, 'start'], { stdio: 'ignore' });
            started = true;
        } catch (err) {
            // Another OmniPOS process may have started it at the same moment.
            if (!await running()) throw new Error(`The local database did not start. See ${path.join(dir, 'server.log')}. (${err.message})`);
        }
    }
    const connection = { host: sockets, port: PORT, user: USER, database: DATABASE };
    await run(findTool('psql'), ['-h', sockets, '-p', String(PORT), '-U', USER, '-d', 'postgres', '-c', `CREATE DATABASE ${DATABASE}`])
        .catch(err => { if (!/already exists/.test(err.message)) throw err; });
    return {
        connection,
        started,
        stop: ({ mode = 'fast' } = {}) => run(pgCtl, ['-D', dir, '-m', mode, '-w', 'stop'])
    };
}

module.exports = { startLocal, findTool, run };
