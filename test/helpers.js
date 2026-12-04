'use strict';

const http = require('http');
const { createGuard, isBlockedAddress } = require('../src/url-guard');

// Local HTTP server standing in for "a public website". It listens on
// 127.0.0.1, so tests use a guard that treats the hostname "public.test" as
// public (resolving to 127.0.0.1) while every other loopback/private target
// keeps the production policy.
function startSite(routes) {
    const server = http.createServer((req, res) => {
        const handler = routes[req.url.split('?')[0]];
        if (handler) return handler(req, res);
        res.writeHead(404).end('not found');
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
}

function testGuard() {
    return createGuard({
        lookup: async (host) => {
            if (host === 'public.test') return [{ address: '127.0.0.1', family: 4 }];
            throw new Error('ENOTFOUND');
        },
        isAllowed: (address, host) => host === 'public.test' || !isBlockedAddress(address),
    });
}

module.exports = { startSite, testGuard };
