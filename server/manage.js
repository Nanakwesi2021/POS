#!/usr/bin/env node
/*
 * Command-line tasks for whoever hosts OmniPOS.
 *
 *   node manage.js add-operator <email> "<name>"    password from OMNIPOS_OPERATOR_PASSWORD or typed in
 *   node manage.js list-stores
 */
const readline = require('readline');
const stores = require('./stores');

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
        const op = stores.addOperator(email, name, password);
        console.log(`Operator ${op.email} can now sign in to the platform console.`);
    } else if (command === 'list-stores') {
        for (const s of stores.listStores()) {
            const b = stores.billingState(s);
            console.log(`${s.code.padEnd(12)} ${s.status.padEnd(10)} ${String(s.paidUntil || s.trialEndsOn || '-').padEnd(11)} ${b.ok ? 'trading' : 'blocked: ' + b.reason}  ${s.name}`);
        }
    } else {
        console.log('Commands: add-operator <email> "<name>", list-stores');
    }
})().catch(err => {
    console.error(err.message);
    process.exit(1);
});
