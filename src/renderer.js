'use strict';

// Owns one shared Chrome instance. Each render gets its own incognito
// browser context (no cookies/storage shared between requests) and always
// closes it, whatever happens.

const puppeteer = require('puppeteer');
const { BLOCKED_HEADER } = require('./egress-proxy');

// Schemes a page may load without going through the network proxy.
const LOCAL_SCHEMES = new Set(['http:', 'https:', 'data:', 'blob:', 'about:']);

class RenderError extends Error {
    constructor(message, { blocked = false } = {}) {
        super(message);
        this.name = 'RenderError';
        this.blocked = blocked;
    }
}

function chromeArgs({ proxyUrl, sandbox }) {
    const args = [
        `--proxy-server=${proxyUrl}`,
        // Chrome bypasses proxies for localhost by default; remove that so
        // loopback requests hit the guard too.
        '--proxy-bypass-list=<-loopback>',
        // Keep WebRTC from opening UDP sockets around the proxy.
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--disable-background-networking',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--disable-extensions',
    ];
    if (!sandbox) args.push('--no-sandbox', '--disable-setuid-sandbox');
    return args;
}

function createRenderer({ proxyUrl, sandbox = true, navTimeoutMs = 30000, renderDelayMs = 2000,
    viewport = { width: 1024, height: 768 }, executablePath, log = () => {} }) {
    let browserPromise = null;

    function getBrowser() {
        if (!browserPromise) {
            browserPromise = puppeteer.launch({
                headless: true,
                executablePath: executablePath || undefined,
                args: chromeArgs({ proxyUrl, sandbox }),
            }).then((browser) => {
                browser.on('disconnected', () => {
                    log('browser disconnected, will relaunch on next request');
                    browserPromise = null;
                });
                return browser;
            }, (err) => {
                browserPromise = null;
                throw err;
            });
        }
        return browserPromise;
    }

    async function render(url) {
        const browser = await getBrowser();
        const context = await browser.createBrowserContext();
        try {
            const page = await context.newPage();
            page.setDefaultTimeout(navTimeoutMs);
            await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
            await page.setRequestInterception(true);
            page.on('request', (request) => {
                if (request.isInterceptResolutionHandled()) return;
                let scheme;
                try { scheme = new URL(request.url()).protocol; } catch (e) { scheme = null; }
                if (LOCAL_SCHEMES.has(scheme)) request.continue();
                else request.abort('blockedbyclient');
            });

            let response;
            try {
                response = await page.goto(url, { waitUntil: 'networkidle0', timeout: navTimeoutMs });
            } catch (e) {
                throw new RenderError(`navigation failed: ${e.message}`);
            }
            if (response && response.headers()[BLOCKED_HEADER]) {
                throw new RenderError('navigation blocked by egress policy', { blocked: true });
            }
            if (renderDelayMs > 0) await new Promise((r) => setTimeout(r, renderDelayMs));
            return Buffer.from(await page.screenshot({ type: 'png', fullPage: false }));
        } finally {
            await context.close().catch(() => {});
        }
    }

    async function close() {
        if (!browserPromise) return;
        const p = browserPromise;
        browserPromise = null;
        try { await (await p).close(); } catch (e) { /* already gone */ }
    }

    // Launch eagerly so a broken setup (e.g. no usable sandbox) fails at start.
    async function warmUp() {
        await getBrowser();
    }

    return { render, close, warmUp };
}

module.exports = { createRenderer, RenderError, chromeArgs };
