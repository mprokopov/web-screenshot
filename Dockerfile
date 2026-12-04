# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:24-trixie-slim

# ---- dependencies --------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /build
# Chromium comes from Debian below; don't let puppeteer download its own.
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# ---- runtime -------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

# Debian's chromium is multi-arch (amd64 + arm64) and receives Debian
# security updates, so no third-party apt repo or signing key is needed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium \
        fonts-ipafont-gothic \
        fonts-wqy-zenhei \
        fonts-thai-tlwg \
        fonts-freefont-ttf \
        fonts-noto-color-emoji \
    && apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/* \
    # The service runs with plain `node`; drop the package managers (and the
    # CVEs in their bundled dependencies) from the runtime image.
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PORT=2341

WORKDIR /app
COPY --from=deps /build/node_modules ./node_modules
COPY package.json screenshot.js ./
COPY src ./src

USER node
EXPOSE 2341

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||2341)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "screenshot.js"]

# ---- test (docker build --target test .) ---------------------------------
FROM runtime AS test
COPY --chown=node:node test ./test
# `docker build` can't apply a seccomp profile, so the e2e test runs Chrome
# without its sandbox here; the URL guard and egress proxy are still tested.
RUN CHROME_SANDBOX=false node --test test/*.test.js

# ---- default image -------------------------------------------------------
FROM runtime AS release
