'use strict';

// SSRF guard: decides whether the service may fetch a URL / connect to a host.
//
// Only http(s) targets are allowed, and every hostname is resolved before use.
// A target is refused when ANY of its addresses is outside public unicast
// space (loopback, RFC 1918, link-local incl. 169.254.169.254, CGNAT,
// unique-local, NAT64/6to4 wrappers, multicast, reserved, ...).
// The resolved address is returned so the caller can connect to exactly that
// IP, which closes the DNS-rebinding window between check and connect.

const dns = require('dns');
const net = require('net');
const ipaddr = require('ipaddr.js');

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

class BlockedTargetError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BlockedTargetError';
    }
}

class InvalidTargetError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InvalidTargetError';
    }
}

// true when the address must never be contacted.
function isBlockedAddress(address) {
    let parsed;
    try {
        // process() unwraps IPv4-mapped IPv6 (::ffff:127.0.0.1) to IPv4.
        parsed = ipaddr.process(stripBrackets(address));
    } catch (e) {
        return true; // not an IP we understand: fail closed
    }
    return parsed.range() !== 'unicast';
}

function stripBrackets(host) {
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

// Syntax/scheme validation only, no network. Returns a WHATWG URL.
// WHATWG parsing also normalises obfuscated IPv4 forms (0x7f.1, 2130706433).
function parseTargetUrl(raw) {
    if (typeof raw !== 'string' || raw.length === 0) {
        throw new InvalidTargetError("missing parameter 'url'");
    }
    if (raw.length > 2048) {
        throw new InvalidTargetError('url too long');
    }
    let url;
    try {
        url = new URL(raw);
    } catch (e) {
        throw new InvalidTargetError('url is not a valid absolute URL');
    }
    if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
        throw new InvalidTargetError('only http and https URLs are allowed');
    }
    if (!url.hostname) {
        throw new InvalidTargetError('url has no host');
    }
    return url;
}

// Creates a guard. Options exist for tests:
//   lookup(hostname) -> Promise<[{address, family}]>
//   isAllowed(address, hostname) -> boolean
function createGuard(options = {}) {
    const lookup = options.lookup ||
        ((hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true }));
    const isAllowed = options.isAllowed ||
        ((address) => !isBlockedAddress(address));

    // Resolve hostname and return one vetted {address, family}; throws
    // BlockedTargetError when the host (or any of its records) is not public.
    async function resolve(hostname) {
        const host = stripBrackets(hostname).toLowerCase();
        let addresses;
        if (net.isIP(host)) {
            addresses = [{ address: host, family: net.isIP(host) }];
        } else {
            try {
                addresses = await lookup(host);
            } catch (e) {
                throw new BlockedTargetError(`cannot resolve ${host}`);
            }
        }
        if (!addresses || addresses.length === 0) {
            throw new BlockedTargetError(`cannot resolve ${host}`);
        }
        for (const a of addresses) {
            if (!isAllowed(a.address, host)) {
                throw new BlockedTargetError(`${host} resolves to a non-public address`);
            }
        }
        return addresses[0];
    }

    // Full check of a user-supplied URL string. Returns the parsed URL.
    async function checkUrl(raw) {
        const url = parseTargetUrl(raw);
        await resolve(url.hostname);
        return url;
    }

    return { resolve, checkUrl };
}

module.exports = {
    BlockedTargetError,
    InvalidTargetError,
    createGuard,
    isBlockedAddress,
    parseTargetUrl,
};
