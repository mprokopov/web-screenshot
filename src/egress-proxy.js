'use strict';

// Local forward proxy that Chrome is forced through (--proxy-server).
//
// Every connection the browser makes - the page itself, redirects,
// subresources, fetch/XHR, WebSockets (tunnelled via CONNECT) - passes the
// URL guard here. The proxy resolves the hostname itself and connects to the
// vetted IP, so a DNS answer that changes between check and connect
// (DNS rebinding) cannot reach an internal address.

const http = require('http');
const net = require('net');
const { BlockedTargetError } = require('./url-guard');

const BLOCKED_HEADER = 'x-egress-blocked';

// Hop-by-hop headers that must not be forwarded (RFC 9110 7.6.1).
const HOP_BY_HOP = [
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function parseAuthority(authority) {
    // "host:port" or "[v6]:port"
    const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority || '');
    if (!m) return null;
    const port = Number(m[2]);
    if (port < 1 || port > 65535) return null;
    return { host: m[1], port };
}

// timeoutMs: hard deadline for a forwarded HTTP exchange and idle timeout
// for CONNECT tunnels, so a stalled upstream can never pin sockets after the
// browser has given up on the request.
function createEgressProxy({ guard, log = () => {}, timeoutMs = 30000 }) {
    const tunnels = new Set();

    const server = http.createServer(async (req, res) => {
        let target;
        try {
            target = new URL(req.url);
        } catch (e) {
            res.writeHead(400).end();
            return;
        }
        if (target.protocol !== 'http:') {
            res.writeHead(403, { [BLOCKED_HEADER]: '1' }).end();
            return;
        }
        let addr;
        try {
            addr = await guard.resolve(target.hostname);
        } catch (e) {
            log(`egress blocked: ${target.host} (${e.message})`);
            res.writeHead(403, { [BLOCKED_HEADER]: '1', 'content-type': 'text/plain' })
                .end('Blocked by egress policy');
            return;
        }

        const headers = { ...req.headers, host: target.host };
        for (const h of HOP_BY_HOP) delete headers[h];

        if (res.destroyed) return; // browser gave up while we were resolving

        const upstream = http.request({
            host: addr.address,
            family: addr.family,
            port: target.port || 80,
            method: req.method,
            path: target.pathname + target.search,
            headers,
            setHost: false,
        }, (upRes) => {
            const resHeaders = { ...upRes.headers };
            for (const h of HOP_BY_HOP) delete resHeaders[h];
            res.writeHead(upRes.statusCode, resHeaders);
            upRes.pipe(res);
            // Upstream aborted mid-body: don't hand the browser a truncated
            // response that looks complete.
            upRes.on('aborted', () => res.destroy());
            upRes.on('error', () => res.destroy());
        });

        const deadline = setTimeout(() => {
            upstream.destroy(new Error('upstream deadline exceeded'));
        }, timeoutMs);
        const finish = () => clearTimeout(deadline);

        upstream.on('error', () => {
            finish();
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
        // The browser closed its side (render timeout, context closed, ...):
        // release the upstream socket immediately.
        res.on('close', () => {
            finish();
            if (!res.writableFinished) upstream.destroy();
        });
        req.pipe(upstream);
    });

    // HTTPS and WebSocket tunnels.
    server.on('connect', async (req, clientSocket, head) => {
        clientSocket.on('error', () => {});
        const authority = parseAuthority(req.url);
        if (!authority) {
            clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
            return;
        }
        let addr;
        try {
            addr = await guard.resolve(authority.host);
        } catch (e) {
            log(`egress blocked: ${req.url} (${e.message})`);
            clientSocket.end(`HTTP/1.1 403 Forbidden\r\n${BLOCKED_HEADER}: 1\r\n\r\n`);
            return;
        }
        if (clientSocket.destroyed) return;
        const upstream = net.connect({ host: addr.address, port: authority.port, family: addr.family });
        const pair = { clientSocket, upstream };
        tunnels.add(pair);
        const teardown = () => {
            tunnels.delete(pair);
            upstream.destroy();
            clientSocket.destroy();
        };
        // Idle timeout on both ends; covers a stalled connect as well.
        upstream.setTimeout(timeoutMs, teardown);
        clientSocket.setTimeout(timeoutMs, teardown);
        let established = false;
        upstream.once('connect', () => {
            established = true;
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => {});
        upstream.on('close', () => {
            if (!established && clientSocket.writable) {
                // Could not reach the target: answer the CONNECT, then let
                // the client close (its idle timeout still applies).
                tunnels.delete(pair);
                clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
                return;
            }
            teardown();
        });
        clientSocket.on('close', teardown);
    });

    // Plain (non-CONNECT) upgrade requests are not supported.
    server.on('upgrade', (req, socket) => {
        socket.on('error', () => {});
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    });

    return {
        server,
        listen(port = 0, host = '127.0.0.1') {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, host, () => resolve(server.address()));
            });
        },
        // For tests/diagnostics: open CONNECT tunnels.
        openTunnels() { return tunnels.size; },
        close() {
            return new Promise((resolve) => {
                for (const t of tunnels) { t.upstream.destroy(); t.clientSocket.destroy(); }
                tunnels.clear();
                server.closeAllConnections && server.closeAllConnections();
                server.close(() => resolve());
            });
        },
    };
}

module.exports = { createEgressProxy, BLOCKED_HEADER, parseAuthority, BlockedTargetError };
