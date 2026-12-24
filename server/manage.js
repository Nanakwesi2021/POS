#!/usr/bin/env node
/*
 * Command-line tasks for whoever hosts OmniPOS.
 *
 *   node manage.js add-operator <email> "<name>"    password from OMNIPOS_OPERATOR_PASSWORD or typed in
 *   node manage.js list-stores
 *   node manage.js reset-pin <store code> [admin]   new one-time PIN for a locked-out admin
 *   node manage.js pin-off <store code> [admin]     open that shop without a PIN, on this computer only
 *   node manage.js pin-on <store code>              ask for the PIN again
 *   node manage.js backup                           save a backup now (the server also does this daily)
 *   node manage.js restore <file>                   go back to a backup; stop the server first
 */
const path = require('path');
const readline = require('readline');
const storage = require('./storage');
const stores = require('./stores');
const backups = require('./backup');

async function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => rl.question(question, resolve));
    rl.close();
    return answer;
}

(async () => {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'add-operator') {
        const [email, name] = args;
        if (!email) throw new Error('Usage: node manage.js add-operator <email> "<name>"');
        const password = process.env.OMNIPOS_OPERATOR_PASSWORD || await ask('Password (12+ characters): ');
        await stores.init();
        const op = await stores.addOperator(email, name, password);
        console.log(`Operator ${op.email} can now sign in to the platform console.`);
    } else if (command === 'list-stores') {
        await stores.init();
        for (const s of await stores.listStores()) {
            const b = stores.billingState(s);
            console.log(`${s.code.padEnd(12)} ${s.status.padEnd(10)} ${String(s.paidUntil || s.trialEndsOn || '-').padEnd(11)} ${b.ok ? 'trading' : 'blocked: ' + b.reason}  ${s.name}`);
        }
    } else if (command === 'reset-pin') {
        const [code, ...name] = args;
        if (!code) throw new Error('Usage: node manage.js reset-pin <store code> [admin name or id]');
        await stores.init();
        const { store, admin, pin } = await stores.resetAdminPin(code, name.join(' '));
        console.log(`New one-time PIN for ${admin.name} at ${store.name} (${store.code}): ${pin}\n`
            + 'It is shown only once. The old PIN no longer works, and OmniPOS asks for a new one at sign-in.');
    } else if (command === 'pin-off') {
        const [code, ...name] = args;
        if (!code) throw new Error('Usage: node manage.js pin-off <store code> [admin name or id]');
        await stores.init();
        const { store, admin } = await stores.turnPinOff(code, name.join(' '));
        console.log(`The PIN is off for ${store.name} (${store.code}). On this computer it opens as ${admin.name}, with full access for anyone using it.\n`
            + `To turn it back on: node server/manage.js pin-on ${store.code}`);
    } else if (command === 'pin-on') {
        if (!args[0]) throw new Error('Usage: node manage.js pin-on <store code>');
        await stores.init();
        const store = await stores.turnPinOn(args[0]);
        console.log(`${store.name} (${store.code}) asks for a PIN.`);
    } else if (command === 'backup') {
        await storage.connect();
        console.log(`Saved ${await backups.backup({ always: true })}`);
    } else if (command === 'restore') {
        await storage.connect();
        if (!args[0]) throw new Error(`Usage: node manage.js restore <file>\nBackups:\n${backups.list().map(f => `  ${path.join(backups.DIR, f)}`).join('\n') || '  none yet'}`);
        const answer = await ask('This replaces everything in the database with the backup. Type RESTORE to go on: ');
        if (answer.trim() !== 'RESTORE') throw new Error('Nothing was changed.');
        const { before } = await backups.restore(path.resolve(args[0]));
        console.log(`Restored. What was there before is saved in ${before}`);
    } else {
        console.log('Commands: add-operator <email> "<name>", list-stores, reset-pin <store code> [admin], pin-off <store code> [admin], pin-on <store code>, backup, restore <file>');
    }
})().then(() => storage.close(), async err => {
    console.error(err.message);
    await storage.close().catch(() => {});
    process.exit(1);
});
