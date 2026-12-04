'use strict';

// Regression tests for Guard's P1: proxied sockets must not outlive the
// browser's interest in them, and must not stall forever.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const { createEgressProxy } = require('../src/egress-proxy');
const { testGuard } = require('./helpers');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(cond, ms = 3000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error('condition not met in time');
        await wait(10);
    }
}

// Upstream that counts open sockets and can stall or abort.
async function startUpstream() {
    const state = { open: 0, total: 0 };
    const server = http.createServer((req, res) => {
        if (req.url === '/hang') return; // never answers
        if (req.url === '/stall-body') {
            res.writeHead(200, { 'content-length': '1000' });
            res.write('partial'); // never finishes
            return;
        }
        if (req.url === '/abort-body') {
            res.writeHead(200, { 'content-length': '1000' });
            res.write('partial');
            setTimeout(() => req.socket.destroy(), 20);
            return;
        }
        res.end('ok');
    });
    server.on('connection', (sock) => {
        state.open++;
        state.total++;
        sock.on('close', () => { state.open--; });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, port: server.address().port, state };
}

async function setup(t, timeoutMs) {
    const up = await startUpstream();
    const proxy = createEgressProxy({ guard: testGuard(), timeoutMs });
    const { port } = await proxy.listen();
    t.after(async () => { await proxy.close(); up.server.closeAllConnections(); up.server.close(); });
    return { up, proxy, proxyPort: port };
}

function proxiedRequest(proxyPort, url) {
    return http.request({ host: '127.0.0.1', port: proxyPort, path: url, method: 'GET', agent: false });
}

test('client disconnect releases the upstream socket (forward path)', async (t) => {
    const { up, proxyPort } = await setup(t, 60000);
    const req = proxiedRequest(proxyPort, `http://public.test:${up.port}/stall-body`);
    req.on('error', () => {});
    req.on('response', (res) => { res.on('error', () => {}); res.on('data', () => req.destroy()); });
    req.end();
    await until(() => req.destroyed);
    assert.equal(up.state.total, 1);
    await until(() => up.state.open === 0);
});

test('client disconnect before upstream responds releases the socket', async (t) => {
    const { up, proxyPort } = await setup(t, 60000);
    const req = proxiedRequest(proxyPort, `http://public.test:${up.port}/hang`);
    req.on('error', () => {});
    req.end();
    await until(() => up.state.open === 1);
    req.destroy();
    await until(() => up.state.open === 0);
});

test('upstream that never answers hits the deadline and gets a 502', async (t) => {
    const { up, proxyPort } = await setup(t, 200);
    const started = Date.now();
    const status = await new Promise((resolve, reject) => {
        const req = proxiedRequest(proxyPort, `http://public.test:${up.port}/hang`);
        req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
    });
    assert.equal(status, 502);
    assert.ok(Date.now() - started < 2000);
    await until(() => up.state.open === 0);
});

test('stalled body hits the deadline and the client sees an aborted response', async (t) => {
    const { up, proxyPort } = await setup(t, 200);
    const outcome = await new Promise((resolve) => {
        const req = proxiedRequest(proxyPort, `http://public.test:${up.port}/stall-body`);
        req.on('response', (res) => {
            res.on('end', () => resolve('clean-end'));
            res.on('aborted', () => resolve('aborted'));
            res.on('error', () => resolve('aborted'));
            res.resume();
        });
        req.on('error', () => resolve('aborted'));
        req.end();
    });
    assert.equal(outcome, 'aborted');
    await until(() => up.state.open === 0);
});

test('upstream abort mid-body is propagated, not turned into a clean end', async (t) => {
    const { up, proxyPort } = await setup(t, 60000);
    const outcome = await new Promise((resolve) => {
        const req = proxiedRequest(proxyPort, `http://public.test:${up.port}/abort-body`);
        req.on('response', (res) => {
            res.on('end', () => resolve('clean-end'));
            res.on('aborted', () => resolve('aborted'));
            res.on('error', () => resolve('aborted'));
            res.resume();
        });
        req.on('error', () => resolve('aborted'));
        req.end();
    });
    assert.equal(outcome, 'aborted');
});

function openTunnel(proxyPort, authority) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: authority, agent: false });
        req.on('connect', (res, socket) => { socket.on('error', () => {}); resolve({ status: res.statusCode, socket }); });
        req.on('error', reject);
        req.end();
    });
}

test('closing a CONNECT tunnel client side closes the upstream', async (t) => {
    const { up, proxy, proxyPort } = await setup(t, 60000);
    const { status, socket } = await openTunnel(proxyPort, `public.test:${up.port}`);
    assert.equal(status, 200);
    await until(() => up.state.open === 1 && proxy.openTunnels() === 1);
    socket.destroy();
    await until(() => up.state.open === 0 && proxy.openTunnels() === 0);
});

test('idle CONNECT tunnels are torn down after the timeout', async (t) => {
    const { up, proxy, proxyPort } = await setup(t, 200);
    const { status, socket } = await openTunnel(proxyPort, `public.test:${up.port}`);
    assert.equal(status, 200);
    await until(() => proxy.openTunnels() === 0 && up.state.open === 0);
    await until(() => socket.destroyed || socket.readableEnded);
});

test('CONNECT to an unreachable port answers 502 and leaves no tunnel', async (t) => {
    const { proxy, proxyPort } = await setup(t, 60000);
    const closed = net.createServer();
    await new Promise((r) => closed.listen(0, '127.0.0.1', r));
    const deadPort = closed.address().port;
    await new Promise((r) => closed.close(r));
    const { status } = await openTunnel(proxyPort, `public.test:${deadPort}`);
    assert.equal(status, 502);
    assert.equal(proxy.openTunnels(), 0);
});
