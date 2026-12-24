/*
 * Sends stock webhooks to a store's website. The address is chosen by a store's admin, so it must
 * not reach this server's own network: the name is resolved here, private addresses are refused,
 * the connection goes to the address that was checked, and redirects are not followed.
 * OMNIPOS_ALLOW_LOCAL_WEBHOOKS=1 permits http://localhost for development.
 */
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');

const localAllowed = () => process.env.OMNIPOS_ALLOW_LOCAL_WEBHOOKS === '1';

const blocked = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
    ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]
    .forEach(([ip, bits]) => blocked.addSubnet(ip, bits, 'ipv4'));

/** True for anything that isn't an ordinary public internet address. */
function isPrivateAddress(ip) {
    if (net.isIPv4(ip)) return blocked.check(ip, 'ipv4');
    if (!net.isIPv6(ip)) return true;
    // Public IPv6 is 2000::/3. That leaves out loopback, link-local, unique-local and IPv4-mapped
    // addresses. 6to4 and NAT64/Teredo forms can carry a private IPv4 address, so they go too.
    const first = parseInt(ip.split(':')[0] || '0', 16);
    if ((first & 0xe000) !== 0x2000 || first === 0x2002) return true;
    return /^2001:0{0,4}:/i.test(ip);
}

/** Checks an address when it is saved. Returns the problem, or null. */
function webhookProblem(address) {
    let url;
    try { url = new URL(address); } catch { return 'Webhook address is not valid'; }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (localAllowed() && ['localhost', '127.0.0.1'].includes(host)) return null;
    if (url.protocol !== 'https:') return 'Webhook address must start with https://';
    if (url.username || url.password) return 'Webhook address cannot contain a user name or password';
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || (net.isIP(host) && isPrivateAddress(host))) {
        return 'Webhook address must be a public website';
    }
    return null;
}

/** DNS lookup that refuses private results. Used for the connection itself, so there is no gap to exploit. */
function publicLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (err, list) => {
        if (err) return callback(err);
        if (!list.length || list.some(a => isPrivateAddress(a.address))) return callback(new Error('Address is not public'));
        return options.all ? callback(null, list) : callback(null, list[0].address, list[0].family);
    });
}

function sendWebhook(address, body, headers) {
    return new Promise((resolve, reject) => {
        const problem = webhookProblem(address);
        if (problem) return reject(new Error(problem));
        const url = new URL(address);
        const local = url.protocol === 'http:' || ['localhost', '127.0.0.1'].includes(url.hostname);
        const req = (url.protocol === 'https:' ? https : http).request(url, {
            method: 'POST', timeout: 10000, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, ...(local ? {} : { lookup: publicLookup })
        }, res => { res.resume(); res.statusCode < 300 ? resolve() : reject(new Error(`Answered ${res.statusCode}`)); });
        req.on('timeout', () => req.destroy(new Error('Timed out')));
        req.on('error', reject);
        req.end(body);
        return undefined;
    });
}

module.exports = { sendWebhook, webhookProblem, isPrivateAddress };
