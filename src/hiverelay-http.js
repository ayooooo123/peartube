import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import b4a from 'b4a'

// Parses `http://host:9100=APIKEY,https://relay.example.com,dht` into clean HTTP targets + DHT flag.
export function parseHiverelayConfig(
  rawRelays = [],
  defaultApiKey = null,
  defaultDiscover = false
) {
  let items = []
  if (Array.isArray(rawRelays)) items = rawRelays
  else if (typeof rawRelays === 'string') items = rawRelays.split(',')
  const targets = []
  const seen = new Set()
  let discover = Boolean(defaultDiscover)
  for (const item of items) {
    if (!item) continue
    if (item && typeof item === 'object' && item.url) {
      const url = String(item.url).trim().replace(/\/+$/, '')
      if (/^https?:\/\//i.test(url) && !seen.has(url)) {
        seen.add(url)
        targets.push({ url, apiKey: item.apiKey || defaultApiKey || null })
      }
      continue
    }
    const text = String(item).trim()
    if (!text) continue
    if (text === 'dht' || text === 'auto' || text === '1' || text === 'true') {
      discover = true
      continue
    }
    const eq = text.indexOf('=')
    const url = (eq > 0 ? text.slice(0, eq) : text).trim().replace(/\/+$/, '')
    const apiKey = eq > 0 ? text.slice(eq + 1).trim() : defaultApiKey || null
    if (/^https?:\/\//i.test(url) && !seen.has(url)) {
      seen.add(url)
      targets.push({ url, apiKey: apiKey || null })
    }
  }
  return { targets, discover }
}

export function requestJson(
  url,
  { method = 'GET', headers = {}, body = null, timeoutMs = 10_000 } = {}
) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch (err) {
      reject(err)
      return
    }
    const fn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
    const payload = body == null ? null : b4a.from(JSON.stringify(body))
    const reqHeaders = { accept: 'application/json', ...headers }
    if (payload) {
      reqHeaders['content-type'] = 'application/json'
      reqHeaders['content-length'] = String(payload.byteLength)
    }
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => {
      req.destroy()
      done(new Error(`HiveRelay HTTP timeout (${method} ${url})`))
    }, timeoutMs)
    timer.unref?.()
    const req = fn(parsed, { method, headers: reqHeaders }, (res) => {
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        const buf = typeof chunk === 'string' ? b4a.from(chunk) : chunk
        total += buf.byteLength
        if (total > 1024 * 1024) {
          req.destroy()
          done(new Error('HiveRelay response exceeded 1 MiB'))
          return
        }
        chunks.push(buf)
      })
      res.on('end', () => {
        let json = null
        try {
          json = chunks.length ? JSON.parse(b4a.toString(b4a.concat(chunks))) : {}
        } catch {
          json = null
        }
        done(null, { status: res.statusCode || 0, data: json })
      })
    })
    req.on('error', (err) => done(err))
    if (payload) req.write(payload)
    req.end()
  })
}
