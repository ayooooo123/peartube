// RFC 9110 Accept-Encoding negotiation for Cloudflare Pages `/assets/*.wasm`.
// Serves committed brotli-11 (`.wasm.br`) or gzip-9 (`.wasm.gz`) siblings via
// `encodeBody: 'manual'` instead of dynamic edge recompression.

export function parseAcceptEncoding(header) {
  const explicit = new Map()
  // Absent header means no client preference (RFC 9110 §12.5.3: any encoding allowed).
  // Explicitly empty header ("") means only identity is acceptable.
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

export function qualityFor(parsed, encoding) {
  if (parsed.explicit.has(encoding)) return parsed.explicit.get(encoding)
  if (parsed.wildcardQ !== null) return parsed.wildcardQ
  return encoding === 'identity' ? 0.0001 : 0
}

export function rankEncodings(acceptHeader) {
  const parsed = parseAcceptEncoding(acceptHeader)
  // Tie-break order: br > gzip > identity
  const order = ['br', 'gzip', 'identity']
  return order
    .map((enc, idx) => ({ enc, q: qualityFor(parsed, enc), idx }))
    .filter((entry) => entry.q > 0)
    .sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx))
    .map((entry) => entry.enc)
}

export function cacheControlFor(url) {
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
      await assetRes.body?.cancel?.()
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

    if (rawLen > 0) headers.set('Content-Length', String(rawLen))

    if (isHead) {
      await assetRes.body?.cancel?.()
      return new Response(null, { status: 200, headers, encodeBody: 'manual' })
    }

    const FixedLen = globalThis.FixedLengthStream
    if (enc !== 'identity' && rawLen > 0 && typeof FixedLen === 'function' && assetRes.body) {
      const fixed = new FixedLen(rawLen)
      assetRes.body.pipeTo(fixed.writable).catch((err) => {
        console.error('wasm demo stream pipe failed:', err)
      })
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
