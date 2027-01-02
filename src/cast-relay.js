// Ephemeral LAN HTTP reverse proxy for casting sender loopback streams (YouTube VirtualWebm, Rumble HlsTs, Odysee,
// PeerTube, Debrid, Usenet, BitTorrent) to a receiver on the same LAN.
// The sender's loopback API stays bound strictly to 127.0.0.1; this relay binds 0.0.0.0:0 lazily and exposes only one
// unguessable 128-bit random token path (/cast-relay/<32-hex>) for GET and HEAD requests.
import { createServer, request as httpRequest } from 'node:http'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { safeEqual } from './protocol.js'
import { logger } from '#logger'

const FORWARD_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges']

export function isLoopbackHost(host) {
  const clean = String(host || '')
    .trim()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .toLowerCase()
  if (!clean) return false
  if (clean === 'localhost' || clean === '::1' || clean === '0.0.0.0') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)
}

export function isHttpStreamUrl(raw) {
  const lower = String(raw || '')
    .trim()
    .toLowerCase()
  return lower.startsWith('http://') || lower.startsWith('https://')
}

export function urlIsLoopback(raw) {
  try {
    const parsed = new URL(String(raw || '').trim())
    return isLoopbackHost(parsed.hostname)
  } catch {
    return false
  }
}

function sendText(res, status, text) {
  if (res.headersSent) return res.end()
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}

function proxyRequest(req, res, target) {
  const headers = {}
  if (req.headers.range) headers.range = req.headers.range
  const upReq = httpRequest(
    {
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers
    },
    (upRes) => {
      const outHeaders = {}
      for (const name of FORWARD_HEADERS) {
        if (upRes.headers[name] !== undefined) outHeaders[name] = upRes.headers[name]
      }
      res.writeHead(upRes.statusCode || 502, outHeaders)
      if (req.method === 'HEAD') {
        upRes.destroy()
        res.end()
        return
      }
      upRes.pipe(res)
      upRes.on('error', () => {
        if (!res.destroyed) res.destroy()
      })
    }
  )
  upReq.setTimeout(20_000, () => upReq.destroy(new Error('Upstream timeout')))
  upReq.on('error', () => sendText(res, 502, 'Upstream stream unreachable'))
  res.on('close', () => {
    if (!upReq.destroyed) upReq.destroy()
  })
  upReq.end()
}

export function createCastStreamRelay() {
  // The one listener, as a promise: exposes and a close that come while it opens share it.
  let listening = null
  let active = null

  function handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'Method not allowed')
    }
    const pathname = String(req.url || '').split('?')[0]
    if (!pathname.startsWith('/cast-relay/')) return sendText(res, 404, 'Not found')
    const token = pathname.slice('/cast-relay/'.length)
    if (!token || token.includes('/') || !active || !safeEqual(active.token, token)) {
      return sendText(res, 404, 'Cast stream expired')
    }
    proxyRequest(req, res, active.target)
  }

  async function listen() {
    const srv = createServer(handleRequest)
    await new Promise((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(0, '0.0.0.0', () => {
        srv.removeListener('error', reject)
        resolve()
      })
    })
    return srv
  }

  function ensureListening() {
    if (listening) return listening
    const opening = listen()
    listening = opening
    opening.catch(() => {
      if (listening === opening) listening = null
    })
    return opening
  }

  return {
    async expose(targetUrl, lanHost, checkIntent) {
      if (!isHttpStreamUrl(targetUrl) || !urlIsLoopback(targetUrl)) {
        throw new Error('Only local loopback stream URLs can be relayed.')
      }
      const host = String(lanHost || '').trim()
      if (!host || isLoopbackHost(host)) {
        throw new Error('Connect to the same Wi-Fi/LAN as your TV to cast external streams.')
      }
      const { port } = (await ensureListening()).address()
      checkIntent?.()
      const token = b4a.toString(hypercoreCrypto.randomBytes(16), 'hex')
      active = { token, target: new URL(targetUrl) }
      return `http://${host}:${port}/cast-relay/${token}`
    },
    // Stop can outlive this stream. Its cleanup must not revoke a replacement.
    captureRelease() {
      const stream = active
      return () => {
        if (active === stream) active = null
      }
    },
    clear() {
      active = null
    },
    // Ends the stream `url` names, unless a newer expose already replaced it.
    release(url) {
      if (active && String(url || '').endsWith(`/cast-relay/${active.token}`)) active = null
    },
    async close() {
      active = null
      const opening = listening
      listening = null
      const srv = await opening?.catch((err) => {
        logger.debug('cast-relay close listen error:', err?.message || err)
        return null
      })
      if (!srv) return
      await new Promise((resolve) => {
        try {
          srv.close(() => resolve())
        } catch (err) {
          logger.debug('cast-relay close failed:', err?.message || err)
          resolve()
        }
      })
    }
  }
}
