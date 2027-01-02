import { createServer, request as httpRequest } from 'node:http'
import { randomBytes } from 'node:crypto'
import sodium from 'sodium-native'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import b4a from 'b4a'
import { page } from './ui.js'
import { qrSvg } from './qr.js'
import { mediaInfo, resolutionLabel } from './resolution.js'
import {
  handleArtRequest,
  handleLegacyArtRequest,
  handleMetaApiRoute,
  isClearnetMetaBlocked
} from './meta-http.js'
import { isStoryboardSheetToken } from './discover-storyboard.js'
import { withoutSubtitles } from './discover-video.js'
import { RECEIVER_HTML, RECEIVER_JS } from './chromecast-receiver.js'
import { diagnosticsReport } from './diagnostics.js'
import { MEDIA_FILE, ipv6Groups, mediaFormat, parseUri, safeEqual } from './protocol.js'
import { logger } from '#logger'

const MAX_BODY = 64 * 1024
const NO_CONTENT = Symbol('no content')
const HEX64 = /^[0-9a-f]{64}$/i
const PRIVATE_ADDR =
  /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)|^(::1$|f[cd][0-9a-f]{2}:|fe80:)/i
// bare-https wraps bare-tcp in HTTPSSocket without forwarding remoteAddress; unwrap .socket so LAN settings work over TLS.
const remoteAddr = (req) => req.socket?.remoteAddress || req.socket?.socket?.remoteAddress || ''
const reqProto = (req) =>
  req.socket?.encrypted ||
  (PRIVATE_ADDR.test(remoteAddr(req)) && req.headers['x-forwarded-proto'] === 'https')
    ? 'https'
    : 'http'
const httpErr = (msg, status) => Object.assign(new Error(msg), { status })

const CORP = { 'cross-origin-resource-policy': 'cross-origin' }
const CORS = {
  ...CORP,
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, range',
  'access-control-expose-headers':
    'content-length, content-range, accept-ranges, content-disposition'
}
const ISOLATION = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless'
}
const WEB_ASSET_PATHS = new Set([
  '/web/peartube_web.wasm',
  '/web/peartube_web.wasm.gz',
  '/web/peartube_web_lite.wasm',
  '/web/peartube_web_lite.wasm.gz',
  '/web/peartube_web_h264.wasm',
  '/web/peartube_web_h264.wasm.gz',
  '/web/peartube_web_h265.wasm',
  '/web/peartube_web_h265.wasm.gz',
  '/web/peartube_web_vp9.wasm',
  '/web/peartube_web_vp9.wasm.gz',
  '/web/peartube_web_av1.wasm',
  '/web/peartube_web_av1.wasm.gz',
  '/web/player-worker.js'
])

const ownerPath = (path) =>
  path === '/v1/settings' ||
  path === '/v1/restart' ||
  path === '/v1/diagnostics' ||
  path.startsWith('/v1/identity') ||
  path.startsWith('/v1/vault') ||
  path.startsWith('/v1/account') ||
  path.startsWith('/v1/pair') ||
  (path.startsWith('/v1/discover') &&
    !path.startsWith('/v1/discover/stream/') &&
    !path.startsWith('/v1/discover/sub/')) ||
  (path.startsWith('/v1/external') && !path.startsWith('/v1/external/stream/'))

const isWrite = (req) => req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE'
const isGetOrHead = (req) => req.method === 'GET' || req.method === 'HEAD'

const ipv4Literal = (h) => {
  const p = h.split('.')
  return p.length === 4 && p.every((s) => /^\d{1,3}$/.test(s) && Number(s) <= 255)
}
// Without a token, only IP literals, localhost, or .local hosts count as local (prevents DNS rebinding).
const localHost = (raw) => {
  if (!raw) return false
  try {
    const h = new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === 'localhost' || h.endsWith('.local') || ipv4Literal(h) || Boolean(ipv6Groups(h))
  } catch {
    return false
  }
}
const sameOrigin = (req) => {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

const etagOf = (buf) => {
  const hash = Buffer.alloc(32)
  sodium.crypto_generichash(hash, buf)
  return '"' + hash.toString('hex').slice(0, 32) + '"'
}
const notModified = (req, etag) => {
  const sent = String(req.headers['if-none-match'] || '')
  return sent.trim() === '*' || sent.includes(etag)
}

let pageAsset = null
function readPage() {
  if (!pageAsset) {
    const buf = Buffer.from(page, 'utf8')
    pageAsset = { buf, etag: etagOf(buf) }
  }
  return pageAsset
}

const webCache = new Map()
function readWebAsset(name) {
  if (webCache.has(name)) return webCache.get(name)
  const candidates = []
  try {
    candidates.push(decodeURIComponent(new URL('../web/assets/' + name, import.meta.url).pathname))
  } catch (err) {
    logger.debug('web asset URL resolve skipped:', err?.message || err)
  }
  candidates.push(join('web', 'assets', name))
  for (const file of candidates) {
    let buf
    try {
      buf = readFileSync(file)
    } catch {
      continue
    }
    const asset = { buf, etag: etagOf(buf) }
    webCache.set(name, asset)
    return asset
  }
  return null
}

function stremioToPearId(raw) {
  const clean = decodeURIComponent(raw).replace(/\.json$/i, '')
  if (/^tt\d+$/i.test(clean)) return `imdb:${clean.toLowerCase()}`
  const ep = clean.match(/^(tt\d+):(\d+):(\d+)$/i)
  if (ep) return `imdb:${ep[1].toLowerCase()}:s${ep[2].padStart(2, '0')}e${ep[3].padStart(2, '0')}`
  return clean.toLowerCase()
}

function pearToStremioMeta(entry) {
  const ep = entry.id.match(/^imdb:(tt\d+):s\d{2}e\d{2,3}$/)
  if (ep) return { id: ep[1], type: 'series', name: entry.title.replace(/\s+S\d{2}E\d{2,3}$/i, '') }
  const mv = entry.id.match(/^imdb:(tt\d+)$/)
  return mv ? { id: mv[1], type: 'movie', name: entry.title } : null
}

function readStream(host, port, search, start, end) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => req.destroy(new Error('Stream read timed out')), 4000)
    const fail = (err) => {
      clearTimeout(timer)
      reject(err)
    }
    const req = httpRequest(
      {
        host,
        port,
        path: '/' + search,
        headers: { range: `bytes=${start}-${end}`, 'x-peartube-probe': '1' }
      },
      (res) => {
        if (res.statusCode !== 206) {
          res.destroy()
          fail(new Error(`Stream read returned ${res.statusCode}`))
          return
        }
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.once('end', () => {
          clearTimeout(timer)
          resolve(b4a.concat(chunks))
        })
        res.once('error', fail)
        res.once('close', () => {
          if (!res.complete) fail(new Error('Stream closed early'))
        })
      }
    )
    req.once('error', fail)
    req.end()
  })
}

const DOWNLOAD_FORMATS = {
  mkv: { ext: '.mkv', mime: 'video/x-matroska' },
  webm: { ext: '.webm', mime: 'video/webm' },
  mp4: { ext: '.mp4', mime: 'video/mp4' },
  mov: { ext: '.mov', mime: 'video/quicktime' },
  avi: { ext: '.avi', mime: 'video/x-msvideo' },
  wav: { ext: '.wav', mime: 'audio/wav' },
  ogg: { ext: '.ogv', mime: 'video/ogg' },
  flac: { ext: '.flac', mime: 'audio/flac' },
  mp3: { ext: '.mp3', mime: 'audio/mpeg' },
  aac: { ext: '.aac', mime: 'audio/aac' },
  flv: { ext: '.flv', mime: 'video/x-flv' },
  wmv: { ext: '.wmv', mime: 'video/x-ms-wmv' },
  mpg: { ext: '.mpg', mime: 'video/mpeg' },
  ts: { ext: '.ts', mime: 'video/mp2t' },
  m2ts: { ext: '.m2ts', mime: 'video/mp2t' }
}
const sniffDownloadFormat = (head) =>
  DOWNLOAD_FORMATS[mediaFormat(head)] || { ext: '.mkv', mime: 'application/octet-stream' }

function contentDispositionFor(rawTitle, ext) {
  const base =
    String(rawTitle || 'video')
      .replace(/[/\\:*?"<>|\x00-\x1f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180) || 'video'
  const full = MEDIA_FILE.test(base) ? base : base + ext
  const ascii = full.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(full)}`
}

async function tryQuiet(fn, fallback, label) {
  try {
    return await fn()
  } catch (err) {
    logger.debug(`${label} skipped:`, err?.message || err)
    return fallback
  }
}

async function writableAccountKey(n, rawKey) {
  if (!n?.accountSyncStatus) return ''
  const key = String(rawKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(key)) return ''
  const st = await tryQuiet(() => n.accountSyncStatus(), null, 'account status')
  return st?.open && st?.writable && !st?.blindMirror ? key : ''
}

async function syncSourceAddToAccount(n, source) {
  if (!n?.accountPut || !source || source.primary) return
  const key = await writableAccountKey(n, source.key)
  if (!key) return
  await tryQuiet(
    () =>
      n.accountPut(`source:${key}`, {
        key,
        kind: String(source.kind || '').trim() || 'channel',
        alias: String(source.alias || '').trim(),
        addedAt: Date.now()
      }),
    null,
    'account source put'
  )
}

async function syncSourceRemoveFromAccount(n, keyRaw) {
  if (!n?.accountDelete) return
  const key = await writableAccountKey(n, keyRaw)
  if (!key) return
  await tryQuiet(() => n.accountDelete(`source:${key}`), null, 'account source delete')
}

export async function reconcileRelaySourcesWithAccount(
  node,
  { backfilledAccounts = null, onLocalChanged = null } = {}
) {
  if (!node?.accountSyncStatus || !node?.accountState || !node?.listSources) return false
  const st = await tryQuiet(() => node.accountSyncStatus(), null, 'reconcile status')
  if (!st?.open || st?.blindMirror) return false
  const acc = await tryQuiet(() => node.accountState(), null, 'reconcile state')
  if (!acc) return false

  const remoteByKey = new Map()
  for (const item of Array.isArray(acc.sources) ? acc.sources : []) {
    const key = String(item?.key || '')
      .trim()
      .toLowerCase()
    if (HEX64.test(key)) {
      remoteByKey.set(key, {
        kind: String(item?.kind || '').trim() || 'channel',
        alias: String(item?.alias || '').trim()
      })
    }
  }
  const tombstones = acc.tombstones && typeof acc.tombstones === 'object' ? acc.tombstones : {}

  let primaryKey = ''
  const localByKey = new Map()
  for (const src of node.listSources() || []) {
    const key = String(src?.key || '')
      .trim()
      .toLowerCase()
    if (src?.primary) primaryKey = key
    else if (HEX64.test(key)) localByKey.set(key, src)
  }

  let localChanged = false
  for (const [key, remote] of remoteByKey.entries()) {
    if (key === primaryKey) continue
    const existing = localByKey.get(key)
    if ((!existing || (remote.alias && existing.alias !== remote.alias)) && node.addSource) {
      const ok = await tryQuiet(
        async () => {
          await node.addSource({
            key,
            kind: remote.kind,
            ...(remote.alias ? { alias: remote.alias } : {})
          })
          return true
        },
        false,
        'reconcile addSource'
      )
      if (ok) localChanged = true
    }
  }

  for (const key of localByKey.keys()) {
    if (!remoteByKey.has(key) && Object.hasOwn(tombstones, `source:${key}`) && node.removeSource) {
      const res = await tryQuiet(() => node.removeSource(key), null, 'reconcile removeSource')
      if (res?.removed) localChanged = true
    }
  }

  if (st.writable && st.accountKey && node.accountPut) {
    if (!backfilledAccounts || !backfilledAccounts.has(st.accountKey)) {
      backfilledAccounts?.add(st.accountKey)
      const now = Date.now()
      for (const [key, src] of localByKey.entries()) {
        if (remoteByKey.has(key) || Object.hasOwn(tombstones, `source:${key}`)) continue
        await tryQuiet(
          () =>
            node.accountPut(`source:${key}`, {
              key,
              kind: String(src?.kind || '').trim() || 'channel',
              alias: String(src?.alias || '').trim(),
              addedAt: now
            }),
          null,
          'reconcile backfill'
        )
      }
    }
  }

  if (localChanged) await onLocalChanged?.(node.listSources())
  return localChanged
}

export function createApi(state) {
  const sse = new Set()
  const mediaInfos = new Map()
  const downloadFormats = new Map()
  const globalSearches = new Map()
  const blobHost = () => {
    const h = state.node?.blobServer?.host
    return !h || h === '0.0.0.0' || h === '::' ? '127.0.0.1' : h
  }
  const unstamped = ({ lookedUpAt: _lookedUpAt, ...e }) => e
  const withStream = (req, e) =>
    req.headers.host && state.node?.blobServer && e.streamUrl
      ? {
          ...e,
          streamUrl: `${reqProto(req)}://${req.headers.host}/v1/blob${new URL(e.streamUrl).search}`
        }
      : e
  const viaApi = (req, e) => withStream(req, unstamped(e))

  function reqOrigin(req) {
    if (!req.headers.host) return ''
    try {
      const u = new URL(`${reqProto(req)}://${req.headers.host}`)
      return !u.username && !u.password && u.pathname === '/' && !u.search && !u.hash
        ? `${u.protocol}//${u.host}`
        : ''
    } catch {
      return ''
    }
  }

  function mediaOf(streamUrl) {
    const port = state.node?.blobServer?.port
    if (!port) return Promise.resolve(null)
    const search = new URL(streamUrl).search
    const known = mediaInfos.get(search)
    if (known && (known.info || Date.now() - known.at < 600_000)) return known.promise
    const record = { at: Date.now(), info: undefined }
    record.promise = tryQuiet(
      () => mediaInfo((start, end) => readStream(blobHost(), port, search, start, end)),
      null,
      'media probe'
    ).then((info) => {
      record.info = info
      return info
    })
    if (mediaInfos.size >= 512) mediaInfos.delete(mediaInfos.keys().next().value)
    mediaInfos.set(search, record)
    return record.promise
  }

  async function isHeldOrOpen(n, entry, streamUrl) {
    if (mediaInfos.get(new URL(streamUrl).search)?.info) return true
    if (n.entryHealth(entry).open) return true
    return (await n.heldBytes(entry)) >= entry.size
  }

  async function canProbeEntry(n, entry) {
    if (!entry?.streamUrl || entry.locked) return false
    if (mediaInfos.get(new URL(entry.streamUrl).search)?.info) return true
    if (entry.local || (Number(entry.size) > 0 && Number(entry.cachedBytes) >= Number(entry.size)))
      return true
    if (typeof n?.findEntry !== 'function' || typeof n?.entryHealth !== 'function' || !entry.key)
      return false
    const raw = await tryQuiet(() => n.findEntry(entry.key), null, 'findEntry probe')
    return Boolean(raw?.blobs && raw.blob) && isHeldOrOpen(n, raw, entry.streamUrl)
  }

  async function resolutionOf(entry) {
    if (!(await canProbeEntry(state.node, entry))) return null
    const picture = (await mediaOf(entry.streamUrl))?.video.find((v) => v.width && v.height)
    return picture ? resolutionLabel(picture) : null
  }

  async function body(req, maxBytes = MAX_BODY) {
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > maxBytes) throw httpErr('Body too large', 413)
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try {
      return JSON.parse(b4a.toString(b4a.concat(chunks)))
    } catch {
      throw httpErr('Body must be JSON', 400)
    }
  }

  function requireNode(node) {
    if (!node) throw httpErr('Node still starting', 503)
    return node
  }

  const hasToken = (req) => safeEqual(req.headers.authorization, `Bearer ${state.apiToken}`)
  const isOwner = (req) =>
    sameOrigin(req) &&
    (state.apiToken
      ? hasToken(req)
      : PRIVATE_ADDR.test(remoteAddr(req)) && localHost(req.headers.host))

  function requireOwner(req) {
    if (state.apiToken) {
      if (!hasToken(req)) throw httpErr('Unauthorized', 401)
    } else if (!PRIVATE_ADDR.test(remoteAddr(req))) {
      throw httpErr('Set PEARTUBE_API_TOKEN to change this relay over the internet', 403)
    } else if (!localHost(req.headers.host)) {
      throw httpErr(
        'Open this relay by its IP address or .local name, or set PEARTUBE_API_TOKEN',
        403
      )
    }
    if (!sameOrigin(req)) throw httpErr('This relay can only be changed from its own page', 403)
  }

  const sendJson = (res, status, cors, obj) => {
    res.writeHead(status, { ...cors, 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }

  const sendNoStoreText = (req, res, contentType, text) => {
    const buf = Buffer.from(text, 'utf8')
    res.writeHead(200, {
      ...CORS,
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'content-length': String(buf.byteLength),
      'cache-control': 'no-store'
    })
    res.end(req.method === 'HEAD' ? undefined : buf)
  }

  async function serveOwnerThumb(req, res, loadThumb) {
    let thumb = null
    try {
      requireOwner(req)
      thumb = await loadThumb()
    } catch (err) {
      sendJson(res, err.status || 400, CORP, { error: err.message })
      return
    }
    res.writeHead(
      thumb ? 200 : 204,
      thumb
        ? {
            ...CORP,
            'content-type': thumb.type,
            'content-length': String(thumb.bytes.byteLength),
            'cache-control': 'private, max-age=86400'
          }
        : CORP
    )
    res.end(thumb ? thumb.bytes : undefined)
  }

  async function route(req, url) {
    const { node, acquirer } = state
    const path = url.pathname
    if (isWrite(req) || ownerPath(path)) requireOwner(req)
    const notifyUpdate = (res) => {
      srv.notify('update')
      return res
    }
    const notifyPair = (res) => {
      srv.notify('pair')
      srv.notify('update')
      return res
    }
    const identityAfter = async (n, res) => notifyUpdate({ ...res, ...(await n.identity()) })
    const settingsOpen =
      Boolean(state.apiToken) || (PRIVATE_ADDR.test(remoteAddr(req)) && localHost(req.headers.host))

    if (req.method === 'GET' && path === '/v1/status') {
      const st = node ? { ...node.status(), ...state.extraStatus?.() } : state.fallbackStatus
      return { ...st, tokenRequired: Boolean(state.apiToken), settingsOpen }
    }
    if (req.method === 'GET' && path === '/v1/diagnostics') return diagnosticsReport(state)
    if (state.settings && (path === '/v1/settings' || path === '/v1/restart')) {
      if (req.method === 'GET' && path === '/v1/settings') return state.settings.view()
      if (req.method === 'PUT' && path === '/v1/settings') {
        const { changed } = state.settings.update(await body(req))
        let warning
        if (changed.length) {
          try {
            await state.applySettings?.(changed)
          } catch (err) {
            warning = err.message
          }
        }
        return { changed, ...state.settings.view(), ...(warning ? { warning } : {}) }
      }
      if (req.method === 'POST' && path === '/v1/restart' && state.restart) {
        await state.restart()
        return state.settings.view()
      }
    }
    if (path === '/v1/identity' || path.startsWith('/v1/identity/')) {
      const n = requireNode(node)
      if (req.method === 'GET' && path === '/v1/identity') return n.identity()
      if (req.method === 'POST' && path === '/v1/identity/generate-phrase')
        return n.generateRecoveryPhrase((await body(req)).wordCount ?? 12)
      if (req.method === 'POST' && path === '/v1/identity/ensure-vault')
        return notifyUpdate(n.ensureVault())
      if (req.method === 'POST' && path === '/v1/identity/writers') {
        const { writer, role = 'writer', alias = '' } = await body(req)
        return identityAfter(n, await n.grantWriter(writer, { role, alias }))
      }
      const writerPath = path.match(/^\/v1\/identity\/writers\/([0-9a-f]{64})$/i)
      if (writerPath && req.method === 'DELETE') {
        return identityAfter(
          n,
          await n.revokeWriter(writerPath[1], {
            purgeEntries: url.searchParams.get('purge') === '1'
          })
        )
      }
      if (writerPath && (req.method === 'PATCH' || req.method === 'PUT')) {
        const { name = '', alias = '' } = await body(req)
        return identityAfter(n, await n.renameWriter(writerPath[1], name || alias))
      }
      if (req.method === 'POST' && path === '/v1/identity/epoch')
        return identityAfter(n, await n.rotateEpoch())
      if (req.method === 'POST' && path === '/v1/identity/recover') {
        const { masterSeed = '', mnemonic = '', alias = '' } = await body(req)
        if (state.recoverMnemonic) return state.recoverMnemonic(masterSeed || mnemonic, alias)
        const res = masterSeed
          ? await n.claimWithSeed(masterSeed, { alias })
          : await n.claimWithMnemonic(mnemonic, { alias })
        return identityAfter(n, res)
      }
    }
    if (path === '/v1/vault' || path.startsWith('/v1/vault/')) {
      const n = requireNode(node)
      if (req.method === 'GET' && path === '/v1/vault/status') return n.vaultStatus()
      if (req.method === 'POST' && path === '/v1/vault/passkey/challenge') {
        return {
          challengeHex: b4a.toString(randomBytes(32), 'hex'),
          saltHex: b4a.toString(randomBytes(32), 'hex')
        }
      }
      if (req.method === 'POST' && path === '/v1/vault/setup')
        return notifyUpdate(n.setupVault(await body(req)))
      if (req.method === 'POST' && path === '/v1/vault/unlock')
        return notifyUpdate(n.unlockVault(await body(req)))
      if (req.method === 'POST' && path === '/v1/vault/lock') return notifyUpdate(n.lockVault())
      if (req.method === 'POST' && path === '/v1/vault/slots')
        return notifyUpdate({ slot: n.addVaultSlot(await body(req)), vault: n.vaultStatus() })
      const slotDel = path.match(/^\/v1\/vault\/slots\/([^/]+)$/)
      if (slotDel && req.method === 'DELETE') {
        const res = n.removeVaultSlot(decodeURIComponent(slotDel[1]), {
          force: url.searchParams.get('force') === '1'
        })
        return notifyUpdate({ ...res, vault: n.vaultStatus() })
      }
    }
    if (path === '/v1/account' || path.startsWith('/v1/account/')) {
      const n = requireNode(node)
      if (req.method === 'GET' && path === '/v1/account/status') return n.accountSyncStatus()
      if (req.method === 'GET' && path === '/v1/account/state') return n.accountState()
      if (req.method === 'PUT' && path === '/v1/account/item') {
        const { key, value } = await body(req)
        return notifyUpdate(await n.accountPut(key, value))
      }
      if (req.method === 'DELETE' && path === '/v1/account/item') {
        const key = url.searchParams.get('key') || (await body(req)).key
        return notifyUpdate(await n.accountDelete(key))
      }
    }
    if (path === '/v1/pair' || path.startsWith('/v1/pair/')) {
      const n = requireNode(node)
      const withQr = (st) => {
        const target = st?.qrPayload || st?.uri
        return st?.active && target ? { ...st, qrSvg: qrSvg(target) } : st
      }
      if (req.method === 'GET' && path === '/v1/pair/status') return withQr(n.pairStatus())
      if (req.method === 'POST' && path === '/v1/pair/start')
        return notifyPair(withQr(n.pairStart(await body(req))))
      if (req.method === 'POST' && path === '/v1/pair/cancel')
        return notifyPair(n.pairCancel((await body(req)).reason ?? 'cancelled'))
      if (req.method === 'POST' && path === '/v1/pair/accept')
        return notifyPair(await n.pairAccept(await body(req)))
      if (req.method === 'POST' && path === '/v1/pair/approve') {
        const res = await n.pairApprove((await body(req)).requestId ?? '')
        return notifyPair({ ...res, pair: n.pairStatus() })
      }
      if (req.method === 'POST' && path === '/v1/pair/deny') {
        const { requestId = '', reason = 'denied' } = await body(req)
        return notifyPair({ ...n.pairDeny(requestId, reason), pair: withQr(n.pairStatus()) })
      }
      if (req.method === 'POST' && path === '/v1/pair/join') {
        const payload = await body(req)
        const res = await n.pairJoin({ ...payload, applyNow: !state.recoverMnemonic })
        const pairSecret = res.masterSeed || res.mnemonic
        if (state.recoverMnemonic && pairSecret)
          await state.recoverMnemonic(pairSecret, payload.deviceName || 'Relay')
        return notifyUpdate({
          paired: true,
          sasCode: res.sasCode,
          channelKey: res.channelKey,
          accountKey: res.accountKey,
          inviterName: res.inviterName,
          reopenNeeded: res.reopenNeeded
        })
      }
    }
    if (path.startsWith('/v1/discover')) {
      if (!state.discover) throw httpErr('Discover unavailable on this peer', 404)
      const discoverCtx = {
        meta: state.node?.meta || null,
        clearnetBlocked: isClearnetMetaBlocked(state)
      }
      if (req.method === 'GET' && path === '/v1/discover/creators')
        return state.discover.listCreators()
      if (req.method === 'GET' && path === '/v1/discover/creators/search') {
        return state.discover.searchCreatorsTypeahead(
          { q: url.searchParams.get('q') || '', limit: Number(url.searchParams.get('limit')) || 8 },
          discoverCtx
        )
      }
      if (req.method === 'POST' && path === '/v1/discover/creators')
        return notifyUpdate(await state.discover.followCreator(await body(req)))
      const delCreator = path.match(/^\/v1\/discover\/creators\/(.+)$/)
      if (delCreator && req.method === 'DELETE')
        return notifyUpdate(state.discover.unfollowCreator(delCreator[1]))
      if (req.method === 'GET' && path === '/v1/discover/feed') {
        return state.discover.feed({
          source: url.searchParams.get('source') || '',
          creator: url.searchParams.get('creator') || '',
          refresh: url.searchParams.get('refresh') === '1',
          limit: url.searchParams.get('limit') || 40
        })
      }
      if (req.method === 'POST' && path === '/v1/discover/browse')
        return state.discover.browse(await body(req))
      if (req.method === 'POST' && path === '/v1/discover/watch') {
        const payload = await body(req)
        if (payload?.storyboardOnly && discoverCtx.clearnetBlocked) return { storyboard: null }
        const reply = await state.discover.watch(payload)
        return discoverCtx.clearnetBlocked ? withoutSubtitles(reply) : reply
      }
      if (req.method === 'POST' && path === '/v1/discover/channel')
        return state.discover.channel(await body(req))
      if ((req.method === 'GET' || req.method === 'POST') && path === '/v1/discover/album-art') {
        const params =
          req.method === 'POST'
            ? await body(req)
            : {
                artist: url.searchParams.get('artist') || '',
                album: url.searchParams.get('album') || '',
                year: url.searchParams.get('year') || '',
                mbid: url.searchParams.get('mbid') || '',
                dzAlbum: url.searchParams.get('dzAlbum') || '',
                releaseKeys: (url.searchParams.get('releaseKeys') || '').split(',').filter(Boolean)
              }
        return state.discover.resolveAlbumArt(params, discoverCtx)
      }
      if ((req.method === 'GET' || req.method === 'POST') && path === '/v1/discover/music') {
        const params =
          req.method === 'POST'
            ? await body(req)
            : {
                mood: url.searchParams.get('mood') || 'featured',
                query: url.searchParams.get('q') || url.searchParams.get('query') || '',
                seedArtists: (url.searchParams.get('seedArtists') || '').split(',').filter(Boolean),
                skipLocalMeta: url.searchParams.get('skipLocalMeta') === '1'
              }
        return state.discover.discoverMusic(params, discoverCtx)
      }
      if (req.method === 'GET' && path === '/v1/discover/music/artist') {
        return state.discover.musicArtist(
          {
            browseId: url.searchParams.get('browseId') || '',
            name: url.searchParams.get('name') || '',
            section: url.searchParams.get('section') || 'page',
            params: url.searchParams.get('params') || ''
          },
          discoverCtx
        )
      }
      if (req.method === 'GET' && path === '/v1/discover/music/album') {
        return state.discover.musicAlbum(
          {
            browseId: url.searchParams.get('browseId') || '',
            artist: url.searchParams.get('artist') || '',
            title: url.searchParams.get('title') || ''
          },
          discoverCtx
        )
      }
      if (req.method === 'POST' && path === '/v1/discover/music/radio')
        return state.discover.musicRadio(await body(req), discoverCtx)
      if (req.method === 'GET' && path === '/v1/discover/music/track-meta') {
        return state.discover.resolveTrackAlbumMeta(
          {
            videoId: url.searchParams.get('videoId') || '',
            artist: url.searchParams.get('artist') || '',
            title: url.searchParams.get('title') || '',
            albumBrowseId: url.searchParams.get('albumBrowseId') || ''
          },
          discoverCtx
        )
      }
      if (req.method === 'GET' && path === '/v1/discover/spelling')
        return state.discover.fetchSpellingCorrection(url.searchParams.get('q') || '', discoverCtx)
      if (req.method === 'GET' && path === '/v1/discover/actor-headshot')
        return state.discover.fetchActorHeadshot(url.searchParams.get('name') || '', discoverCtx)
      if (req.method === 'POST' && path === '/v1/discover/audio')
        return state.discover.resolveAudio(await body(req), discoverCtx)
    }
    if (path.startsWith('/v1/external/') && !path.startsWith('/v1/external/stream/')) {
      if (!state.external) throw httpErr('External streaming unavailable on this peer', 404)
      if (req.method === 'GET' && path === '/v1/external/config') return state.external.getConfig()
      if (req.method === 'PUT' && path === '/v1/external/config')
        return notifyUpdate(await state.external.updateConfig(await body(req)))
      if (req.method === 'POST' && path === '/v1/external/test')
        return state.external.testTarget(await body(req))
      if (req.method === 'POST' && path === '/v1/external/search') {
        const res = await state.external.searchStreams(await body(req))
        if (res?.peartube?.library?.length) {
          const library = res.peartube.library.map((e) => viaApi(req, e))
          const libByKey = new Map(library.map((e) => [e.key || e.id, e]))
          const peartubeHits = (res.peartubeHits || []).map((h) => {
            if (h.sourceKind !== 'peartube-library') return h
            const mapped = libByKey.get(h.key || h.id)
            return mapped ? { ...mapped, sourceKind: 'peartube-library' } : viaApi(req, h)
          })
          return { ...res, peartube: { ...res.peartube, library }, peartubeHits }
        }
        return res
      }
      if (req.method === 'POST' && path === '/v1/external/resolve') {
        const b = await body(req)
        return state.external.resolveCandidate(b.candidateId, { avoidProvider: b.avoidProvider })
      }
      if (req.method === 'POST' && path === '/v1/external/refresh')
        return state.external.refreshStream((await body(req)).token)
      if (req.method === 'POST' && path === '/v1/external/play') {
        const res = await state.external.resolvePlay(await body(req), {
          cancelled: () => req.socket?.destroyed === true
        })
        if ((res?.mode === 'peartube' || res?.kind === 'peartube') && res.entry) {
          const entry = viaApi(req, res.entry)
          return { ...res, entry, streamUrl: entry.streamUrl }
        }
        return res
      }
      if (req.method === 'POST' && path === '/v1/external/prewarm')
        return state.external.prewarmPlay(await body(req))
      if (req.method === 'POST' && path === '/v1/external/save') {
        return notifyUpdate(
          await state.external.saveToPearTube(await body(req), { requestOrigin: reqOrigin(req) })
        )
      }
    }
    if (path.startsWith('/v1/catalog/')) {
      if (!state.external) throw httpErr('Catalog unavailable on this peer', 404)
      if (req.method === 'GET' && path === '/v1/catalog/browse') {
        return state.external.browseCatalog({
          type: url.searchParams.get('type') || 'movie',
          list: url.searchParams.get('list') || 'top',
          genre: url.searchParams.get('genre') || '',
          query: url.searchParams.get('q') || '',
          skip: Number(url.searchParams.get('skip')) || 0,
          seed: url.searchParams.get('seed') || '',
          scope: url.searchParams.get('scope') || ''
        })
      }
      if ((req.method === 'GET' || req.method === 'POST') && path === '/v1/catalog/shelves') {
        if (req.method === 'POST') {
          return state.external.shelvesCatalog(await body(req))
        }
        const excludeParam = url.searchParams.get('exclude') || ''
        return state.external.shelvesCatalog({
          surface: url.searchParams.get('surface') || 'home',
          seed: url.searchParams.get('seed') || '',
          offset: Number(url.searchParams.get('offset')) || 0,
          limit: Number(url.searchParams.get('limit')) || 5,
          shelfId: url.searchParams.get('shelfId') || '',
          skip: Number(url.searchParams.get('skip')) || 0,
          itemLimit: Number(url.searchParams.get('itemLimit')) || 60,
          type: url.searchParams.get('type') || '',
          list: url.searchParams.get('list') || 'top',
          genre: url.searchParams.get('genre') || '',
          title: url.searchParams.get('title') || '',
          seedImdb: url.searchParams.get('seedImdb') || '',
          exclude: excludeParam ? excludeParam.split(',').filter(Boolean) : [],
          specsOnly: url.searchParams.get('specsOnly') === '1'
        })
      }
      const titleMatch = path.match(/^\/v1\/catalog\/title\/([^/]+)$/)
      if (titleMatch && req.method === 'GET') {
        const detail = state.external.titleDetail(decodeURIComponent(titleMatch[1]), {
          type: url.searchParams.get('type') || ''
        })
        if (url.searchParams.get('optional') !== '1') return detail
        return detail.catch((err) => {
          if (err.status === 404) return NO_CONTENT
          throw err
        })
      }
      const similarMatch = path.match(/^\/v1\/catalog\/similar\/([^/]+)$/)
      if (similarMatch && req.method === 'GET') {
        const genresParam = url.searchParams.get('genres') || ''
        return state.external.similarCatalog(decodeURIComponent(similarMatch[1]), {
          type: url.searchParams.get('type') || '',
          skip: Number(url.searchParams.get('skip')) || 0,
          limit: Number(url.searchParams.get('limit')) || 24,
          genres: genresParam ? genresParam.split(',').filter(Boolean) : [],
          title: url.searchParams.get('title') || '',
          year: url.searchParams.get('year') ? Number(url.searchParams.get('year')) : null,
          seed: url.searchParams.get('seed') || ''
        })
      }
    }
    if (req.method === 'POST' && path === '/v1/identify' && state.identify) {
      const { url: link } = await body(req)
      if (typeof link !== 'string' || !/^https?:\/\//i.test(link.trim()))
        throw httpErr('Paste an http(s) link', 400)
      return state.identify(link.trim())
    }
    if (req.method === 'POST' && path === '/v1/search/global') {
      const n = requireNode(node)
      const { query = '', id = null, limit = 0 } = await body(req)
      const addr = remoteAddr(req)
      const key = `${query}\n${id || ''}`
      const last = globalSearches.get(addr)
      if (last && last.key !== key && Date.now() - last.at < 3000)
        throw httpErr('Wait a moment before the next search', 429)
      if (globalSearches.size >= 256) globalSearches.clear()
      globalSearches.set(addr, { key, at: last?.key === key ? last.at : Date.now() })
      try {
        return { results: await n.searchGlobal({ query, id, limit }) }
      } catch (err) {
        throw Object.assign(err, { status: err.status || 400 })
      }
    }
    if (req.method === 'GET' && (path === '/v1/search' || path === '/v1/entries')) {
      const isSearch = path === '/v1/search'
      const id = isSearch ? url.searchParams.get('id') : null
      if (isSearch && !id) throw httpErr('id is required', 400)
      const opts = {
        source: url.searchParams.get('source') || null,
        ...(isSearch ? {} : { query: url.searchParams.get('q') || null }),
        limit: Number(url.searchParams.get('limit')) || 0,
        offset: Number(url.searchParams.get('offset')) || 0
      }
      return { results: node ? (await node.search(id, opts)).map((e) => viaApi(req, e)) : [] }
    }
    if (req.method === 'GET' && path === '/v1/entries/info') {
      const n = requireNode(node)
      const key = url.searchParams.get('key') || ''
      const entry = key ? await n.findEntry(key) : null
      if (!entry?.blobs || !entry.blob) throw httpErr('No such entry', 404)
      const trusted = isOwner(req)
      const streamUrl = n.streamUrl(entry)
      const readable =
        (await isHeldOrOpen(n, entry, streamUrl)) ||
        (trusted && url.searchParams.get('read') === '1')
      let media
      if (readable) {
        let timer
        media = await Promise.race([
          mediaOf(streamUrl),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 3000)
          })
        ])
        clearTimeout(timer)
      }
      return {
        media,
        mediaDeferred: !readable,
        ...(trusted ? { health: { ...n.entryHealth(entry), lookupStartedAt: undefined } } : {})
      }
    }
    if (req.method === 'POST' && path === '/v1/entries/remove')
      return removeEntries(requireNode(node), state, srv, await body(req))
    if (path.startsWith('/v1/meta/'))
      return handleMetaApiRoute(req, url, state, { body, requireNode, srv })
    if (req.method === 'GET' && path === '/v1/sources') {
      if (!node) {
        return {
          tracker: state.fallbackStatus?.tracker || '',
          channel: '',
          sources: [],
          discovered: [],
          published: []
        }
      }
      const st = node.status()
      return {
        tracker: st.tracker,
        channel: st.channel,
        sources: node.listSources(),
        discovered: await node.discoveredSources(),
        published: await node.publishedSources()
      }
    }
    if (req.method === 'POST' && path === '/v1/sources') {
      const n = requireNode(node)
      const source = await n.addSource(await body(req))
      await syncSourceAddToAccount(n, source)
      await state.onSourcesChanged?.(n.listSources())
      return { source, sources: n.listSources() }
    }
    const srcMatch = path.match(/^\/v1\/sources\/([0-9a-f]{64})$/i)
    if (srcMatch && req.method === 'DELETE') {
      const n = requireNode(node)
      const res = await n.removeSource(srcMatch[1])
      if (res?.removed) await syncSourceRemoveFromAccount(n, srcMatch[1])
      await state.onSourcesChanged?.(n.listSources())
      return { ...res, sources: n.listSources() }
    }
    if (req.method === 'POST' && path === '/v1/channel/publish') {
      const n = requireNode(node)
      const payload = await body(req)
      return payload.type === 'source' || payload.sourceKey
        ? n.publishSource(payload)
        : n.publishChannel(payload)
    }
    const unpubMatch = path.match(/^\/v1\/channel\/sources\/([0-9a-f]{64})$/i)
    if (unpubMatch && req.method === 'DELETE')
      return requireNode(node).unpublishSource(unpubMatch[1])
    if (req.method === 'GET' && path === '/v1/resolve') return parseUri(url.searchParams.get('uri'))
    if (req.method === 'POST' && path === '/v1/open') {
      const { uri } = await body(req)
      if (state.cast && parseUri(uri).action === 'receiver')
        return { action: 'receiver', receiver: await state.cast.pairReceiver({ uri }) }
      const n = requireNode(node)
      const res = await n.openUri(uri)
      if (res.action === 'source' || res.action === 'access') {
        await syncSourceAddToAccount(n, res.source)
        await state.onSourcesChanged?.(n.listSources())
      } else if (res.action === 'meta') {
        await state.onMetaSourcesChanged?.(n.meta?.listSources?.() || [])
        srv.notify('update')
      }
      return res.entry ? { ...res, entry: unstamped(res.entry) } : res
    }
    if (req.method === 'POST' && path === '/v1/cache/clear') {
      const n = requireNode(node)
      const payload = await body(req)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        throw httpErr('Body must be a JSON object', 400)
      if (Object.hasOwn(payload, 'key') && payload.key !== null) {
        if (typeof payload.key !== 'string' || !payload.key.trim())
          throw httpErr('key must be a non-empty string', 400)
        return n.clearCache(payload.key)
      }
      if (payload.all === true) {
        const res = await n.clearCache(null)
        const ext = await state.external?.clearCache?.().catch((err) => {
          console.error('external cache clear failed:', err?.message || err)
          return { reclaimedBytes: 0 }
        })
        const extra = Number(ext?.reclaimedBytes) || 0
        if (extra > 0) {
          return {
            clearedBytes: Number(res?.clearedBytes) || 0,
            reclaimedBytes: (Number(res?.reclaimedBytes) || 0) + extra
          }
        }
        return res
      }
      throw httpErr('Provide "key" or { "all": true } to clear cache', 400)
    }
    if (req.method === 'POST' && path === '/v1/acquire') {
      if (!acquirer) throw httpErr('Acquire unavailable on read-only peer', 404)
      const {
        id,
        title,
        source,
        channel,
        private: isPrivate = false,
        music = null
      } = await body(req)
      return acquirer.add({ id, title, source, channel, private: isPrivate, music })
    }
    if (req.method === 'GET' && path === '/v1/jobs') {
      const base = acquirer ? acquirer.list() : state.fallbackJobs?.() || []
      const extra = state.mirror?.listProviderJobs?.() || []
      return { jobs: extra.length ? [...base, ...extra] : base }
    }
    const jobMatch = path.match(/^\/v1\/jobs\/([0-9a-f-]{36})$/)
    if (jobMatch && req.method === 'GET') {
      return (
        (acquirer
          ? acquirer.get(jobMatch[1])
          : state.fallbackJobs?.().find((j) => j.jobId === jobMatch[1]) || null) ||
        state.mirror?.getProviderJob?.(jobMatch[1]) ||
        null
      )
    }
    if (jobMatch && req.method === 'DELETE') {
      return (
        (acquirer ? acquirer.cancel(jobMatch[1]) : null) ||
        state.mirror?.cancelProviderJob?.(jobMatch[1]) ||
        null
      )
    }
    if (req.method === 'POST' && path === '/v1/jobs/resume') {
      acquirer?.kick?.()
      return { resumed: state.mirror?.wakeProviderJobs?.() || 0 }
    }
    const retryMatch = path.match(/^\/v1\/jobs\/([0-9a-f-]{36})\/retry$/)
    if (retryMatch && req.method === 'POST')
      return state.mirror?.retryProviderJob?.(retryMatch[1]) || null
    if (req.method === 'GET' && path === '/v1/plugins')
      return { plugins: state.mirror ? state.mirror.list() : [] }
    const plugMatch = req.method === 'POST' && path.match(/^\/v1\/plugins\/([^/]+)\/run$/)
    if (plugMatch) {
      if (!state.mirror) throw httpErr('Mirror host unavailable on read-only peer', 404)
      return state.mirror.run(decodeURIComponent(plugMatch[1]), await body(req))
    }
    if (req.method === 'POST' && path === '/v1/mirror') {
      if (!state.mirror) throw httpErr('Mirror host unavailable on read-only peer', 404)
      const { plugin = 'http-acquire', ...payload } = await body(req)
      return state.mirror.run(plugin, payload)
    }
    const provMatch =
      req.method === 'POST' && path.match(/^\/v1\/providers\/([^/]+)\/(search|browse|mirror)$/)
    if (provMatch) {
      if (!state.mirror) throw httpErr('Mirror host unavailable on read-only peer', 404)
      const name = decodeURIComponent(provMatch[1])
      const payload = await body(req)
      if (provMatch[2] === 'search') return state.mirror.searchProvider(name, payload)
      if (provMatch[2] === 'browse') return state.mirror.browseProvider(name, payload)
      return state.mirror.mirrorProvider(name, payload)
    }
    if (state.cast && path.startsWith('/v1/cast/')) {
      if (req.method === 'GET' && path === '/v1/cast/status') return state.cast.status()
      if (req.method === 'POST' && path === '/v1/cast/pair')
        return state.cast.pairReceiver(await body(req))
      const recDel = req.method === 'DELETE' && path.match(/^\/v1\/cast\/receivers\/([^/]+)$/)
      if (recDel) return state.cast.removeReceiver(decodeURIComponent(recDel[1]))
      if (req.method === 'POST' && path === '/v1/cast/play')
        return state.cast.castPlay(await body(req))
      if (req.method === 'POST' && path === '/v1/cast/control')
        return state.cast.castControl(await body(req))
      if (req.method === 'POST' && path === '/v1/cast/stop')
        return state.cast.castStop(await body(req))
    }
    if (state.chromecast && path.startsWith('/v1/chromecast/')) {
      if (req.method === 'GET' && path === '/v1/chromecast/devices')
        return { devices: state.chromecast.devices() }
      if (req.method === 'POST' && path === '/v1/chromecast/discover')
        return { devices: await state.chromecast.discover(await body(req)) }
      if (req.method === 'GET' && path === '/v1/chromecast/status') return state.chromecast.status()
      if (req.method === 'POST' && path === '/v1/chromecast/play')
        return state.chromecast.play(await body(req))
      if (req.method === 'POST' && path === '/v1/chromecast/control')
        return state.chromecast.control(await body(req))
      if (req.method === 'POST' && path === '/v1/chromecast/stop') return state.chromecast.stop()
    }
    if (req.method === 'GET' && path === '/manifest.json') {
      return {
        id: 'org.peartube.p2p',
        version: '1.0.0',
        name: 'PearTube P2P',
        description: 'Decentralized Holepunch P2P channels & trackers',
        resources: ['catalog', 'stream'],
        types: ['movie', 'series'],
        idPrefixes: ['tt', 'imdb:', 'clip:'],
        catalogs: [
          { type: 'movie', id: 'peartube-movies', name: 'PearTube Movies' },
          { type: 'series', id: 'peartube-series', name: 'PearTube Series' }
        ]
      }
    }
    const catMatch = req.method === 'GET' && path.match(/^\/catalog\/(movie|series)\/[^/]+\.json$/)
    if (catMatch) {
      const entries = node ? await node.search() : []
      const seen = new Map()
      for (const e of entries) {
        const meta = pearToStremioMeta(e)
        if (meta?.type === catMatch[1] && !seen.has(meta.id)) seen.set(meta.id, meta)
      }
      const host = req.headers.host
      if ((state.posterUrl || state.node?.meta) && host)
        for (const meta of seen.values())
          meta.poster = `${reqProto(req)}://${host}/v1/poster/${meta.id}`
      return { metas: [...seen.values()] }
    }
    const streamMatch = req.method === 'GET' && path.match(/^\/stream\/[^/]+\/(.+)\.json$/)
    if (streamMatch) {
      const entries = (node ? await node.search(stremioToPearId(streamMatch[1])) : []).map((e) =>
        viaApi(req, e)
      )
      const resolutions = await Promise.all(entries.map(resolutionOf))
      return {
        streams: entries.map((e, i) => {
          const ep = e.id.match(/:(s\d{2}e\d{2,3})$/)
          const label =
            ep && !/\bS\d{2}E\d{2,3}\b/i.test(e.title)
              ? `${e.title} ${ep[1].toUpperCase()}`
              : e.title
          const name = e.local ? 'PearTube (Local)' : `PearTube (${e.sourceKind})`
          return {
            name: resolutions[i] ? `${name}\n${resolutions[i]}` : name,
            title: `${label}\n${(e.size / 1048576).toFixed(1)} MB · ${e.source.slice(0, 8)}…`,
            url: e.streamUrl,
            behaviorHints: {
              bingeGroup: `peartube-${e.source.slice(0, 12)}`,
              notWebReady: true,
              videoSize: e.size
            }
          }
        })
      }
    }
    return undefined
  }

  async function handle(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (isGetOrHead(req) && url.pathname === '/') {
      const { buf, etag } = readPage()
      const headers = { ...CORS, ...ISOLATION, 'cache-control': 'no-cache', etag }
      if (notModified(req, etag)) {
        res.writeHead(304, headers)
        res.end()
        return
      }
      res.writeHead(200, {
        ...headers,
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(buf.byteLength)
      })
      res.end(req.method === 'HEAD' ? undefined : buf)
      return
    }
    if (isGetOrHead(req) && url.pathname === '/v1/chromecast/receiver') {
      sendNoStoreText(req, res, 'text/html; charset=utf-8', RECEIVER_HTML)
      return
    }
    if (isGetOrHead(req) && url.pathname === '/v1/chromecast/receiver.js') {
      sendNoStoreText(req, res, 'text/javascript; charset=utf-8', RECEIVER_JS)
      return
    }
    if (isGetOrHead(req) && url.pathname === '/ca.crt' && state.tls?.ca) {
      res.writeHead(200, {
        ...CORS,
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="peartube-ca.crt"',
        'content-length': String(state.tls.ca.byteLength)
      })
      res.end(req.method === 'HEAD' ? undefined : state.tls.ca)
      return
    }
    if (isGetOrHead(req) && WEB_ASSET_PATHS.has(url.pathname)) {
      const name = url.pathname.slice(5)
      const encHeader = String(req.headers['accept-encoding'] || '')
      const isWasm = name.endsWith('.wasm')
      const isGzAsset = name.endsWith('.gz')
      const brAsset = isWasm && encHeader.includes('br') ? readWebAsset(name + '.br') : null
      const gzAsset =
        !brAsset && isWasm && encHeader.includes('gzip') ? readWebAsset(name + '.gz') : null
      const asset = brAsset || gzAsset || readWebAsset(name)
      if (!asset) {
        res.writeHead(404, CORS)
        res.end('not found')
        return
      }
      const { buf, etag } = asset
      const cacheControl = url.searchParams.get('v')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
      const baseHeaders = {
        ...CORS,
        ...ISOLATION,
        etag,
        'cache-control': cacheControl,
        vary: 'accept-encoding'
      }
      if (notModified(req, etag)) {
        res.writeHead(304, baseHeaders)
        res.end()
        return
      }
      let mime = 'text/javascript; charset=utf-8'
      if (isGzAsset) mime = 'application/gzip'
      else if (isWasm) mime = 'application/wasm'
      const headers = {
        ...baseHeaders,
        'content-type': mime,
        'content-length': String(buf.byteLength)
      }
      if (brAsset) headers['content-encoding'] = 'br'
      else if (gzAsset) headers['content-encoding'] = 'gzip'
      res.writeHead(200, headers)
      res.end(req.method === 'HEAD' ? undefined : buf)
      return
    }
    if (isGetOrHead(req) && url.pathname === '/v1/blob' && state.node?.blobServer) {
      const dlTitle = url.searchParams.get('download')
      const upUrl = new URL(url.href)
      upUrl.searchParams.delete('download')
      let dlMeta = null
      if (dlTitle !== null) {
        let fmt = downloadFormats.get(upUrl.search)
        if (!fmt) {
          const head = await tryQuiet(
            () => readStream(blobHost(), state.node.blobServer.port, upUrl.search, 0, 255),
            null,
            'blob format sniff'
          )
          fmt = sniffDownloadFormat(head)
          if (head && head.length >= 4) {
            if (downloadFormats.size >= 512) downloadFormats.clear()
            downloadFormats.set(upUrl.search, fmt)
          }
        }
        dlMeta = { mime: fmt.mime, disposition: contentDispositionFor(dlTitle, fmt.ext) }
      }
      if (res.destroyed) return
      const up = httpRequest(
        {
          host: blobHost(),
          port: state.node.blobServer.port,
          path: '/' + upUrl.search,
          method: req.method,
          headers: req.headers.range ? { range: req.headers.range } : {}
        },
        (upRes) => {
          const out = { ...CORS }
          for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            if (upRes.headers[h] !== undefined) out[h] = upRes.headers[h]
          }
          if (dlMeta) {
            out['content-type'] = dlMeta.mime
            out['content-disposition'] = dlMeta.disposition
          }
          res.writeHead(upRes.statusCode || 502, out)
          upRes.once('error', () => res.destroy())
          upRes.once('close', () => {
            if (!upRes.complete && !res.writableEnded && !res.destroyed) res.destroy()
          })
          upRes.pipe(res)
        }
      )
      up.once('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, CORS)
          res.end()
        } else if (!res.destroyed) res.destroy()
      })
      res.once('close', () => up.destroy())
      up.end()
      return
    }
    const extStreamMatch =
      isGetOrHead(req) && url.pathname.match(/^\/v1\/external\/stream\/([0-9a-f]{48})$/)
    if (extStreamMatch && state.external) {
      await state.external.proxyStream(extStreamMatch[1], req, res, CORS)
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/events') {
      res.writeHead(200, {
        ...CORS,
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive'
      })
      res.write(': connected\n\n')
      sse.add(res)
      req.once('close', () => sse.delete(res))
      return
    }
    if (await handleArtRequest(req, res, url, state, CORS)) return
    if (await handleLegacyArtRequest(req, res, url, state, CORS)) return
    if (req.method === 'GET' && url.pathname === '/v1/playlist.m3u') {
      const entries = state.node ? (await state.node.search()).map((e) => viaApi(req, e)) : []
      const lines = ['#EXTM3U']
      for (const e of entries) {
        const safeTitle = e.title.replace(/[\r\n,]/g, ' ')
        lines.push(
          `#EXTINF:-1 tvg-id="${e.id}" group-title="${e.sourceKind}:${e.source.slice(0, 8)}",${safeTitle} (${e.id})`,
          e.streamUrl
        )
      }
      res.writeHead(200, { ...CORS, 'content-type': 'audio/x-mpegurl; charset=utf-8' })
      res.end(lines.join('\n') + '\n')
      return
    }
    const discoverStreamMatch =
      isGetOrHead(req) && url.pathname.match(/^\/v1\/discover\/stream\/([0-9a-f]{48})$/)
    if (discoverStreamMatch) {
      if (!state.discover?.serveStream) {
        sendJson(res, 404, CORS, { error: 'Discover streaming unavailable' })
        return
      }
      await state.discover.serveStream(discoverStreamMatch[1], req, res, CORS)
      return
    }
    const discoverSubMatch =
      isGetOrHead(req) && url.pathname.match(/^\/v1\/discover\/sub\/([0-9a-f]{48})$/)
    if (discoverSubMatch) {
      if (!state.discover?.serveSubtitle) {
        res.writeHead(404, CORS)
        res.end()
        return
      }
      if (isClearnetMetaBlocked(state)) {
        res.writeHead(204, CORS)
        res.end()
        return
      }
      await state.discover.serveSubtitle(discoverSubMatch[1], req, res, CORS)
      return
    }
    const discoverThumbMatch =
      req.method === 'GET' && url.pathname.match(/^\/v1\/discover\/thumb\/([0-9a-f]{20})$/)
    if (discoverThumbMatch) {
      const token = discoverThumbMatch[1]
      await serveOwnerThumb(req, res, () =>
        isStoryboardSheetToken(token) && isClearnetMetaBlocked(state)
          ? null
          : state.discover?.thumb(token)
      )
      return
    }
    const thumbMatch =
      req.method === 'GET' &&
      url.pathname.match(/^\/v1\/providers\/([a-z0-9-]+)\/thumb\/([\w-]{1,64})$/)
    if (thumbMatch) {
      await serveOwnerThumb(req, res, () =>
        state.mirror?.providerThumb(thumbMatch[1], thumbMatch[2])
      )
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/search/sources') {
      let streaming = false
      const frame = (event, data) => {
        if (res.destroyed || res.writableEnded) return
        if (!streaming) {
          streaming = true
          res.writeHead(200, {
            ...CORP,
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache'
          })
        }
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      try {
        requireOwner(req)
        if (!state.mirror) throw httpErr('Mirror host unavailable on read-only peer', 404)
        const { stream = false, ...query } = await body(req)
        const all = await state.mirror.searchSources(
          query,
          stream ? (part) => frame('source', part) : null
        )
        if (stream) {
          frame('done', {
            query: all.query,
            sources: all.sources,
            bySource: all.bySource,
            truncated: all.truncated,
            errors: all.errors
          })
          res.end()
        } else {
          sendJson(res, 200, CORP, all)
        }
      } catch (err) {
        if (streaming) {
          if (!res.destroyed) res.end()
          return
        }
        sendJson(res, err.status || 400, CORP, { error: err.message })
      }
      return
    }
    let status = 200
    let payload
    const cors = isWrite(req) || ownerPath(url.pathname) ? CORP : CORS
    try {
      payload = await route(req, url)
      if (payload === NO_CONTENT) {
        res.writeHead(204, cors)
        res.end()
        return
      }
      if (payload === undefined || payload === null) {
        status = 404
        payload = { error: 'not found' }
      }
    } catch (err) {
      status = err.status || 400
      payload = {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(Array.isArray(err.formats) ? { formats: err.formats } : {}),
        ...(err.profile ? { profile: err.profile } : {})
      }
    }
    if (status === 200 && url.pathname === '/v1/entries') {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      const etag = etagOf(buf)
      const unchanged = notModified(req, etag)
      res.writeHead(unchanged ? 304 : 200, {
        ...cors,
        ...(unchanged ? {} : { 'content-type': 'application/json' }),
        'cache-control': 'private, no-cache',
        etag
      })
      res.end(unchanged ? undefined : buf)
      return
    }
    sendJson(res, status, cors, payload)
  }

  const trackedSockets = new Set()
  const busySockets = new Set()
  const srv = createServer((req, res) => {
    const sock = req.socket
    if (sock) {
      busySockets.add(sock)
      const release = () => busySockets.delete(sock)
      res.once('finish', release)
      res.once('close', release)
    }
    return handle(req, res)
  })
  srv.on('connection', (sock) => {
    trackedSockets.add(sock)
    sock.once('close', () => {
      trackedSockets.delete(sock)
      busySockets.delete(sock)
    })
  })
  const nativeCloseIdle =
    typeof srv.closeIdleConnections === 'function' ? srv.closeIdleConnections.bind(srv) : null
  srv.closeIdleConnections = () => {
    nativeCloseIdle?.()
    for (const sock of [...trackedSockets]) {
      if (!busySockets.has(sock)) sock.destroy()
    }
  }
  srv.probeMedia = mediaOf
  srv.notify = (event = 'update') => {
    const frame = `data: ${JSON.stringify({ event })}\n\n`
    for (const res of sse) {
      if (res.destroyed || res.writableEnded) {
        sse.delete(res)
        continue
      }
      try {
        res.write(frame)
      } catch {
        sse.delete(res)
      }
    }
  }

  const backfilledSourcesAccounts = new Set()
  const hookedAccountNodes = new WeakSet()
  let unsubAccountChange = null
  const clearAccountChangeSub = () => {
    if (typeof unsubAccountChange !== 'function') return
    const unsub = unsubAccountChange
    unsubAccountChange = null
    try {
      unsub()
    } catch (err) {
      logger.debug('account change unsub failed:', err?.message || err)
    }
  }
  const attachRelayNode = (n) => {
    if (!n || typeof state?.onSourcesChanged !== 'function' || hookedAccountNodes.has(n)) return
    hookedAccountNodes.add(n)
    const runSync = () =>
      reconcileRelaySourcesWithAccount(n, {
        backfilledAccounts: backfilledSourcesAccounts,
        onLocalChanged: async (list) => {
          await state.onSourcesChanged?.(list)
          srv.notify('update')
        }
      }).catch((err) => logger.debug('relay account reconcile failed:', err?.message || err))
    clearAccountChangeSub()
    const unsub = n.onAccountChange?.(() => runSync())
    if (typeof unsub === 'function') unsubAccountChange = unsub
    runSync()
  }
  if (state && typeof state.onSourcesChanged === 'function') {
    const desc = Object.getOwnPropertyDescriptor(state, 'node')
    if (desc && desc.configurable && !desc.get && !desc.set) {
      let currentNode = desc.value
      Object.defineProperty(state, 'node', {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          return currentNode
        },
        set(next) {
          currentNode = next
          if (next) attachRelayNode(next)
        }
      })
      if (currentNode) attachRelayNode(currentNode)
    } else if (state.node) {
      attachRelayNode(state.node)
    }
  }
  srv.once('close', () => {
    clearAccountChangeSub()
    for (const res of sse) res.end()
    sse.clear()
  })
  return srv
}

export async function removeEntries(node, state, srv, body) {
  const n = node
  const { key, seriesKey, ids, keys } = body || {}
  const clean = (s) => (typeof s === 'string' ? s.trim() : '')
  const idList = Array.isArray(ids) ? ids.map(clean).filter(Boolean).slice(0, 2000) : []
  const keyList = Array.isArray(keys) ? keys.map(clean).filter(Boolean).slice(0, 2000) : []
  if (!clean(key) && !clean(seriesKey) && !idList.length && !keyList.length)
    throw httpErr('key, seriesKey, ids or keys is required', 400)
  const own = n.status().channel
  const rows = await n.search(null)
  const picked = rows.filter(
    (r) =>
      r.key === clean(key) ||
      (clean(seriesKey) && r.seriesKey === clean(seriesKey).toLowerCase()) ||
      idList.includes(r.id) ||
      keyList.includes(r.key)
  )
  if (clean(key) && !picked.length) {
    await n.remove(clean(key))
    srv.notify('update')
    return { removed: [{ key: clean(key) }], notRemoved: [], filesDeleted: 0 }
  }
  const unseen = keyList.filter((k) => !picked.some((r) => r.key === k))
  const notRemoved = picked
    .filter((r) => r.source !== own)
    .map((r) => ({ key: r.key, id: r.id, reason: 'Published by another channel' }))
  const files = new Map(
    picked.filter((r) => r.source === own).map((r) => [`${r.id}/${r.sha256}`, r])
  )
  const removed = []
  const removedKeys = new Set()
  for (let pass = 0; pass < 4 && files.size; pass++) {
    const left = (pass ? await n.search(null) : picked).filter(
      (r) => r.source === own && files.has(`${r.id}/${r.sha256}`) && !removedKeys.has(r.key)
    )
    if (!left.length) break
    for (const r of left) {
      try {
        await n.remove(r.key)
        removedKeys.add(r.key)
        removed.push({ key: r.key, id: r.id, sha256: r.sha256, title: r.music?.title || r.title })
        files.delete(`${r.id}/${r.sha256}`)
      } catch (err) {
        files.delete(`${r.id}/${r.sha256}`)
        notRemoved.push({ key: r.key, id: r.id, reason: err?.message || 'Remove failed' })
      }
    }
  }
  for (const k of unseen) {
    try {
      await n.remove(k)
      removed.push({ key: k, id: null, sha256: null, title: null })
    } catch (err) {
      notRemoved.push({ key: k, id: null, reason: err?.message || 'Remove failed' })
    }
  }
  const fate = state.mirror?.forgetImported ? await state.mirror.forgetImported(removed) : new Map()
  for (const r of removed) r.file = fate.get(`${r.id}/${r.sha256}`) || null
  srv.notify('update')
  return { removed, notRemoved, filesDeleted: removed.filter((r) => r.file === 'deleted').length }
}
