# Deploying the Standalone PearTube WASM Demo on Cloudflare Pages

> **Manual owner-approved deploy only — never auto-deploy from CI.**
> Neither `peartube_web_lite.wasm` nor `player-worker.js` requires `SharedArrayBuffer` or COOP/COEP headers.

## Why a Pages Function Is Required

Plain static hosting serves raw `.wasm` and dynamically recompresses at medium quality, ignoring the committed `brotli -q 11` (`.wasm.br`) and `gzip -9` (`.wasm.gz`) siblings in `web/assets/`. Pair static assets with `web/demo/cf-pages-assets-function.js` (tested by `test/wasm-demo-function.test.js`) so Cloudflare Pages negotiates RFC 9110 `Accept-Encoding` with `encodeBody: 'manual'`.

## Step 1: Assemble `dist-wasm-demo/`

```sh
rm -rf dist-wasm-demo
mkdir -p dist-wasm-demo/assets dist-wasm-demo/demo dist-wasm-demo/functions/assets

cp web/demo/index.html web/demo/demo.css web/demo/demo.js \
   web/demo/player-session.js web/demo/mse-bridge.js \
   web/demo/audio-engine.js web/demo/gl-renderer.js \
   web/demo/video-queue.js web/demo/subtitles.js web/demo/telemetry.js \
   web/demo/format.js web/demo/local-worker.js \
   dist-wasm-demo/demo/

cp web/assets/player-worker.js \
   web/assets/peartube_web_lite.wasm web/assets/peartube_web_lite.wasm.gz web/assets/peartube_web_lite.wasm.br \
   web/assets/peartube_web.wasm web/assets/peartube_web.wasm.gz web/assets/peartube_web.wasm.br \
   dist-wasm-demo/assets/

cp web/demo/cf-pages-assets-function.js 'dist-wasm-demo/functions/assets/[[path]].js'
printf '/ /demo/ 302\n' > dist-wasm-demo/_redirects
```

Add `dist-wasm-demo/_headers` (never attach `immutable` to unversioned `/assets/*.wasm`; `?v=` is handled by `cf-pages-assets-function.js`):

```text
/assets/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=3600, no-transform
  X-Content-Type-Options: nosniff

/assets/player-worker.js
  Content-Type: text/javascript; charset=utf-8
  Cache-Control: public, max-age=3600
  X-Content-Type-Options: nosniff

/demo/*
  X-Content-Type-Options: nosniff
```

## Step 2: Deploy (Manual)

> **Never use Cloudflare Dashboard Direct Upload** — it does not compile `functions/`.

Deploy with Wrangler from `dist-wasm-demo/` (or Cloudflare Pages Git Integration):

```sh
cd dist-wasm-demo && npx wrangler pages deploy . --project-name peartube-wasm-demo
```

## Step 3: Post-Deploy Verification

> **Cloudflare `workerd` #6830 gotcha:** `HEAD` over HTTP/3 can drop `Content-Length`. Verify both `GET` and `HEAD`, comparing `curl --http2 -sSI` vs `curl --http3 -sSI` if `HEAD` lacks `Content-Length`.

```sh
BASE="https://<your-domain>"
curl -sS -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm" -o /tmp/lite.wasm.br
cmp /tmp/lite.wasm.br web/assets/peartube_web_lite.wasm.br && rm -f /tmp/lite.wasm.br
curl -sSD - -o /dev/null -H 'Accept-Encoding: br;q=0, gzip;q=1' "$BASE/assets/peartube_web_lite.wasm" | grep -iE '^(http/|content-encoding|content-length|vary)'
curl -sSD - -o /dev/null -H 'Accept-Encoding;' -H 'Accept-Encoding: ' "$BASE/assets/peartube_web_lite.wasm" | grep -iE '^(http/|content-encoding|vary)'
curl -sSD - -o /dev/null -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm?v=test" | grep -i '^cache-control'
```

## Optional: Externally Hosted Sample Clips

Never commit binary video fixtures into git. Host any CC-BY sample clip same-origin on Cloudflare Pages (< 25 MiB, native HTTP 206) or on Cloudflare R2 with CORS allowing `GET`/`HEAD`, `Range` request header, and exposed `Content-Range`, `Content-Length`, `Accept-Ranges`, `Content-Disposition`.
