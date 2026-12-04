'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { createApp, parseScale } = require('../src/app');
const { createGuard } = require('../src/url-guard');
const { RenderError } = require('../src/renderer');

const guard = createGuard({
    lookup: async (host) => {
        if (host === 'public.example') return [{ address: '93.184.215.14', family: 4 }];
        throw new Error('ENOTFOUND');
    },
});

const silentLog = { error() {} };
const config = { maxConcurrentRenders: 2, maxBounces: 20 };

async function png(width = 1024, height = 768) {
    return sharp({ create: { width, height, channels: 3, background: '#336699' } }).png().toBuffer();
}

async function startApp(renderer, overrides = {}, log = silentLog) {
    const app = createApp({ guard, renderer, config: { ...config, ...overrides }, log });
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    return { server, base };
}

const q = (u, extra = '') => `/screenshot?url=${encodeURIComponent(u)}${extra}`;

test('parseScale', () => {
    assert.equal(parseScale(undefined), 1);
    assert.equal(parseScale('0.5'), 0.5);
    assert.equal(parseScale('99'), 5);
    assert.equal(parseScale('0.0001'), 0.01);
    assert.throws(() => parseScale('abc'));
    assert.throws(() => parseScale('-1'));
    assert.throws(() => parseScale(['1', '2']));
});

test('screenshot endpoint', async (t) => {
    const image = await png();
    let calls = 0;
    const renderer = { render: async () => { calls++; return image; } };
    const { server, base } = await startApp(renderer);
    t.after(() => server.close());

    await t.test('renders a public https URL', async () => {
        const r = await fetch(base + q('https://public.example/'));
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), image);
    });

    await t.test('regression: counter is released after successful renders', async () => {
        // Old code never decremented on success: request #4 bounced forever.
        for (let i = 0; i < 10; i++) {
            const r = await fetch(base + q('https://public.example/'), { redirect: 'manual' });
            assert.equal(r.status, 200, `request ${i}`);
        }
        const health = await (await fetch(base + '/health')).json();
        assert.equal(health.runningProcesses, 0);
    });

    await t.test('scale actually resizes', async () => {
        const r = await fetch(base + q('https://public.example/', '&scale=0.5'));
        const meta = await sharp(Buffer.from(await r.arrayBuffer())).metadata();
        assert.equal(meta.width, 512);
        assert.equal(meta.height, 384);
    });

    await t.test('base64 output', async () => {
        const r = await fetch(base + q('https://public.example/', '&base64=true'));
        assert.equal(r.headers.get('content-transfer-encoding'), 'base64');
        assert.deepEqual(Buffer.from(await r.text(), 'base64'), image);
    });

    for (const [target, status] of [
        ['file:///etc/passwd', 400],
        ['http://127.0.0.1/', 403],
        ['http://169.254.169.254/latest/meta-data/', 403],
        ['http://10.0.0.1/', 403],
        ['http://[::1]/', 403],
    ]) {
        await t.test(`refuses ${target} with ${status} and never renders it`, async () => {
            const before = calls;
            const r = await fetch(base + q(target));
            assert.equal(r.status, status);
            assert.equal(calls, before);
        });
    }

    await t.test('missing url is a 400', async () => {
        assert.equal((await fetch(base + '/screenshot')).status, 400);
    });

    await t.test('invalid scale is a 400', async () => {
        assert.equal((await fetch(base + q('https://public.example/', '&scale=abc'))).status, 400);
    });
});

test('render failures do not leak details and release the slot', async (t) => {
    const renderer = { render: async (u) => { throw new RenderError(`net::ERR_SECRET_INTERNAL_DETAIL at ${u}`); } };
    const logged = [];
    const { server, base } = await startApp(renderer, { maxConcurrentRenders: 1 }, { error: (m) => logged.push(m) });
    t.after(() => server.close());
    for (let i = 0; i < 3; i++) {
        const r = await fetch(base + q('https://user:pw@public.example/s3cr3t-path-token?token=abc123'), { redirect: 'manual' });
        assert.equal(r.status, 502);
        const body = await r.text();
        assert.doesNotMatch(body, /SECRET|token|ERR_/);
    }
    // Logs keep the error code and origin only: no path, query or credentials.
    assert.equal(logged.length, 3);
    for (const line of logged) {
        assert.equal(line, 'render failed for https://public.example: net::ERR_SECRET_INTERNAL_DETAIL');
    }
});

test('blocked navigation (e.g. redirect to a private IP) is a 403', async (t) => {
    const renderer = { render: async () => { throw new RenderError('blocked', { blocked: true }); } };
    const { server, base } = await startApp(renderer);
    t.after(() => server.close());
    assert.equal((await fetch(base + q('https://public.example/'))).status, 403);
});

test('busy redirect is relative and ignores the Host header', async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const renderer = { render: async () => { await gate; return png(); } };
    const { server, base } = await startApp(renderer, { maxConcurrentRenders: 1 });
    t.after(() => server.close());

    const first = fetch(base + q('https://public.example/'));
    await new Promise((r) => setTimeout(r, 50));
    const r = await fetch(base + q('https://public.example/', '&scale=0.5'), {
        redirect: 'manual', headers: { Host: 'evil.example' },
    });
    assert.equal(r.status, 302);
    const location = r.headers.get('location');
    assert.match(location, /^\/screenshot\?/);
    assert.doesNotMatch(location, /evil/);
    const params = new URLSearchParams(location.split('?')[1]);
    assert.equal(params.get('bounceCounter'), '1');
    assert.equal(params.get('url'), 'https://public.example/');
    assert.equal(params.get('scale'), '0.5');

    release();
    assert.equal((await first).status, 200);
});

test('busy beyond MAX_BOUNCES is a 503', async (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const renderer = { render: async () => { await gate; return png(); } };
    const { server, base } = await startApp(renderer, { maxConcurrentRenders: 1, maxBounces: 3 });
    t.after(() => server.close());
    const first = fetch(base + q('https://public.example/'));
    await new Promise((r) => setTimeout(r, 50));
    const r = await fetch(base + q('https://public.example/', '&bounceCounter=3'), { redirect: 'manual' });
    assert.equal(r.status, 503);
    release();
    await first;
});
