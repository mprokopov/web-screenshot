'use strict';

const { loadConfig } = require('./src/config');
const { createGuard } = require('./src/url-guard');
const { createEgressProxy } = require('./src/egress-proxy');
const { createRenderer } = require('./src/renderer');
const { createApp } = require('./src/app');

async function main() {
    const config = loadConfig();
    const guard = createGuard();

    const proxy = createEgressProxy({ guard, log: (m) => console.log(m) });
    const proxyAddress = await proxy.listen(0, '127.0.0.1');

    const renderer = createRenderer({
        proxyUrl: `http://127.0.0.1:${proxyAddress.port}`,
        sandbox: config.chromeSandbox,
        navTimeoutMs: config.navTimeoutMs,
        renderDelayMs: config.renderDelayMs,
        executablePath: config.executablePath,
        log: (m) => console.log(m),
    });

    try {
        await renderer.warmUp();
    } catch (e) {
        console.error(`could not start Chrome: ${e.message.split('\n')[0]}`);
        if (config.chromeSandbox) {
            console.error('Chrome sandbox is enabled (CHROME_SANDBOX=true) but unusable here. Run the container with ' +
                '--security-opt seccomp=seccomp/chromium.json (see README), or set CHROME_SANDBOX=false.');
        }
        process.exit(1);
    }

    const app = createApp({ guard, renderer, config });
    const server = app.listen(config.port, () => {
        console.log(`web-screenshot listening on port ${config.port}`);
        console.log(`try: http://localhost:${config.port}/screenshot?url=https://example.com`);
        console.log(`MAX_CONCURRENT_RENDERS=${config.maxConcurrentRenders} CHROME_SANDBOX=${config.chromeSandbox}`);
    });

    const shutdown = async (signal) => {
        console.log(`${signal} received, shutting down`);
        server.close();
        await renderer.close();
        await proxy.close();
        process.exit(0);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
    console.error('failed to start', e);
    process.exit(1);
});
