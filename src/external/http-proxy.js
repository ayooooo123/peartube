// Thin Range-capable HTTP stream passthrough for browser WASM and discover streams.
// Strips upstream ETag / Last-Modified / Vary validators and avoids piping error pages as media.
import { openUpstreamStream } from './http-client.js'

export async function serveHttpProxiedStream ({
  resolved,
  req,
  res,
  cors = {},
  allowPrivateUrls = false,
  opts = {}
}) {
  const contentType = opts.contentType || 'video/x-matroska'
  const upHeaders = {}
  if (req.headers.range) upHeaders.range = req.headers.range
  let upstream = null
  try {
    upstream = await openUpstreamStream(resolved.url, {
      method: req.method,
      headers: upHeaders,
      allowPrivate: allowPrivateUrls
    })
  } catch (err) {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(err.status || 502, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    }
    return
  }

  const code = upstream.status || 200
  if (code >= 400) {
    upstream.res.resume?.()
    upstream.req.destroy()
    if (!res.headersSent && !res.destroyed) {
      const errHeaders = { ...cors, 'content-type': 'application/json' }
      if (code === 416 && upstream.headers['content-range']) errHeaders['content-range'] = upstream.headers['content-range']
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
  res.writeHead(code, outHeaders)
  if (req.method === 'HEAD') {
    upstream.res.resume?.()
    upstream.req.destroy()
    res.end()
    return
  }
  res.flushHeaders?.()
  upstream.res.once('error', () => { if (!res.destroyed) res.destroy() })
  upstream.res.once('close', () => {
    if (!upstream.res.complete && !res.writableEnded && !res.destroyed) res.destroy()
  })
  res.once('close', () => upstream.req.destroy())
  upstream.res.pipe(res)
}
