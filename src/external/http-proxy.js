// Thin Range-capable HTTP stream passthrough for browser WASM and discover streams.
// Strips upstream ETag / Last-Modified / Vary validators and avoids piping error pages as media.
import { createGuardedHttpsAgent, openUpstreamStream, sanitizeProxyHeaders } from './http-client.js'

// Shared SSRF-guarded keep-alive HTTPS agents keyed by allowPrivate so consecutive external
// Range streams reuse TCP+TLS sessions instead of paying a fresh handshake on every request.
const proxyHttpsAgents = new Map()
function getProxyHttpsAgent(allowPrivate) {
  const key = Boolean(allowPrivate)
  let agent = proxyHttpsAgents.get(key)
  if (!agent) {
    agent = createGuardedHttpsAgent(key, {
      maxSockets: 16,
      maxFreeSockets: 8,
      keepAliveMsecs: 15_000
    })
    if (agent) proxyHttpsAgents.set(key, agent)
  }
  return agent || false
}

export async function serveHttpProxiedStream({
  resolved,
  req,
  res,
  cors = {},
  allowPrivateUrls = false,
  allowLan = false,
  opts = {}
}) {
  const contentType = opts.contentType || 'video/x-matroska'
  const upHeaders = sanitizeProxyHeaders(resolved?.headers)
  if (req.headers.range) upHeaders.range = req.headers.range
  const reqAgent = opts.agent !== undefined ? opts.agent : getProxyHttpsAgent(allowPrivateUrls)
  const onAbort = (fn) => {
    if (res.destroyed) {
      fn()
      return null
    }
    res.once('close', fn)
    return () => res.removeListener('close', fn)
  }
  let upstream = null
  try {
    upstream = await openUpstreamStream(resolved.url, {
      method: req.method,
      headers: upHeaders,
      allowPrivate: allowPrivateUrls,
      allowLan,
      agent: reqAgent,
      onAbort
    })
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(err.status || 502, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }
  if (res.destroyed) {
    upstream.res.resume?.()
    upstream.req.destroy()
    return
  }

  let syntheticHead = false
  if (
    req.method === 'HEAD' &&
    (upstream.status === 403 || upstream.status === 405 || upstream.status === 501)
  ) {
    // CDNs like googlevideo.com reject HEAD with 403 while accepting a 1-byte Range GET.
    upstream.res.resume?.()
    upstream.req.destroy()
    try {
      const probeHeaders = { ...upHeaders, range: req.headers.range || 'bytes=0-0' }
      upstream = await openUpstreamStream(resolved.url, {
        method: 'GET',
        headers: probeHeaders,
        allowPrivate: allowPrivateUrls,
        allowLan,
        agent: reqAgent,
        onAbort
      })
      syntheticHead = !req.headers.range
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(err.status || 502, { ...cors, 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err.message }))
      }
      return
    }
    if (res.destroyed) {
      upstream.res.resume?.()
      upstream.req.destroy()
      return
    }
  }

  let code = upstream.status || 200
  if (code >= 400) {
    upstream.res.resume?.()
    upstream.req.destroy()
    if (!res.headersSent && !res.destroyed) {
      const errHeaders = { ...cors, 'content-type': 'application/json' }
      if (code === 416 && upstream.headers['content-range'])
        errHeaders['content-range'] = upstream.headers['content-range']
      res.writeHead(code, errHeaders)
      res.end(JSON.stringify({ error: `Upstream answered HTTP ${code}` }))
    }
    return
  }

  const outHeaders = { ...cors, 'accept-ranges': 'bytes' }
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (upstream.headers[h] !== undefined) outHeaders[h] = upstream.headers[h]
  }
  if (!outHeaders['content-type'] || outHeaders['content-type'] === 'application/octet-stream') {
    outHeaders['content-type'] = contentType
  }
  if (req.method === 'HEAD' && syntheticHead && code === 206 && outHeaders['content-range']) {
    const m = /\/(\d+)\s*$/.exec(String(outHeaders['content-range']))
    if (m) {
      code = 200
      outHeaders['content-length'] = m[1]
      delete outHeaders['content-range']
    }
  }
  res.writeHead(code, outHeaders)
  if (req.method === 'HEAD') {
    upstream.res.resume?.()
    upstream.req.destroy()
    res.end()
    return
  }
  res.flushHeaders?.()
  upstream.res.once('error', () => {
    if (!res.destroyed) res.destroy()
  })
  upstream.res.once('close', () => {
    if (!upstream.res.complete && !res.writableEnded && !res.destroyed) res.destroy()
  })
  res.once('close', () => upstream.req.destroy())
  upstream.res.pipe(res)
}
