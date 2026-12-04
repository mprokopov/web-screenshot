web-screenshot
==============

A stateless microservice that renders a PNG preview of a **public** web page.
Give it a URL and it returns a 1024 × 768 screenshot taken with headless Chromium (Puppeteer).

Originally by [rootzoll](https://github.com/rootzoll/web-screenshot); this fork is maintained by
[mprokopov](https://github.com/mprokopov/web-screenshot) and published as
[`mprokopov/webscreenshot`](https://hub.docker.com/r/mprokopov/webscreenshot) on Docker Hub.

## API

`GET /screenshot?url=<url-encoded URL>`

| Parameter | Description |
|-----------|-------------|
| `url` (required) | `http://` or `https://` URL of a public page. URL-encode it. |
| `scale` | Resize factor between 0.01 and 5 (default `1`), e.g. `0.5` returns 512 × 384. |
| `base64` | Any value except `false` returns the PNG as a base64 string (prefix it with `data:image/png;base64,` for inline use). |

```
curl -o example.png 'http://localhost:2341/screenshot?url=https%3A%2F%2Fexample.com'
```

| Status | Meaning |
|--------|---------|
| 200 | `image/png` body |
| 302 | Service busy, retry the relative `Location` (see [Scaling](#scaling)) |
| 400 | Missing or invalid `url` / `scale`, or a scheme other than http(s) |
| 403 | Target not allowed (see [Security](#security)) |
| 502 | The page could not be loaded or rendered |
| 503 | Still busy after `MAX_BOUNCES` redirects |

`GET /health` returns `{"status":"ok", ...}` and is used by the Docker `HEALTHCHECK`.

## Security

The service fetches URLs supplied by its callers, so it is built to be safe against
server-side request forgery (SSRF):

* Only `http` and `https` URLs are accepted, so `file://` and similar schemes are refused.
* Chromium is forced through an in-process egress proxy. Every connection the page makes
  (the page itself, redirects, images, scripts, `fetch`, WebSockets) is checked there.
  The proxy resolves the hostname itself and connects only to the vetted IP, which also
  defeats DNS rebinding.
* Loopback, private (RFC 1918), link-local (incl. cloud metadata `169.254.169.254`),
  CGNAT, unique-local IPv6, NAT64/6to4-wrapped and other non-public addresses are refused.
  A hostname is refused if *any* of its DNS records is non-public.
* Each request gets a fresh incognito browser context, so no cookies or storage are shared.
* Error responses are generic; details only go to the container log.

Still recommended: run the container on a network without access to anything sensitive,
and keep the image up to date (Chromium is the largest attack surface).

### Chromium sandbox

The image enables Chromium's own sandbox by default (`CHROME_SANDBOX=true`). Debian's
Chromium builds the sandbox from user namespaces, which Docker's default seccomp profile
blocks. Run the container with the bundled profile (Docker's default profile, plus
`clone`/`unshare` limited to user, PID and network namespaces):

```
docker run -d --name web-screenshot -p 2341:2341 \
  --security-opt seccomp=seccomp/chromium.json \
  mprokopov/webscreenshot
```

If you cannot pass a seccomp profile, set `-e CHROME_SANDBOX=false` to run Chromium
without its sandbox (the behaviour of releases up to 1.0.9). The service refuses to start
with an explanatory message when the sandbox is enabled but unusable.

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `2341` | Listen port |
| `MAX_CONCURRENT_RENDERS` | `2` | Renders running at once; plan ~250 MB RAM per render |
| `MAX_BOUNCES` | `20` | Busy redirects before answering 503 |
| `NAV_TIMEOUT_MS` | `30000` | Page load timeout |
| `RENDER_DELAY_MS` | `2000` | Wait after load before taking the screenshot |
| `CHROME_SANDBOX` | `true` | See [Chromium sandbox](#chromium-sandbox) |

## Build and run

```
docker build -t webscreenshot .
docker run -d --name web-screenshot -p 2341:2341 \
  --security-opt seccomp=seccomp/chromium.json webscreenshot
docker logs -f web-screenshot
```

The image is multi-arch (amd64 and arm64) because it uses Debian's `chromium` package.

## Development

Requires Node.js 22.12+ (`nvm use` picks the version from `.nvmrc`).

```
npm install        # also downloads a Chrome for Testing for local runs and tests
npm test           # unit, proxy and real-browser end-to-end tests
CHROME_SANDBOX=false npm start   # macOS Chrome has its own sandbox; the flag only matters on Linux
```

Run the whole suite against the Debian Chromium used in production:

```
docker build --target test .
```

CI (`.github/workflows/ci.yml`) runs the tests, builds the image and scans it with Trivy.
It never pushes images.

## Scaling

When `MAX_CONCURRENT_RENDERS` renders are already running, the service waits a moment and then
answers with a relative HTTP redirect to the same request plus a `bounceCounter` parameter.
Each bounce waits longer (1 s per bounce, up to 20 s). Behind a round-robin load balancer the
retry is likely to reach an idle instance, and most HTTP clients follow about 20 redirects.
After `MAX_BOUNCES` the service answers `503` with `Retry-After`.

For stress testing there is a Java project in `javatest/` (`StressTest.java`) that sends
250 parallel render requests.
