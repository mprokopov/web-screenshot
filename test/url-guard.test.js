'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createGuard, isBlockedAddress, parseTargetUrl, BlockedTargetError, InvalidTargetError,
} = require('../src/url-guard');

const PUBLIC_IP = '93.184.215.14';

// Fake DNS so tests never touch the network.
function fakeLookup(table) {
    return async (host) => {
        if (!(host in table)) throw new Error('ENOTFOUND');
        return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };
}

const guard = createGuard({
    lookup: fakeLookup({
        'public.example': [PUBLIC_IP],
        'localhost': ['127.0.0.1', '::1'],
        'internal.example': ['10.0.0.5'],
        'mixed.example': [PUBLIC_IP, '192.168.1.1'],
        'metadata.example': ['169.254.169.254'],
    }),
});

test('isBlockedAddress blocks non-public ranges', () => {
    for (const ip of [
        '127.0.0.1', '127.1.2.3', '0.0.0.0', '10.0.0.1', '10.255.255.255', '172.16.0.1',
        '192.168.0.1', '169.254.169.254', '100.64.0.1', '224.0.0.1', '255.255.255.255',
        '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', '::ffff:127.0.0.1',
        '::ffff:169.254.169.254', '64:ff9b::a00:1', '2002:7f00:1::', 'not-an-ip',
    ]) {
        assert.equal(isBlockedAddress(ip), true, `${ip} should be blocked`);
    }
});

test('isBlockedAddress allows public unicast', () => {
    for (const ip of [PUBLIC_IP, '1.1.1.1', '2606:4700:4700::1111']) {
        assert.equal(isBlockedAddress(ip), false, `${ip} should be allowed`);
    }
});

test('parseTargetUrl rejects non-http(s) schemes and junk', () => {
    for (const raw of [
        'file:///etc/passwd', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,hi',
        'chrome://version', 'view-source:http://example.com', 'not a url', '', undefined,
        ['http://a', 'http://b'], 'http://' + 'a'.repeat(2100),
    ]) {
        assert.throws(() => parseTargetUrl(raw), InvalidTargetError, String(raw).slice(0, 40));
    }
});

test('checkUrl blocks loopback, private, link-local and metadata targets', async () => {
    for (const raw of [
        'http://127.0.0.1/',
        'http://127.0.0.1:2341/health',
        'http://localhost/',
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.example/',
        'http://10.1.2.3/',
        'http://internal.example/',
        'http://[::1]/',
        'http://[::ffff:7f00:1]/',
        'http://0x7f000001/', // WHATWG normalises to 127.0.0.1
        'http://2130706433/',
        'http://mixed.example/', // one bad record is enough
        'http://does-not-resolve.example/',
    ]) {
        await assert.rejects(guard.checkUrl(raw), BlockedTargetError, raw);
    }
});

test('checkUrl rejects file:// before any lookup', async () => {
    await assert.rejects(guard.checkUrl('file:///etc/passwd'), InvalidTargetError);
});

test('checkUrl allows a public https URL', async () => {
    const url = await guard.checkUrl('https://public.example/some/page?x=1');
    assert.equal(url.href, 'https://public.example/some/page?x=1');
});

test('resolve returns the vetted address for pinning', async () => {
    assert.deepEqual(await guard.resolve('public.example'), { address: PUBLIC_IP, family: 4 });
});
