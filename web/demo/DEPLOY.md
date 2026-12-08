# Deploying the Standalone PearTube WASM Demo on Cloudflare Pages

> **Do not deploy from CI automatically.** This checklist is for manual / owner-approved launch publishing.
> Neither `peartube_web_lite.wasm` nor `player-worker.js` requires `SharedArrayBuffer` or COOP/COEP headers.

---

## Why Cloudflare Pages + a Pages Function (Precompressed `.wasm.br` Requirement)

Committed build sizes in `web/assets/` (built by `sh web/build.sh` with `brotli -q 11` and `gzip -9`):

| File | Raw `.wasm` | Gzip-9 `.wasm.gz` | Brotli-11 `.wasm.br` |
|---|---:|---:|---:|
| `peartube_web_lite.wasm` | 2,300,507 B (2.30 MB) | 1,105,580 B (1.11 MB) | **908,829 B (909 KB)** |
| `peartube_web.wasm` | 10,435,349 B (10.44 MB) | 4,299,304 B (4.30 MB) | **3,356,962 B (3.36 MB)** |

Plain static hosting (GitHub Pages / default Cloudflare Pages without a Function) serves raw `.wasm` and compresses dynamically on the edge (~1.0–1.15 MB gzip or medium-quality Brotli), **ignoring** the committed `brotli -q 11` `.wasm.br` files.

To serve the exact **908,829 B** `peartube_web_lite.wasm.br` and **3,356,962 B** `peartube_web.wasm.br` over the wire with `Content-Encoding: br` and `Content-Type: application/wasm`, pair Cloudflare Pages static assets with the small Pages Function below.

---

## Step 1: Assemble the Publish Directory

From the repository root, assemble a self-contained static directory (e.g., `dist-wasm-demo/`) without duplicating binaries in git:

```sh
rm -rf dist-wasm-demo
mkdir -p dist-wasm-demo/assets dist-wasm-demo/demo dist-wasm-demo/functions/assets

# Copy demo UI + worker shim
cp web/demo/index.html web/demo/demo.css web/demo/demo.js \
   web/demo/player-session.js web/demo/mse-bridge.js \
   web/demo/audio-engine.js web/demo/gl-renderer.js \
   web/demo/video-queue.js web/demo/subtitles.js web/demo/telemetry.js \
   web/demo/format.js web/demo/local-worker.js \
   dist-wasm-demo/demo/

# Copy worker + WASM binaries (raw, .gz, and .br)
cp web/assets/player-worker.js \
   web/assets/peartube_web_lite.wasm \
   web/assets/peartube_web_lite.wasm.gz \
   web/assets/peartube_web_lite.wasm.br \
   web/assets/peartube_web.wasm \
   web/assets/peartube_web.wasm.gz \
   web/assets/peartube_web.wasm.br \
   dist-wasm-demo/assets/
```

Optional root redirect (`dist-wasm-demo/_redirects`) so `https://<your-domain>/` opens the demo directly while preserving `../assets/` relative paths:

```text
/ /demo/ 302
```

---

## Step 2: Add `_headers` for Immutable Caching & Safe MIME

Create `dist-wasm-demo/_headers`:

```text
/assets/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=31536000, immutable
  X-Content-Type-Options: nosniff

/assets/player-worker.js
  Content-Type: text/javascript; charset=utf-8
  Cache-Control: public, max-age=3600
  X-Content-Type-Options: nosniff

/demo/*
  X-Content-Type-Options: nosniff
```

*(Note: Both `.wasm` files are well under Cloudflare Pages' 25 MiB per-asset limit.)*

---

## Step 3: Add Cloudflare Pages Function to Serve `.wasm.br` (909 KB / 3.36 MB)

Create `dist-wasm-demo/functions/assets/[[path]].js`:

```js
// Serves precompressed brotli-11 (.wasm.br) or gzip-9 (.wasm.gz) for /assets/*.wasm requests
// so browsers receive the exact 908,829 B lite and 3,356,962 B full payloads.
export async function onRequest(context) {
  const { request, env } = context
  const url = new URL(request.url)

  if (!url.pathname.endsWith('.wasm')) {
    return env.ASSETS.fetch(request)
  }

  const accept = (request.headers.get('accept-encoding') || '').toLowerCase()
  const candidates = []
  if (accept.includes('br')) candidates.push({ ext: '.br', encoding: 'br' })
  if (accept.includes('gzip')) candidates.push({ ext: '.gz', encoding: 'gzip' })

  for (const { ext, encoding } of candidates) {
    const precompressedUrl = new URL(url.href)
    precompressedUrl.pathname = url.pathname + ext
    const assetRes = await env.ASSETS.fetch(new Request(precompressedUrl, { method: request.method }))
    if (assetRes.ok) {
      const headers = new Headers(assetRes.headers)
      headers.set('Content-Type', 'application/wasm')
      headers.set('Content-Encoding', encoding)
      headers.set('Vary', 'Accept-Encoding')
      headers.set('Cache-Control', 'public, max-age=31536000, immutable')
      headers.set('X-Content-Type-Options', 'nosniff')
      headers.delete('Content-Disposition')
      // `encodeBody: 'manual'` tells Cloudflare Workers runtime not to re-compress or strip Content-Encoding.
      return new Response(request.method === 'HEAD' ? null : assetRes.body, {
        status: assetRes.status,
        headers,
        encodeBody: 'manual'
      })
    }
  }

  const rawRes = await env.ASSETS.fetch(request)
  const headers = new Headers(rawRes.headers)
  headers.set('Content-Type', 'application/wasm')
  headers.set('Vary', 'Accept-Encoding')
  headers.set('Cache-Control', 'public, max-age=31536000, immutable')
  return new Response(request.method === 'HEAD' ? null : rawRes.body, {
    status: rawRes.status,
    headers
  })
}
```

> **Important Cloudflare Workers note:** Keep `encodeBody: 'manual'` on the `Response` init so Cloudflare's edge runtime streams the already-compressed `brotli -q 11` bytes verbatim instead of re-encoding them at dynamic Brotli level 4. Also ensure the `functions/` directory is deployed from the project root (`wrangler pages deploy dist-wasm-demo` picks up `functions/` from the current working directory, so either `cd dist-wasm-demo && npx wrangler pages deploy . --project-name peartube-wasm-demo` or point Cloudflare Pages' Functions directory accordingly).

---

## Step 4: Deploy to Cloudflare Pages (Manual Owner Step)

```sh
cd dist-wasm-demo
npx wrangler pages deploy . --project-name peartube-wasm-demo
```

Or connect a dedicated deploy branch / manual Wrangler upload in the Cloudflare Dashboard (Pages → `peartube-wasm-demo`).

---

## Step 5: Post-Deploy Verification Checklist

Replace `https://peartube-wasm-demo.pages.dev` with your live Pages URL and run every check below before sharing on X / Show HN:

### 5.1 Verify Exact Precompressed Brotli-11 Sizes & Headers

```sh
# 1. Lite WASM over Brotli — MUST show content-encoding: br, content-type: application/wasm, content-length: 908829
curl -sSI -H 'Accept-Encoding: br' https://peartube-wasm-demo.pages.dev/assets/peartube_web_lite.wasm \
  | grep -iE '^(http/|content-type|content-encoding|content-length|cache-control|vary)'

# 2. Full WASM over Brotli — MUST show content-encoding: br, content-type: application/wasm, content-length: 3356962
curl -sSI -H 'Accept-Encoding: br' https://peartube-wasm-demo.pages.dev/assets/peartube_web.wasm \
  | grep -iE '^(http/|content-type|content-encoding|content-length|cache-control|vary)'

# 3. Gzip fallback check — MUST show content-encoding: gzip, content-length: 1105580
curl -sSI -H 'Accept-Encoding: gzip' https://peartube-wasm-demo.pages.dev/assets/peartube_web_lite.wasm \
  | grep -iE '^(http/|content-type|content-encoding|content-length|vary)'

# 4. End-to-end wire byte count check (downloads compressed stream and counts exact bytes)
curl -sS -H 'Accept-Encoding: br' https://peartube-wasm-demo.pages.dev/assets/peartube_web_lite.wasm | wc -c
# Expected: 908829
```

### 5.2 Browser DevTools & Functional Checks
- [ ] Open `https://<your-domain>/demo/` in Chrome, Safari, and Firefox with DevTools Network tab open (Disable cache checked).
- [ ] Confirm `peartube_web_lite.wasm` shows `Transferred: ~909 kB` (`Content-Encoding: br`, `200`), and `peartube_web.wasm` is **NOT** fetched on page load.
- [ ] Drop a local `.mkv` (H.264/HEVC + AC-3/DTS/TrueHD + SRT/PGS + chapters): verify instant playback, `lite · 909 KB br` pill stays green, HUD shows MSE HW + Rust/WASM audio + open/seek ms, and zero network requests leave the browser for the local file.
- [ ] Drop a local `.avi` or Vorbis clip: verify live `lite -> full` lazy upgrade (`peartube_web.wasm` fetched on demand, ~3.36 MB transferred, HUD updates to `full · 3.36 MB br / 10.44 MB raw (lazy)`).
- [ ] Verify mobile Safari / iOS Safari inline playback (`playsinline`, `muted` video + Web Audio unlock button).

---

## Step 6 (Optional): Hosting a Small Open-License Sample Clip

Do **not** commit binary video fixtures into git. If you want a 1-click "Try sample MKV" button for visitors who don't have a local `.mkv` handy:

1. Create a small (~3–5 MB, 10–15 s) CC-BY / public-domain Blender clip (e.g., *Big Buck Bunny* or *Sintel*) muxed to MKV with H.264 + 5.1 AC-3 + SRT/PGS subtitles + 2 chapters.
2. Host it either:
   - **Same-origin on Cloudflare Pages** (e.g. `dist-wasm-demo/samples/sintel-ac3-sample.mkv`, under 25 MiB — automatically supports HTTP `206 Partial Content` with zero CORS preflight), **or**
   - **On Cloudflare R2** with a CORS policy explicitly allowing:
     - `AllowedOrigins`: `["https://<your-domain>"]` (or `["*"]`)
     - `AllowedMethods`: `["GET", "HEAD"]`
     - `AllowedHeaders`: `["Range"]`
     - `ExposeHeaders`: `["Content-Range", "Content-Length", "Accept-Ranges"]`
3. Verify HTTP Range 206 support:
   ```sh
   curl -sSI -H 'Range: bytes=0-1023' https://<sample-url> | grep -iE '^(http/|content-range|content-length|accept-ranges|access-control)'
   ```
4. Test directly via `?url=https://<sample-url>` or add `{ label: 'Sample MKV (AC-3 + subs)', url: '../samples/sintel-ac3-sample.mkv' }` to `SAMPLES` in `dist-wasm-demo/demo/demo.js`.
