import { request } from 'node:http'

// Use a direct socket, never an environment proxy, DNS, a redirect, or a catalog-supplied host.
export function loopback({ port, token, timeout = 30000 }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port')
  const origin = `http://127.0.0.1:${port}`
  const headers = { 'x-peartube-cli': '1' }
  if (token) headers.authorization = `Bearer ${token}`

  function send(path, method, extra, body) {
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        agent: false,
        method,
        path,
        headers: { ...headers, ...extra },
        signal: AbortSignal.timeout(timeout)
      }, resolve)
      req.once('error', reject)
      req.end(body)
    })
  }

  async function json(path, method = 'GET', body) {
    const response = await send(path, method, { 'content-type': 'application/json' }, JSON.stringify(body))
    if (response.statusCode !== 200) {
      response.destroy()
      if (response.statusCode === 401) throw new Error('Unauthorized; use --auth with PEARTUBE_API_TOKEN')
      if (response.statusCode === 404) throw new Error(`${path.split('?')[0]} unavailable on this peer`)
      throw new Error(`Peer request failed (HTTP ${response.statusCode})`)
    }
    let text = ''
    response.setEncoding('utf8')
    for await (const chunk of response) {
      text += chunk
      if (text.length > 32 * 1024 * 1024) throw new Error('Response too large; limit the query')
    }
    let data
    try {
      data = JSON.parse(text)
    } catch (err) {
      throw new Error('Invalid JSON from peer', { cause: err })
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid peer response')
    return data
  }

  async function probe({ key, streamUrl, size, cachedBytes }) {
    const url = new URL(streamUrl)
    if (url.origin !== origin || url.pathname !== '/v1/blob' || url.username || url.password) {
      throw new Error('Refusing non-local blob link')
    }
    if (!Number.isSafeInteger(size) || size < 1) throw new Error('Invalid blob size')
    const bytes = Math.min(size, 65536)
    const start = performance.now()
    const response = await send('/v1/blob' + url.search, 'GET', { range: `bytes=0-${bytes - 1}` })
    const range = response.headers['content-range']
    if (response.statusCode !== 206 || range !== `bytes 0-${bytes - 1}/${size}`) {
      response.destroy()
      throw new Error(`Invalid playback range (HTTP ${response.statusCode})`)
    }
    let firstByteMs
    let received = 0
    for await (const chunk of response) {
      firstByteMs ??= performance.now() - start
      received += chunk.length
      if (received > bytes) throw new Error('Oversized playback range')
    }
    if (received !== bytes) throw new Error('Incomplete playback range')
    return { key, bytes, firstByteMs, totalMs: performance.now() - start, cachedBytes }
  }

  return { json, probe }
}
