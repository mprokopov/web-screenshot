'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createEgressProxy, parseAuthority } = require('../src/egress-proxy');
const { startSite, testGuard } = require('./helpers');

function proxiedGet(proxyPort, absoluteUrl) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxyPort, path: absoluteUrl, method: 'GET' }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

function connect(proxyPort, authority) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: authority });
        req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
    });
}

test('egress proxy', async (t) => {
    const site = await startSite({ '/': (req, res) => res.end('hello from ' + req.headers.host) });
    const proxy = createEgressProxy({ guard: testGuard() });
    const { port } = await proxy.listen();
    t.after(async () => { await proxy.close(); site.server.close(); });

    await t.test('forwards plain http to an allowed host, pinned to the vetted IP', async () => {
        const r = await proxiedGet(port, `http://public.test:${site.port}/`);
        assert.equal(r.status, 200);
        assert.equal(r.body, `hello from public.test:${site.port}`);
    });

    for (const target of [
        `http://127.0.0.1:${site.port}/`,
        `http://localhost:${site.port}/`,
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/',
        `http://[::1]:${site.port}/`,
    ]) {
        await t.test(`blocks plain http to ${target}`, async () => {
            const r = await proxiedGet(port, target);
            assert.equal(r.status, 403);
            assert.equal(r.headers['x-egress-blocked'], '1');
        });
    }

    await t.test('tunnels CONNECT to an allowed host', async () => {
        assert.equal(await connect(port, `public.test:${site.port}`), 200);
    });

    for (const authority of ['127.0.0.1:443', '169.254.169.254:80', '10.0.0.1:443', '[::1]:443']) {
        await t.test(`blocks CONNECT to ${authority}`, async () => {
            assert.equal(await connect(port, authority), 403);
        });
    }
});

test('parseAuthority', () => {
    assert.deepEqual(parseAuthority('example.com:443'), { host: 'example.com', port: 443 });
    assert.deepEqual(parseAuthority('[::1]:8080'), { host: '[::1]', port: 8080 });
    assert.equal(parseAuthority('example.com'), null);
    assert.equal(parseAuthority('example.com:0'), null);
    assert.equal(parseAuthority('example.com:99999'), null);
});
