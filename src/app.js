'use strict';

const express = require('express');
const sharp = require('sharp');
const { BlockedTargetError, InvalidTargetError } = require('./url-guard');

const MIN_SCALE = 0.01;
const MAX_SCALE = 5;

function parseScale(raw) {
    if (raw === undefined || raw === '') return 1;
    if (typeof raw !== 'string' || !/^\d*\.?\d+$/.test(raw)) {
        throw new InvalidTargetError('scale must be a positive number');
    }
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, parseFloat(raw)));
}

// Relative redirect back to the same endpoint with bounceCounter set.
// Never built from the Host header, so it cannot point at another site.
function busyRedirectLocation(req, bounceCounter) {
    const params = new URLSearchParams(req.originalUrl.split('?')[1] || '');
    params.set('bounceCounter', String(bounceCounter));
    return `${req.baseUrl}${req.path}?${params.toString()}`;
}

function createApp({ guard, renderer, config, log = console }) {
    const { maxConcurrentRenders, maxBounces } = config;
    let running = 0;

    const app = express();
    app.disable('x-powered-by');

    app.get('/health', (req, res) => {
        res.json({ status: 'ok', timestamp: new Date().toISOString(), runningProcesses: running });
    });

    app.get('/screenshot', async (req, res) => {
        let url;
        let scale;
        try {
            scale = parseScale(req.query.scale);
            url = await guard.checkUrl(req.query.url);
        } catch (e) {
            if (e instanceof InvalidTargetError) return res.status(400).type('text').send(e.message);
            if (e instanceof BlockedTargetError) return res.status(403).type('text').send('target not allowed');
            log.error('validation error', e);
            return res.status(500).type('text').send('internal error');
        }

        if (running >= maxConcurrentRenders) {
            const previous = Number.parseInt(req.query.bounceCounter, 10);
            const bounce = Number.isFinite(previous) && previous > 0 ? previous + 1 : 1;
            if (bounce > maxBounces) {
                return res.status(503).set('Retry-After', '5').type('text').send('busy, try again later');
            }
            // Delay grows with each bounce so clients back off, as before.
            const delay = Math.min(bounce, 20) * 1000;
            const timer = setTimeout(() => {
                res.redirect(302, busyRedirectLocation(req, bounce));
            }, delay);
            res.on('close', () => clearTimeout(timer));
            return;
        }

        running++;
        try {
            let png = await renderer.render(url.href);
            if (scale !== 1) {
                // sharp has no "scale" option (the old code passed one and it
                // was ignored), so compute the target width explicitly.
                const { width } = await sharp(png).metadata();
                png = await sharp(png).resize({ width: Math.max(1, Math.round(width * scale)) }).png().toBuffer();
            }
            res.set('Content-Type', 'image/png');
            if (req.query.base64 !== undefined && req.query.base64 !== 'false') {
                res.set('Content-Transfer-Encoding', 'base64');
                return res.send(png.toString('base64'));
            }
            return res.send(png);
        } catch (e) {
            // Query strings and credentials can carry tokens, and puppeteer
            // messages embed the full URL: log origin + path and the error code only.
            const reason = (/net::ERR_[A-Z_]+/.exec(e.message) || [e.blocked ? 'blocked' : e.name])[0];
            log.error(`render failed for ${url.origin}${url.pathname}: ${reason}`);
            if (e.blocked) return res.status(403).type('text').send('target not allowed');
            return res.status(502).type('text').send('could not render the requested page');
        } finally {
            running--;
        }
    });

    app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
        log.error('unhandled error', err);
        res.status(500).type('text').send('internal error');
    });

    return app;
}

module.exports = { createApp, parseScale, busyRedirectLocation };
