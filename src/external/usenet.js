// Usenet NZB parser, yEnc decoder, pure-socket NNTP reader, and HTTP Usenet bridge adapter.
// Plain NNTP uses `node:net` (mapped to `bare-net` in Bare) and TLS uses `node:tls` (mapped to `bare-tls`).
import net from 'node:net'
import tls from 'node:tls'
import b4a from 'b4a'
import { httpFetch, httpJson } from './http-client.js'

const VIDEO_EXT = /\.(?:mkv|mp4|m4v|mov|avi|webm|ts|m2ts)$/i

function decodeXml(raw) {
  return String(raw || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim()
}

export function parseNzb(xmlText) {
  const files = []
  const fileRe = /<file\b([^>]*)>([\s\S]*?)<\/file>/gi
  let m
  while ((m = fileRe.exec(String(xmlText || ''))) !== null) {
    const attrs = m[1]
    const body = m[2]
    const subjMatch = /subject=["']([^"']+)["']/i.exec(attrs)
    const subject = decodeXml(subjMatch?.[1] || '')
    const nameMatch = /"([^"]+\.[a-z0-9]{2,5})"/i.exec(subject)
    const filename = nameMatch ? nameMatch[1] : subject
    const segments = []
    const segRe =
      /<segment\b[^>]*bytes=["'](\d+)["'][^>]*number=["'](\d+)["'][^>]*>([^<]+)<\/segment>/gi
    let s
    while ((s = segRe.exec(body)) !== null) {
      segments.push({ bytes: Number(s[1]), number: Number(s[2]), messageId: decodeXml(s[3]) })
    }
    segments.sort((a, b) => a.number - b.number)
    const totalBytes = segments.reduce((sum, seg) => sum + seg.bytes, 0)
    if (segments.length) files.push({ subject, filename, segments, totalBytes })
  }
  return files
}

// CRC-32 (IEEE 802.3), the checksum yEnc puts in `pcrc32`/`crc32`. Bare has no zlib.crc32; this
// table loop costs about 2 ms per 750 KB article in both Node and Bare.
const CRC_TABLE = new Int32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[i] = c
}

function crc32(bytes) {
  let c = -1
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

const PCRC32_RE = /(?:^|\s)pcrc32=([0-9a-f]{8})(?=\s|$)/i
const CRC32_RE = /(?:^|\s)crc32=([0-9a-f]{8})(?=\s|$)/i

// Decodes one yEnc article and proves the part whole before any byte is used: the decoded length
// must equal the part's span (`=ypart begin/end`, or `size` on a single-part article), and its
// `pcrc32` (`crc32` on a single-part article) must match when present. yEnc lines carry no
// offsets, so a duplicated, missing or damaged line would otherwise yield wrong bytes silently.
export function decodeYenc(rawText) {
  const lines = String(rawText || '').split(/\r?\n/)
  let inBody = false
  let sawHeader = false
  let sawPart = false
  let endLine = null
  let begin = 0
  let end = 0
  let totalSize = 0
  const out = []

  for (const line of lines) {
    if (line.startsWith('=ybegin ')) {
      inBody = true
      sawHeader = true
      const sz = /\bsize=(\d+)/.exec(line)
      if (sz) totalSize = Number(sz[1])
      continue
    }
    if (line.startsWith('=ypart ')) {
      sawPart = true
      const b = /\bbegin=(\d+)/.exec(line)
      const e = /\bend=(\d+)/.exec(line)
      if (b) begin = Number(b[1]) - 1
      if (e) end = Number(e[1])
      continue
    }
    if (line.startsWith('=yend ')) {
      endLine = line
      break
    }
    if (!inBody) continue
    let escaped = false
    for (let i = 0; i < line.length; i++) {
      let ch = line.charCodeAt(i)
      if (escaped) {
        ch = (ch - 64 - 42) & 0xff
        out.push(ch)
        escaped = false
      } else if (ch === 61) {
        escaped = true
      } else {
        out.push((ch - 42) & 0xff)
      }
    }
  }
  if (!sawHeader) throw new Error('Missing yEnc header')
  if (!sawPart) {
    if (!totalSize) throw new Error('Missing yEnc decoded size')
    begin = 0
    end = totalSize
  }
  if (!(end > begin)) throw new Error('Invalid yEnc part span')
  const span = end - begin
  if (out.length > span) throw new Error('NNTP data exceeds its yEnc span')
  if (out.length < span) throw new Error('NNTP article is shorter than its =ypart span')
  const bytes = b4a.from(out)
  const crc =
    (endLine && PCRC32_RE.exec(endLine)) || (endLine && !sawPart && CRC32_RE.exec(endLine))
  if (crc && parseInt(crc[1], 16) !== crc32(bytes)) throw new Error('NNTP part fails its yEnc CRC')
  return { bytes, begin, end, totalSize }
}

async function openNntpSocket(server, timeoutMs) {
  const connectPlain = () =>
    new Promise((resolve, reject) => {
      const sock = net.connect({ host: server.host, port: server.port })
      const timer = setTimeout(() => {
        sock.destroy()
        reject(new Error('NNTP connect timed out'))
      }, timeoutMs)
      timer.unref?.()
      sock.once('connect', () => {
        clearTimeout(timer)
        resolve(sock)
      })
      sock.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  if (!server.tls) return connectPlain()
  if (typeof tls?.connect !== 'function') {
    throw new Error(
      'NNTP over TLS is unavailable on this runtime (configure a Usenet HTTP bridge instead)'
    )
  }
  return new Promise((resolve, reject) => {
    let timer = null
    const sock = tls.connect(
      { host: server.host, port: server.port, servername: server.host },
      () => {
        clearTimeout(timer)
        resolve(sock)
      }
    )
    timer = setTimeout(() => {
      sock.destroy()
      reject(new Error('NNTP TLS connect timed out'))
    }, timeoutMs)
    timer.unref?.()
    sock.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

function createLineReader(sock) {
  let buf = ''
  const waiters = []
  let closed = false

  const flush = () => {
    while (waiters.length) {
      const idx = buf.indexOf('\r\n')
      if (idx === -1) break
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      waiters.shift().resolve(line)
    }
  }
  sock.on('data', (chunk) => {
    buf += typeof chunk === 'string' ? chunk : b4a.toString(chunk, 'latin1')
    flush()
  })
  const failAll = (err) => {
    closed = true
    while (waiters.length) waiters.shift().reject(err)
  }
  sock.on('error', failAll)
  sock.on('close', () => failAll(new Error('NNTP connection closed')))

  const nextLine = (timeoutMs = 10_000) => {
    const idx = buf.indexOf('\r\n')
    if (idx !== -1) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      return Promise.resolve(line)
    }
    if (closed) return Promise.reject(new Error('NNTP connection closed'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('NNTP read timed out')), timeoutMs)
      timer.unref?.()
      waiters.push({
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      })
    })
  }

  return { nextLine }
}

async function nntpConnectAndAuth(server, timeoutMs = 10_000) {
  const sock = await openNntpSocket(server, timeoutMs)
  const reader = createLineReader(sock)
  const greeting = await reader.nextLine(timeoutMs)
  if (!greeting.startsWith('200') && !greeting.startsWith('201')) {
    sock.destroy()
    throw new Error(`NNTP refused connection: ${greeting}`)
  }
  if (server.username) {
    sock.write(`AUTHINFO USER ${server.username}\r\n`)
    const uRes = await reader.nextLine(timeoutMs)
    if (uRes.startsWith('381')) {
      sock.write(`AUTHINFO PASS ${server.password || ''}\r\n`)
      const pRes = await reader.nextLine(timeoutMs)
      if (!pRes.startsWith('281')) {
        sock.destroy()
        throw new Error(`NNTP auth failed: ${pRes}`)
      }
    } else if (!uRes.startsWith('281')) {
      sock.destroy()
      throw new Error(`NNTP auth failed: ${uRes}`)
    }
  }
  return { sock, reader, greeting }
}

export async function testNntpServer(server, { timeoutMs = 8_000 } = {}) {
  const { sock, greeting } = await nntpConnectAndAuth(server, timeoutMs)
  sock.write('QUIT\r\n')
  sock.end()
  return { ok: true, detail: greeting.slice(0, 120) }
}

export async function fetchNntpArticle(server, messageId, { timeoutMs = 15_000 } = {}) {
  const { sock, reader } = await nntpConnectAndAuth(server, timeoutMs)
  try {
    const id = messageId.startsWith('<') ? messageId : `<${messageId}>`
    sock.write(`BODY ${id}\r\n`)
    const status = await reader.nextLine(timeoutMs)
    if (!status.startsWith('222')) throw new Error(`NNTP BODY failed: ${status}`)
    const lines = []
    while (true) {
      const line = await reader.nextLine(timeoutMs)
      if (line === '.') break
      lines.push(line.startsWith('..') ? line.slice(1) : line)
    }
    sock.write('QUIT\r\n')
    sock.end()
    return lines.join('\n')
  } catch (err) {
    sock.destroy()
    throw err
  }
}

export async function resolveUsenetCandidate(
  usenetCfg,
  candidate,
  { allowPrivate = false, timeoutMs = 15_000 } = {}
) {
  const bridge = usenetCfg?.bridge
  if (bridge?.enabled && bridge.url) {
    const base = bridge.url.replace(/\/+$/, '')
    const headers = bridge.apiKey
      ? { authorization: `Bearer ${bridge.apiKey}`, 'x-api-key': bridge.apiKey }
      : {}
    const res = await httpJson(`${base}/api/resolve`, {
      method: 'POST',
      headers,
      body: { nzbUrl: candidate.nzbUrl, title: candidate.title },
      timeoutMs,
      allowPrivate
    })
    if (res.status >= 200 && res.status < 300 && res.data?.url) {
      return {
        kind: 'http',
        url: res.data.url,
        filename: res.data.filename || `${candidate.title}.mkv`,
        sizeBytes: Number(res.data.sizeBytes) || candidate.sizeBytes || 0,
        provider: `usenet-${bridge.type || 'bridge'}`
      }
    }
  }

  const servers = (usenetCfg?.servers || []).filter((s) => s && s.enabled !== false && s.host)
  if (!servers.length) {
    throw Object.assign(new Error('No Usenet NNTP server or HTTP bridge configured'), {
      status: 400
    })
  }
  const nzbRes = await httpFetch(candidate.nzbUrl, { timeoutMs, allowPrivate })
  if (nzbRes.status < 200 || nzbRes.status >= 300) {
    throw new Error(`Failed to download NZB (HTTP ${nzbRes.status})`)
  }
  const files = parseNzb(nzbRes.body)
  if (!files.length) throw new Error('NZB contained no downloadable files')
  const videos = files.filter((f) => VIDEO_EXT.test(f.filename))
  const chosen = (videos.length ? videos : files).sort((a, b) => b.totalBytes - a.totalBytes)[0]
  return {
    kind: 'nntp',
    server: servers[0],
    file: chosen,
    filename: chosen.filename || `${candidate.title}.mkv`,
    sizeBytes: chosen.totalBytes,
    provider: `nntp:${servers[0].name || servers[0].host}`
  }
}

export async function readNntpStreamRange(resolved, start, end, opts = {}) {
  const { server, file } = resolved
  const pieces = []
  let offset = 0
  for (const seg of file.segments) {
    const raw = await fetchNntpArticle(server, seg.messageId, opts)
    const decoded = decodeYenc(raw)
    const segStart = decoded.begin || offset
    const segEnd = segStart + decoded.bytes.byteLength - 1
    offset = segEnd + 1
    if (segEnd < start) continue
    if (segStart > end) break
    const sliceFrom = Math.max(0, start - segStart)
    const sliceTo = Math.min(decoded.bytes.byteLength, end - segStart + 1)
    pieces.push(decoded.bytes.subarray(sliceFrom, sliceTo))
    if (segEnd >= end) break
  }
  return b4a.concat(pieces)
}
