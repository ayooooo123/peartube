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

To serve the exact **908,829 B** `peartube_web_lite.wasm.br` and **3,356,962 B** `peartube_web.wasm.br` over the wire with RFC 9110 `Accept-Encoding` negotiation, `Content-Encoding: br`, and `Content-Type: application/wasm`, pair Cloudflare Pages static assets with the Pages Function below.

---

## Step 1: Assemble the Publish Directory

From the repository root, assemble a self-contained static directory (`dist-wasm-demo/`) without duplicating binaries in git:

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

## Step 2: Add `_headers` for Safe Caching & MIME

Create `dist-wasm-demo/_headers`. Note: do **not** attach `immutable` to unversioned `/assets/*.wasm` paths (use `immutable` only on `?v=<hash>` URLs handled in the Pages Function below):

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

*(Note: Both `.wasm` files are well under Cloudflare Pages' 25 MiB per-asset limit.)*

---

## Step 3: Add Cloudflare Pages Function to Serve `.wasm.br` (909 KB / 3.36 MB)

Create `dist-wasm-demo/functions/assets/[[path]].js`:

```js
// RFC 9110 Accept-Encoding negotiation for /assets/*.wasm -> precompressed .wasm.br / .wasm.gz / raw .wasm.
// Serves exact brotli-11 bytes (908,829 B lite / 3,356,962 B full) via FixedLengthStream + encodeBody: 'manual'.

function parseAcceptEncoding(header) {
  const explicit = new Map()
  // Absent header (null/undefined) means no client preference (RFC 9110 §12.5.3: any encoding allowed).
  // Explicitly empty header ("") means no content-coding is acceptable except identity.
  if (header === null || header === undefined) return { explicit, wildcardQ: 1 }
  let wildcardQ = null
  if (String(header).trim() === '') return { explicit, wildcardQ: null }

  for (const rawItem of String(header).split(',')) {
    const item = rawItem.trim()
    if (!item) continue
    const parts = item.split(';').map((s) => s.trim())
    const token = parts[0].toLowerCase()
    if (!token) continue
    let q = 1
    let badQ = false
    for (let i = 1; i < parts.length; i++) {
      const m = /^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i.exec(parts[i])
      if (m) {
        q = Number(m[1])
      } else if (/^q=/i.test(parts[i])) {
        badQ = true
      }
    }
    if (badQ) continue
    if (token === '*') {
      if (wildcardQ === 0 || q === 0) wildcardQ = 0
      else wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q)
      continue
    }
    const canonical = token === 'x-gzip' ? 'gzip' : token
    const prev = explicit.get(canonical)
    // Order-independent duplicate/alias resolution: any explicit q=0 excludes the encoding; else max q.
    if (prev === undefined) {
      explicit.set(canonical, q)
    } else if (prev === 0 || q === 0) {
      explicit.set(canonical, 0)
    } else {
      explicit.set(canonical, Math.max(prev, q))
    }
  }
  return { explicit, wildcardQ }
}

function qualityFor(parsed, encoding) {
  if (parsed.explicit.has(encoding)) return parsed.explicit.get(encoding)
  if (parsed.wildcardQ !== null) return parsed.wildcardQ
  return encoding === 'identity' ? 1 : 0
}

function rankEncodings(acceptHeader) {
  const parsed = parseAcceptEncoding(acceptHeader)
  // Tie-break order: br > gzip > identity
  const order = ['br', 'gzip', 'identity']
  return order
    .map((enc, idx) => ({ enc, q: qualityFor(parsed, enc), idx }))
    .filter((entry) => entry.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx))
    .map((entry) => entry.enc)
}

function cacheControlFor(url) {
  return url.searchParams.has('v')
    ? 'public, max-age=31536000, immutable, no-transform'
    : 'public, max-age=3600, no-transform'
}

export async function onRequest(context) {
  const { request, env } = context
  const url = new URL(request.url)

  if (!url.pathname.endsWith('.wasm') || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return env.ASSETS.fetch(request)
  }

  // Prefer Cloudflare's original clientAcceptEncoding over the edge-normalized header; preserve null vs "".
  const acceptHeader =
    request.cf?.clientAcceptEncoding !== undefined
      ? request.cf.clientAcceptEncoding
      : request.headers.get('Accept-Encoding')
  const ranked = rankEncodings(acceptHeader)
  if (ranked.length === 0) {
    return new Response('Not Acceptable', {
      status: 406,
      headers: { Vary: 'Accept-Encoding', 'Cache-Control': 'no-store' }
    })
  }

  const isHead = request.method === 'HEAD'
  for (const enc of ranked) {
    const ext = enc === 'br' ? '.br' : enc === 'gzip' ? '.gz' : ''
    const assetUrl = new URL(url.href)
    assetUrl.pathname = url.pathname + ext
    // Subfetch with Accept-Encoding: identity so env.ASSETS never auto-recompresses the sibling file.
    const subReq = new Request(assetUrl, {
      method: 'GET',
      headers: { 'Accept-Encoding': 'identity' }
    })
    const assetRes = await env.ASSETS.fetch(subReq)
    if (!assetRes.ok) continue

    const upstreamEnc = (assetRes.headers.get('content-encoding') || '').toLowerCase()
    if (upstreamEnc && upstreamEnc !== 'identity') {
      assetRes.body?.cancel?.()
      continue
    }

    const rawLen = Number(assetRes.headers.get('content-length') || 0)
    const headers = new Headers(assetRes.headers)
    headers.set('Content-Type', 'application/wasm')
    headers.set('Vary', 'Accept-Encoding')
    headers.set('Cache-Control', cacheControlFor(url))
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.delete('Content-Disposition')
    if (enc === 'identity') {
      headers.delete('Content-Encoding')
    } else {
      headers.set('Content-Encoding', enc)
    }

    // Build GET and HEAD from the same known-length representation headers.
    if (rawLen > 0) headers.set('Content-Length', String(rawLen))

    if (isHead) {
      assetRes.body?.cancel?.()
      return new Response(null, { status: 200, headers, encodeBody: 'manual' })
    }

    if (enc !== 'identity' && rawLen > 0 && typeof FixedLengthStream === 'function' && assetRes.body) {
      const fixed = new FixedLengthStream(rawLen)
      assetRes.body.pipeTo(fixed.writable).catch(() => {})
      return new Response(fixed.readable, { status: 200, headers, encodeBody: 'manual' })
    }

    return new Response(assetRes.body, {
      status: 200,
      headers,
      encodeBody: enc === 'identity' ? 'automatic' : 'manual'
    })
  }

  return new Response('Not Found', {
    status: 404,
    headers: { Vary: 'Accept-Encoding', 'Cache-Control': 'no-store' }
  })
}
```

> **Note on Cloudflare `workerd` #6830 (HTTP/3 `HEAD` `Content-Length`):** Cloudflare's `workerd` runtime has a known HTTP/3-specific issue (`cloudflare/workerd#6830`) where `Content-Length` can be lost on `HEAD` responses over HTTP/3 (not specific to `encodeBody: 'manual'`). Always verify **both** `GET` (`curl -sSD -`) and `HEAD` (`curl -sSI`) headers in Step 5.1 below after deploying, comparing `curl --http2 -sSI` vs `curl --http3 -sSI` if `HEAD` `Content-Length` is missing.

---

## Step 4: Deploy to Cloudflare Pages (Manual Owner Step)

> **Important:** Do **NOT** use Cloudflare Dashboard Direct Upload (drag-and-drop) for a `functions/` directory — Cloudflare Pages Direct Upload does not compile `functions/`. Use one of the supported deployment methods below:

1. **Wrangler CLI (recommended):** Run from inside `dist-wasm-demo/` (the directory containing `functions/`):
   ```sh
   cd dist-wasm-demo
   npx wrangler pages deploy . --project-name peartube-wasm-demo
   ```
2. **Cloudflare Pages Git Integration:** Connect a dedicated deploy branch containing the assembled output + `functions/` at the configured Pages build output / Functions root.
3. **Direct Upload alternative (`_worker.js` Advanced Mode):** If you must use Dashboard Direct Upload without Wrangler/Git, place the handler above in `dist-wasm-demo/_worker.js` instead of `functions/assets/[[path]].js` and export a standard Module Worker entry point wrapping `onRequest`:
   ```js
   export default {
     fetch(request, env, ctx) {
       return onRequest({ request, env, waitUntil: ctx.waitUntil.bind(ctx) })
     }
   }
   ```

---

## Step 5: Post-Deploy Verification Checklist

Replace `https://peartube-wasm-demo.pages.dev` with your live Pages URL and run every check below before sharing on X / Show HN:

### 5.1 Verify Exact Precompressed Brotli-11 Bytes, SHA-256, `GET`/`HEAD` Parity & Negotiation Rules

```sh
BASE="https://peartube-wasm-demo.pages.dev"

# 1. GET headers + exact compressed-wire SHA-256 AND decompressed WASM SHA-256 (lite)
#    Expected headers: HTTP/2 200, content-encoding: br, content-type: application/wasm, content-length: 908829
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

# 4. RFC 9110 q=0 rejection check: br;q=0, gzip -> MUST return content-encoding: gzip (1105580 B), NOT br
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

### 5.2 Browser DevTools & Functional Checks
- [ ] Open `https://<your-domain>/demo/` in Chrome, Safari, and Firefox with DevTools Network tab open (Disable cache checked).
- [ ] Confirm `peartube_web_lite.wasm` shows `Content-Encoding: br`, `200`, encoded payload `908.8 KB`, and `peartube_web.wasm` is **NOT** fetched on page load.
- [ ] Drop a local `.mkv` (H.264/HEVC + AC-3/DTS/TrueHD + SRT/PGS + chapters): verify instant playback, `lite · 909 KB br` pill stays green, HUD preserves `0 SW video decoders`, shows MSE HW + Rust/WASM audio + open/seek timing, and zero network requests leave the browser for the local file.
- [ ] Drop a local `.avi` or Vorbis clip: verify live `lite -> full` lazy upgrade (`peartube_web.wasm` fetched on demand, HUD updates to `full · Build 3.36 MB br / 10.44 MB raw (lazy)`).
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
4. Test directly via `?url=https://<sample-url>` (or `?url=../samples/sintel-ac3-sample.mkv` for same-origin) or add `{ label: 'Sample MKV (AC-3 + subs)', url: '../samples/sintel-ac3-sample.mkv' }` to `SAMPLES` in `dist-wasm-demo/demo/demo.js`.
