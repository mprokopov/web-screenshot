'use strict';

// Real Chrome, real egress proxy. Skipped when no browser is available
// (set PUPPETEER_EXECUTABLE_PATH or let puppeteer download one).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const puppeteer = require('puppeteer');
const sharp = require('sharp');
const { createEgressProxy } = require('../src/egress-proxy');
const { createRenderer, RenderError } = require('../src/renderer');
const { startSite, testGuard } = require('./helpers');

async function browserAvailable() {
    let p = process.env.PUPPETEER_EXECUTABLE_PATH;
    if (!p) {
        try { p = await puppeteer.executablePath(); } catch (e) { p = null; }
    }
    return Boolean(p && fs.existsSync(p));
}

test('e2e rendering through the egress proxy', async (t) => {
    if (!(await browserAvailable())) {
        t.skip('no Chrome available');
        return;
    }
    let secretHits = 0;
    const internal = await startSite({
        '/secret': (req, res) => { secretHits++; res.end('INTERNAL SECRET'); },
    });
    const site = await startSite({
        '/': (req, res) => res.setHeader('content-type', 'text/html').end(
            '<html><body style="background:#0a0"><h1>public page</h1></body></html>'),
        '/redirect-metadata': (req, res) => res.writeHead(302, {
            location: 'http://169.254.169.254/latest/meta-data/' }).end(),
        '/redirect-loopback': (req, res) => res.writeHead(302, {
            location: `http://127.0.0.1:${internal.port}/secret` }).end(),
        '/redirect-file': (req, res) => res.writeHead(302, { location: 'file:///etc/passwd' }).end(),
        '/subresource': (req, res) => res.setHeader('content-type', 'text/html').end(
            `<html><body><img src="http://127.0.0.1:${internal.port}/secret">` +
            `<script>fetch("http://localhost:${internal.port}/secret").catch(()=>{});` +
            `try{new WebSocket("ws://127.0.0.1:${internal.port}/secret")}catch(e){}</script></body></html>`),
    });

    const proxy = createEgressProxy({ guard: testGuard() });
    const { port } = await proxy.listen();
    const renderer = createRenderer({
        proxyUrl: `http://127.0.0.1:${port}`,
        sandbox: process.env.CHROME_SANDBOX !== 'false',
        navTimeoutMs: 15000,
        renderDelayMs: 0,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    });
    t.after(async () => {
        await renderer.close();
        await proxy.close();
        site.server.close();
        internal.server.close();
    });

    const pub = `http://public.test:${site.port}`;

    await t.test('renders an allowed page to a 1024x768 PNG', async () => {
        const buf = await renderer.render(`${pub}/`);
        const meta = await sharp(buf).metadata();
        assert.equal(meta.format, 'png');
        assert.equal(meta.width, 1024);
        assert.equal(meta.height, 768);
    });

    await t.test('redirect to the metadata IP is blocked', async () => {
        await assert.rejects(renderer.render(`${pub}/redirect-metadata`),
            (e) => e instanceof RenderError && e.blocked === true);
    });

    await t.test('redirect to loopback is blocked and never reaches the internal service', async () => {
        await assert.rejects(renderer.render(`${pub}/redirect-loopback`),
            (e) => e instanceof RenderError && e.blocked === true);
        assert.equal(secretHits, 0);
    });

    await t.test('redirect to file:// does not render', async () => {
        await assert.rejects(renderer.render(`${pub}/redirect-file`), RenderError);
    });

    await t.test('img/fetch/WebSocket to loopback from a public page are blocked', async () => {
        await renderer.render(`${pub}/subresource`);
        assert.equal(secretHits, 0);
    });

    await t.test('direct loopback URL is blocked even when the app pre-check is bypassed', async () => {
        await assert.rejects(renderer.render(`http://127.0.0.1:${internal.port}/secret`), RenderError);
        assert.equal(secretHits, 0);
    });
});
