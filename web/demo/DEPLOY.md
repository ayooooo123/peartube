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
   web/assets/peartube_web_h264.wasm web/assets/peartube_web_h264.wasm.gz web/assets/peartube_web_h264.wasm.br \
   web/assets/peartube_web_h265.wasm web/assets/peartube_web_h265.wasm.gz web/assets/peartube_web_h265.wasm.br \
   web/assets/peartube_web_vp9.wasm web/assets/peartube_web_vp9.wasm.gz web/assets/peartube_web_vp9.wasm.br \
   web/assets/peartube_web_av1.wasm web/assets/peartube_web_av1.wasm.gz web/assets/peartube_web_av1.wasm.br \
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

Run every check before sharing the demo:

```sh
BASE="https://<your-domain>"

# 1. GET headers + exact compressed-wire SHA-256 AND decompressed WASM SHA-256 (lite)
#    Expected headers: HTTP/2 200, content-encoding: br, content-type: application/wasm, content-length = size of web/assets/peartube_web_lite.wasm.br
curl -sSD - -o /tmp/lite.wasm.br -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm" \
  | grep -iE '^(http/|content-type|content-encoding|content-length|cache-control|vary)'
sha256sum /tmp/lite.wasm.br web/assets/peartube_web_lite.wasm.br
brotli -dc /tmp/lite.wasm.br | sha256sum && sha256sum web/assets/peartube_web_lite.wasm

# 2. HEAD parity check (verify status, matching representation headers, and 0-byte body;
#    if Content-Length is missing on HEAD, compare `curl --http2 -sSI` vs `curl --http3 -sSI` per workerd#6830)
curl -sSI -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm" \
  | grep -iE '^(http/|content-type|content-encoding|content-length|cache-control|vary)'
curl -sS --head -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm" -o /dev/null -w 'head_body_bytes=%{size_download}\n'

# 3. GET exact compressed-wire SHA-256 AND decompressed WASM SHA-256 (full)
curl -sS -H 'Accept-Encoding: br' "$BASE/assets/peartube_web.wasm" -o /tmp/full.wasm.br
sha256sum /tmp/full.wasm.br web/assets/peartube_web.wasm.br
brotli -dc /tmp/full.wasm.br | sha256sum && sha256sum web/assets/peartube_web.wasm

# 4. RFC 9110 q=0 rejection check: br;q=0, gzip -> MUST return content-encoding: gzip (size of the .wasm.gz sibling), NOT br
curl -sSD - -o /dev/null -H 'Accept-Encoding: br;q=0, gzip;q=1' "$BASE/assets/peartube_web_lite.wasm" \
  | grep -iE '^(http/|content-type|content-encoding|content-length|vary)'

# 5. Explicitly empty Accept-Encoding -> MUST return uncompressed identity (no content-encoding: br/gzip)
curl -sSD - -o /dev/null -H 'Accept-Encoding;' -H 'Accept-Encoding: ' "$BASE/assets/peartube_web_lite.wasm" \
  | grep -iE '^(http/|content-type|content-encoding|content-length|vary)'

# 6. Versioned ?v= URL -> MUST include immutable; unversioned -> MUST NOT include immutable
curl -sSD - -o /dev/null -H 'Accept-Encoding: br' "$BASE/assets/peartube_web_lite.wasm?v=test" \
  | grep -iE '^cache-control'
rm -f /tmp/lite.wasm.br /tmp/full.wasm.br
```

### Browser and functional checks

- [ ] Open `https://<your-domain>/demo/` in Chrome, Safari, and Firefox with DevTools Network tab open (Disable cache checked).
- [ ] Confirm `peartube_web_lite.wasm` shows `Content-Encoding: br`, `200`, an encoded payload the size of `web/assets/peartube_web_lite.wasm.br`, and `peartube_web.wasm` is **NOT** fetched on page load.
- [ ] Drop a local `.mkv` (H.264/HEVC + AC-3/DTS/TrueHD + SRT/PGS + chapters): verify instant playback, the `lite · … br` pill stays green, HUD preserves `0 SW video decoders`, shows MSE HW + Rust/WASM audio + open/seek timing, and zero network requests leave the browser for the local file.
- [ ] Drop a local `.avi` or Vorbis clip: verify live `lite -> full` lazy upgrade (`peartube_web.wasm` fetched on demand, HUD updates to `full · … br / … raw (lazy)`), and a software-only H.264 clip: verify upgrade to `peartube_web_h264.wasm` instead.
- [ ] Verify mobile Safari / iOS Safari inline playback (`playsinline`, `muted` video + Web Audio unlock button).

## Optional: Externally Hosted Sample Clips

Never commit binary video fixtures into git. Host any CC-BY sample clip same-origin on Cloudflare Pages (< 25 MiB, native HTTP 206) or on Cloudflare R2 with CORS allowing `GET`/`HEAD`, `Range` request header, and exposed `Content-Range`, `Content-Length`, `Accept-Ranges`, `Content-Disposition`.
