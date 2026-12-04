'use strict';

function intFromEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
    }
    return n;
}

function boolFromEnv(env, name, fallback) {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (/^(1|true|yes)$/i.test(raw)) return true;
    if (/^(0|false|no)$/i.test(raw)) return false;
    throw new Error(`${name} must be true or false, got "${raw}"`);
}

function loadConfig(env = process.env) {
    return {
        port: intFromEnv(env, 'PORT', 2341, { min: 1, max: 65535 }),
        maxConcurrentRenders: intFromEnv(env, 'MAX_CONCURRENT_RENDERS', 2, { min: 1, max: 64 }),
        maxBounces: intFromEnv(env, 'MAX_BOUNCES', 20, { min: 0, max: 100 }),
        navTimeoutMs: intFromEnv(env, 'NAV_TIMEOUT_MS', 30000, { min: 1000, max: 120000 }),
        renderDelayMs: intFromEnv(env, 'RENDER_DELAY_MS', 2000, { min: 0, max: 30000 }),
        chromeSandbox: boolFromEnv(env, 'CHROME_SANDBOX', true),
        executablePath: env.PUPPETEER_EXECUTABLE_PATH || undefined,
    };
}

module.exports = { loadConfig };
