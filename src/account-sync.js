import { isBootstrapNode } from './app-settings.js'
import { formatAccessUri } from './mnemonic.js'
import { HEX64, cleanText } from './protocol.js'

const MAX_KEY_LEN = 512
const MAX_QUEUE_KEYS = 500
const MAX_VISITED_SHELVES = 30
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function clampNonNegInt (v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function uniqueFiltered (arr, mapFn, keepFn) {
  if (!Array.isArray(arr)) return []
  const out = []
  const seen = new Set()
  for (const raw of arr) {
    const s = mapFn(raw)
    if (!s || !keepFn(s) || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

const uniqueHex64List = arr => uniqueFiltered(arr, r => (typeof r === 'string' ? r.trim().toLowerCase() : ''), s => HEX64.test(s))
const uniqueBootstrapList = arr => uniqueFiltered(arr, r => (typeof r === 'string' ? r.trim() : ''), isBootstrapNode)

function arraysEqual (a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function normalizeTsMs (ts, fallbackMs = 0) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return fallbackMs
  if (n >= 1e9 && n < 1e11) return Math.floor(n * 1000)
  return Math.floor(n)
}

export function canonicalizeAccountKey (logicalKey) {
  if (typeof logicalKey !== 'string') throw new Error('Account key must be a string')
  const trimmed = logicalKey.trim()
  if (!trimmed || trimmed.length > MAX_KEY_LEN) throw new Error('Invalid logical account key')
  const lower = trimmed.toLowerCase()
  if (lower === 'music:state' || lower === 'soulseek:config' || lower === 'prefs:network') return lower
  if (lower.startsWith('source:')) {
    const ch = lower.slice(7).trim()
    if (!HEX64.test(ch)) throw new Error('Account source key must be 64 hex characters')
    return `source:${ch}`
  }
  if (lower.startsWith('watch:')) {
    const entryKey = trimmed.slice(6).trim()
    if (!entryKey) throw new Error('Account watch key requires an entryKey')
    return `watch:${entryKey}`
  }
  if (lower.startsWith('discover:')) {
    const rest = trimmed.slice(9)
    const sep = rest.indexOf(':')
    const src = sep > 0 ? rest.slice(0, sep).trim().toLowerCase() : ''
    const id = sep > 0 ? rest.slice(sep + 1).trim() : ''
    if (!src || !id) throw new Error('Account discover key must be discover:<source>:<id>')
    return `discover:${src}:${id}`
  }
  if (lower.startsWith('access:')) {
    const parts = lower.slice(7).split(':')
    const channel = parts[0]?.trim() || ''
    const ep = Number(parts[1]?.trim())
    if (parts.length !== 2 || !HEX64.test(channel) || !Number.isSafeInteger(ep) || ep < 1) {
      throw new Error('Account access key must be access:<64hex>:<epoch>')
    }
    return `access:${channel}:${ep}`
  }
  if (lower.startsWith('shelf:')) {
    const peer = trimmed.slice(6).trim()
    if (!peer) throw new Error('Account shelf key requires a peer')
    return `shelf:${peer}`
  }
  if (lower.startsWith('device:')) {
    const writer = lower.slice(7).trim()
    if (!HEX64.test(writer)) throw new Error('Account device key must be 64 hex characters')
    return `device:${writer}`
  }
  return trimmed
}

function normalizeMusicOrder (rawOrder, len) {
  if (len <= 0) return []
  if (Array.isArray(rawOrder) && rawOrder.length === len) {
    const seen = new Set()
    const out = []
    let valid = true
    for (const raw of rawOrder) {
      const n = Number(raw)
      if (!Number.isSafeInteger(n) || n < 0 || n >= len || seen.has(n)) { valid = false; break }
      seen.add(n)
      out.push(n)
    }
    if (valid && seen.size === len) return out
  }
  return Array.from({ length: len }, (_, i) => i)
}

function normalizeWatchValue (entryKey, obj, now) {
  const durationMs = clampNonNegInt(obj.durationMs, 0)
  const rawPos = clampNonNegInt(obj.positionMs ?? obj.posMs, 0)
  const positionMs = durationMs > 0 ? Math.min(rawPos, durationMs) : rawPos
  const id = cleanText(obj.id || entryKey, entryKey) || entryKey
  return { key: entryKey, id, positionMs, durationMs, updatedAt: normalizeTsMs(obj.updatedAt, now) }
}

function normalizeMusicValue (obj, now) {
  const trackKey = typeof obj.trackKey === 'string' ? obj.trackKey.trim() : ''
  let queueKeys = Array.isArray(obj.queueKeys)
    ? obj.queueKeys.map(k => (typeof k === 'string' ? k.trim() : '')).filter(Boolean).slice(0, MAX_QUEUE_KEYS)
    : []
  if (queueKeys.length === 0 && trackKey) queueKeys = [trackKey]
  const order = normalizeMusicOrder(obj.order, queueKeys.length)
  const rawIdx = Math.floor(Number(obj.index) || 0)
  const index = order.length > 0 ? Math.min(Math.max(0, rawIdx), order.length - 1) : 0
  let repeatMode = 'off'
  if (obj.repeatMode === 'all' || obj.repeatMode === 'one') repeatMode = obj.repeatMode
  return {
    trackKey,
    queueKeys,
    order,
    index,
    positionMs: clampNonNegInt(obj.positionMs, 0),
    sourceLabel: cleanText(obj.sourceLabel || ''),
    shuffle: Boolean(obj.shuffle),
    repeatMode,
    pausedForVideo: Boolean(obj.pausedForVideo),
    finished: Boolean(obj.finished),
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}

function normalizeSourceValue (channelHex, obj, now) {
  const kind = obj.kind === 'channel' || obj.kind === 'tracker' || !obj.kind ? 'channel' : cleanText(obj.kind)
  return { key: channelHex, kind, alias: cleanText(obj.alias || ''), addedAt: normalizeTsMs(obj.addedAt ?? obj.updatedAt, now) }
}

function normalizeDiscoverValue (key, obj, now) {
  const rest = key.slice(9)
  const sep = rest.indexOf(':')
  const keySource = rest.slice(0, sep)
  const keyId = rest.slice(sep + 1)
  return {
    source: String(obj.source || keySource).trim().toLowerCase() || keySource,
    id: String(obj.id || keyId).trim() || keyId,
    name: cleanText(obj.name || ''),
    url: typeof obj.url === 'string' ? obj.url.trim() : '',
    handle: cleanText(obj.handle || ''),
    addedAt: normalizeTsMs(obj.addedAt ?? obj.updatedAt, now)
  }
}

function normalizeAccessValue (key, obj, now) {
  const [channel, epStr] = key.slice(7).split(':')
  const epoch = Number(epStr)
  const keyHex = String(obj.key || obj.epochKey || '').trim().toLowerCase()
  if (!HEX64.test(keyHex)) throw new Error('Subscriber access key must be 64 hex characters')
  if (obj.channel !== undefined && String(obj.channel).trim().toLowerCase() !== channel) throw new Error('Access pass channel mismatch')
  if (obj.epoch !== undefined && Number(obj.epoch) !== epoch) throw new Error('Access pass epoch mismatch')
  return { channel, epoch, key: keyHex, passUri: formatAccessUri(channel, epoch, keyHex), updatedAt: normalizeTsMs(obj.updatedAt ?? obj.addedAt, now) }
}

function normalizeSoulseekValue (obj, now) {
  const username = cleanText(obj.username ?? obj.user ?? '').trim()
  const password = typeof obj.password === 'string' && obj.password.length > 0 ? obj.password : undefined
  const server = typeof obj.server === 'string' ? obj.server.trim() : ''
  const sharePublicMusic = Boolean(obj.sharePublicMusic ?? obj.share)
  return { username, ...(password !== undefined ? { password } : {}), server, sharePublicMusic, updatedAt: normalizeTsMs(obj.updatedAt, now) }
}

function normalizeShelfValue (keyPeer, obj, now) {
  const peer = cleanText(obj.peer || keyPeer).trim() || keyPeer
  const out = { peer, label: cleanText(obj.label || peer), visitedAt: normalizeTsMs(obj.visitedAt ?? obj.updatedAt, now) }
  if (obj.trackCount !== undefined && obj.trackCount !== null && Number.isFinite(Number(obj.trackCount)) && Number(obj.trackCount) >= 0) {
    out.trackCount = Math.floor(Number(obj.trackCount))
  }
  if (obj.folderCount !== undefined && obj.folderCount !== null && Number.isFinite(Number(obj.folderCount)) && Number(obj.folderCount) >= 0) {
    out.folderCount = Math.floor(Number(obj.folderCount))
  }
  return out
}

function normalizeNetworkPrefsValue (obj, now) {
  return {
    privateRouting: Boolean(obj.privateRouting),
    relayThrough: uniqueHex64List(obj.relayThrough),
    bootstrap: uniqueBootstrapList(obj.bootstrap),
    updatedAt: normalizeTsMs(obj.updatedAt, now)
  }
}

function normalizeDeviceValue (writerHex, obj, now) {
  const acc = typeof obj.accountWriterKey === 'string' ? obj.accountWriterKey.trim().toLowerCase() : ''
  return { key: writerHex, name: cleanText(obj.name || ''), ...(HEX64.test(acc) ? { accountWriterKey: acc } : {}), updatedAt: normalizeTsMs(obj.updatedAt, now) }
}

export function canonicalizeAccountWrite (logicalKey, value, nowMs = Date.now()) {
  const key = canonicalizeAccountKey(logicalKey)
  const now = normalizeTsMs(nowMs, Date.now())
  const obj = isPlainObj(value) ? value : {}
  if (key.startsWith('watch:')) return { key, value: normalizeWatchValue(key.slice(6), obj, now) }
  if (key === 'music:state') return { key, value: normalizeMusicValue(obj, now) }
  if (key.startsWith('source:')) return { key, value: normalizeSourceValue(key.slice(7), obj, now) }
  if (key.startsWith('discover:')) return { key, value: normalizeDiscoverValue(key, obj, now) }
  if (key.startsWith('access:')) return { key, value: normalizeAccessValue(key, obj, now) }
  if (key === 'soulseek:config') return { key, value: normalizeSoulseekValue(obj, now) }
  if (key.startsWith('shelf:')) return { key, value: normalizeShelfValue(key.slice(6), obj, now) }
  if (key.startsWith('device:')) return { key, value: normalizeDeviceValue(key.slice(7), obj, now) }
  if (key === 'prefs:network') return { key, value: normalizeNetworkPrefsValue(obj, now) }
  if (isPlainObj(value)) return { key, value: { ...value, updatedAt: normalizeTsMs(value.updatedAt, now) } }
  return { key, value }
}

function normalizeTombstones (tombstones) {
  const out = {}
  if (!tombstones) return out
  const entries = tombstones instanceof Map ? tombstones.entries() : Object.entries(tombstones)
  for (const [rawKey, t] of entries) {
    let key
    try { key = canonicalizeAccountKey(rawKey) } catch { continue }
    out[key] = { rev: Number(t?.rev) || 0, ts: normalizeTsMs(t?.ts, 0), writer: typeof t?.writer === 'string' ? t.writer : '' }
  }
  return out
}

export function groupAccountRecords (decrypted, tombstones = null) {
  const out = {
    sources: [], metaSources: [], watchHistory: {}, musicState: null, discoverCreators: [],
    accessKeys: {}, soulseek: null, visitedShelves: [], networkPrefs: null, externalConfig: null,
    albumArt: {}, devices: {}, tombstones: normalizeTombstones(tombstones), raw: {}
  }
  const entries = decrypted instanceof Map ? decrypted.entries() : Object.entries(decrypted || {})

  for (const [rawKey, item] of entries) {
    let canon
    try { canon = canonicalizeAccountWrite(rawKey, item?.value, item?.ts || 0) } catch { continue }
    const { key, value } = canon
    out.raw[key] = { ...item, value }
    if (key.startsWith('source:')) out.sources.push(value)
    else if (key.startsWith('meta:')) out.metaSources.push(value)
    else if (key.startsWith('watch:')) out.watchHistory[key.slice(6)] = value
    else if (key === 'music:state') out.musicState = value
    else if (key.startsWith('discover:')) out.discoverCreators.push(value)
    else if (key.startsWith('access:')) out.accessKeys[key.slice(7)] = value
    else if (key === 'soulseek:config') out.soulseek = value
    else if (key.startsWith('shelf:')) out.visitedShelves.push(value)
    else if (key === 'prefs:network') out.networkPrefs = value
    else if (key === 'external:config') out.externalConfig = value
    else if (key.startsWith('art:')) out.albumArt[key.slice(4)] = value
    else if (key.startsWith('device:')) out.devices[key.slice(7)] = value
  }
  return out
}

function planSources (local, remote, tombstones) {
  const own = String(local.ownChannel || '').trim().toLowerCase()
  const trk = String(local.trackerKey || '').trim().toLowerCase()
  const skip = k => !HEX64.test(k) || k === own || k === trk
  const localMap = new Map()
  for (const src of Array.isArray(local.sources) ? local.sources : []) {
    const k = String(src?.key || '').trim().toLowerCase()
    if (!skip(k)) localMap.set(k, { key: k, kind: cleanText(src.kind || 'channel') || 'channel', alias: cleanText(src.alias || '') })
  }
  const remoteMap = new Map()
  for (const src of Array.isArray(remote.sources) ? remote.sources : []) {
    const k = String(src?.key || '').trim().toLowerCase()
    if (!skip(k)) remoteMap.set(k, normalizeSourceValue(k, isPlainObj(src) ? src : {}, 0))
  }
  const add = []
  const updateAlias = []
  const remove = []
  for (const [k, r] of remoteMap) {
    const cur = localMap.get(k)
    if (!cur) add.push({ key: k, kind: r.kind, alias: r.alias })
    else if (r.alias && r.alias !== cur.alias) updateAlias.push({ key: k, alias: r.alias })
  }
  for (const k of localMap.keys()) {
    if (!remoteMap.has(k) && tombstones[`source:${k}`]) remove.push(k)
  }
  add.sort((a, b) => a.key.localeCompare(b.key))
  updateAlias.sort((a, b) => a.key.localeCompare(b.key))
  remove.sort((a, b) => a.localeCompare(b))
  return { add, updateAlias, remove }
}

function collectLocalWatchMap (rawWatch) {
  const localMap = new Map()
  const items = Array.isArray(rawWatch)
    ? rawWatch.map(v => [String(v?.entryKey || v?.key || v?.id || '').trim(), v])
    : Object.entries(isPlainObj(rawWatch) ? rawWatch : {})
  for (const [mapKey, item] of items) {
    const entryKey = String(item?.entryKey || item?.key || mapKey || '').trim()
    if (entryKey) localMap.set(entryKey, { entryKey, updatedAt: normalizeTsMs(item?.updatedAt, 0) })
  }
  return localMap
}

function planWatchHistory (local, remote, tombstones) {
  const localMap = collectLocalWatchMap(local.watchHistory)
  const remoteMap = new Map()
  for (const [rawKey, rawVal] of Object.entries(isPlainObj(remote.watchHistory) ? remote.watchHistory : {})) {
    const entryKey = String(rawVal?.key || rawKey || '').trim()
    if (entryKey) remoteMap.set(entryKey, normalizeWatchValue(entryKey, isPlainObj(rawVal) ? rawVal : {}, 0))
  }
  const put = []
  const remove = []
  for (const [entryKey, rVal] of remoteMap) {
    const tomb = tombstones[`watch:${entryKey}`]
    if (tomb && tomb.ts > rVal.updatedAt) continue
    const cur = localMap.get(entryKey)
    if (!cur || rVal.updatedAt > cur.updatedAt) put.push({ entryKey, ...rVal })
  }
  for (const [tKey, tomb] of Object.entries(tombstones)) {
    if (!tKey.startsWith('watch:')) continue
    const entryKey = tKey.slice(6)
    const cur = remoteMap.has(entryKey) ? null : localMap.get(entryKey)
    if (cur && (!tomb.ts || !cur.updatedAt || tomb.ts >= cur.updatedAt)) remove.push(entryKey)
  }
  put.sort((a, b) => a.entryKey.localeCompare(b.entryKey))
  remove.sort((a, b) => a.localeCompare(b))
  return { put, remove }
}

function planMusicState (local, remote, tombstones) {
  if (!remote.musicState) return { apply: null, deferred: false }
  const rem = normalizeMusicValue(isPlainObj(remote.musicState) ? remote.musicState : {}, 0)
  const tomb = tombstones['music:state']
  if (tomb && tomb.ts > rem.updatedAt) return { apply: null, deferred: false }
  const localUpdated = normalizeTsMs(local.musicState?.updatedAt ?? local.musicUpdatedAt, 0)
  if (rem.updatedAt <= localUpdated) return { apply: null, deferred: false }
  if (local.musicPlaying === true) return { apply: null, deferred: true }
  return { apply: rem, deferred: false }
}

function indexLocalDiscover (creators) {
  const byKey = new Map()
  const byId = new Map()
  const byUrl = new Map()
  for (const raw of creators) {
    const src = String(raw?.source || '').trim().toLowerCase()
    const id = String(raw?.id || '').trim()
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    if (src && id) byKey.set(`discover:${src}:${id}`, raw)
    if (id) byId.set(id, raw)
    if (url) byUrl.set(url.toLowerCase(), raw)
  }
  return { byKey, byId, byUrl }
}

function planDiscoverCreators (local, remote, tombstones) {
  const localIdx = indexLocalDiscover(Array.isArray(local.discoverCreators) ? local.discoverCreators : [])
  const follow = []
  const seenKeys = new Set()
  const seenUrls = new Set()
  const remoteKeys = new Set()
  for (const raw of Array.isArray(remote.discoverCreators) ? remote.discoverCreators : []) {
    const source = String(raw?.source || '').trim().toLowerCase()
    const id = String(raw?.id || '').trim()
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    const dKey = source && id ? `discover:${source}:${id}` : ''
    const urlLower = url.toLowerCase()
    if (dKey) remoteKeys.add(dKey)
    if (!url && !dKey) continue
    const hasLocal = (dKey && localIdx.byKey.has(dKey)) || (id && localIdx.byId.has(id)) || (urlLower && localIdx.byUrl.has(urlLower))
    if (hasLocal || (dKey && seenKeys.has(dKey)) || (urlLower && seenUrls.has(urlLower))) continue
    if (dKey) seenKeys.add(dKey)
    if (urlLower) seenUrls.add(urlLower)
    follow.push({ source, id, name: cleanText(raw?.name || ''), url, handle: cleanText(raw?.handle || ''), addedAt: normalizeTsMs(raw?.addedAt ?? raw?.updatedAt, 0) })
  }
  const remove = []
  const seenRemove = new Set()
  for (const tKey of Object.keys(tombstones)) {
    if (!tKey.startsWith('discover:') || remoteKeys.has(tKey) || seenRemove.has(tKey)) continue
    const rest = tKey.slice(9)
    const sep = rest.indexOf(':')
    const src = sep > 0 ? rest.slice(0, sep) : ''
    const id = sep > 0 ? rest.slice(sep + 1) : ''
    const matched = localIdx.byKey.get(tKey) || (id ? localIdx.byId.get(id) : null)
    if (!matched) continue
    seenRemove.add(tKey)
    remove.push({ key: tKey, source: String(matched.source || src).trim().toLowerCase(), id: String(matched.id || id).trim(), url: typeof matched.url === 'string' ? matched.url.trim() : '' })
  }
  return { follow, remove }
}

function planAccessKeys (local, remote, tombstones) {
  const applied = new Set()
  for (const id of Array.isArray(local.appliedAccessKeyIds) ? local.appliedAccessKeyIds : []) {
    const clean = String(id || '').trim().toLowerCase()
    if (clean) applied.add(clean)
  }
  const add = []
  const remoteIds = new Set()
  for (const [rawId, rawVal] of Object.entries(isPlainObj(remote.accessKeys) ? remote.accessKeys : {})) {
    const candKey = rawVal?.channel && rawVal?.epoch ? `access:${rawVal.channel}:${rawVal.epoch}` : `access:${rawId}`
    let val
    try { val = canonicalizeAccountWrite(candKey, rawVal, 0).value } catch { continue }
    const id = `${val.channel}:${val.epoch}`
    remoteIds.add(id)
    if (!applied.has(id)) add.push({ id, ...val })
  }
  const remove = []
  for (const tKey of Object.keys(tombstones)) {
    if (!tKey.startsWith('access:')) continue
    const id = tKey.slice(7).trim().toLowerCase()
    if (!remoteIds.has(id) && applied.has(id)) remove.push(id)
  }
  add.sort((a, b) => a.id.localeCompare(b.id))
  remove.sort((a, b) => a.localeCompare(b))
  return { add, remove }
}

function planSoulseek (local, remote, tombstones) {
  if (!remote.soulseek) return { apply: null }
  const rem = normalizeSoulseekValue(isPlainObj(remote.soulseek) ? remote.soulseek : {}, 0)
  if (!rem.username) return { apply: null }
  const tomb = tombstones['soulseek:config']
  if (tomb && tomb.ts > rem.updatedAt) return { apply: null }
  const loc = isPlainObj(local.soulseek) ? local.soulseek : {}
  const locUpdated = normalizeTsMs(loc.updatedAt, 0)
  if (locUpdated > 0 && rem.updatedAt > 0 && rem.updatedAt < locUpdated) return { apply: null }
  const locUser = cleanText(loc.username ?? loc.user ?? '').trim()
  const locServer = typeof loc.server === 'string' ? loc.server.trim() : ''
  const locShare = Boolean(loc.sharePublicMusic ?? loc.share)
  const locPass = typeof loc.password === 'string' ? loc.password : ''
  const locPassSet = Boolean(loc.passwordSet || locPass.length > 0)
  const merged = { ...rem, ...(!rem.password && locPass ? { password: locPass } : {}) }
  const passChanged = Boolean(rem.password && (!locPassSet || (locPass && rem.password !== locPass)))
  if (merged.username === locUser && merged.server === locServer && merged.sharePublicMusic === locShare && !passChanged) {
    return { apply: null }
  }
  return { apply: merged }
}

function shelvesEqual (a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].peer !== b[i].peer || a[i].label !== b[i].label || a[i].visitedAt !== b[i].visitedAt) return false
    if (a[i].trackCount !== b[i].trackCount || a[i].folderCount !== b[i].folderCount) return false
  }
  return true
}

function mergeShelfEntry (cur, item) {
  if (!cur) return item
  if (item.visitedAt > cur.visitedAt) {
    return {
      ...item,
      ...(item.trackCount === undefined && cur.trackCount !== undefined ? { trackCount: cur.trackCount } : {}),
      ...(item.folderCount === undefined && cur.folderCount !== undefined ? { folderCount: cur.folderCount } : {})
    }
  }
  if (item.visitedAt === cur.visitedAt) {
    return {
      ...cur,
      ...(cur.trackCount === undefined && item.trackCount !== undefined ? { trackCount: item.trackCount } : {}),
      ...(cur.folderCount === undefined && item.folderCount !== undefined ? { folderCount: item.folderCount } : {})
    }
  }
  return cur
}

function planVisitedShelves (local, remote, tombstones) {
  const tombPeers = new Map()
  for (const [k, t] of Object.entries(tombstones)) {
    if (k.startsWith('shelf:')) tombPeers.set(k.slice(6).trim().toLowerCase(), t)
  }
  const localNorm = []
  const merged = new Map()
  for (const raw of Array.isArray(local.visitedShelves) ? local.visitedShelves : []) {
    const peer = cleanText(raw?.peer || '').trim()
    if (!peer) continue
    const item = normalizeShelfValue(peer, isPlainObj(raw) ? raw : {}, 0)
    localNorm.push(item)
    const tomb = tombPeers.get(peer.toLowerCase())
    if (!tomb || (item.visitedAt > 0 && tomb.ts > 0 && item.visitedAt > tomb.ts)) merged.set(peer.toLowerCase(), item)
  }
  localNorm.sort((a, b) => (b.visitedAt - a.visitedAt) || a.peer.localeCompare(b.peer))
  for (const raw of Array.isArray(remote.visitedShelves) ? remote.visitedShelves : []) {
    const peer = cleanText(raw?.peer || '').trim()
    if (!peer) continue
    const item = normalizeShelfValue(peer, isPlainObj(raw) ? raw : {}, 0)
    const k = peer.toLowerCase()
    merged.set(k, mergeShelfEntry(merged.get(k), item))
  }
  const list = [...merged.values()].sort((a, b) => (b.visitedAt - a.visitedAt) || a.peer.localeCompare(b.peer)).slice(0, MAX_VISITED_SHELVES)
  return { list, changed: !shelvesEqual(localNorm.slice(0, MAX_VISITED_SHELVES), list) }
}

function planNetworkPrefs (local, remote, tombstones) {
  if (!remote.networkPrefs) return { apply: null, restartNeeded: false }
  const rem = normalizeNetworkPrefsValue(isPlainObj(remote.networkPrefs) ? remote.networkPrefs : {}, 0)
  const tomb = tombstones['prefs:network']
  if (tomb && tomb.ts > rem.updatedAt) return { apply: null, restartNeeded: false }
  const loc = isPlainObj(local.networkPrefs) ? local.networkPrefs : {}
  const locUpdated = normalizeTsMs(loc.updatedAt, 0)
  if (locUpdated > 0 && rem.updatedAt > 0 && rem.updatedAt < locUpdated) return { apply: null, restartNeeded: false }
  const same = rem.privateRouting === Boolean(loc.privateRouting) &&
    arraysEqual(rem.relayThrough, uniqueHex64List(loc.relayThrough)) &&
    arraysEqual(rem.bootstrap, uniqueBootstrapList(loc.bootstrap))
  return same ? { apply: null, restartNeeded: false } : { apply: rem, restartNeeded: true }
}

export function accountMergePlan (localSnapshot = {}, remoteState = {}) {
  const local = isPlainObj(localSnapshot) ? localSnapshot : {}
  const remote = isPlainObj(remoteState) ? remoteState : {}
  const tombstones = normalizeTombstones(remote.tombstones)
  return {
    sources: planSources(local, remote, tombstones),
    metaSources: Array.isArray(remote.metaSources) ? remote.metaSources : [],
    watchHistory: planWatchHistory(local, remote, tombstones),
    musicState: planMusicState(local, remote, tombstones),
    discoverCreators: planDiscoverCreators(local, remote, tombstones),
    accessKeys: planAccessKeys(local, remote, tombstones),
    soulseek: planSoulseek(local, remote, tombstones),
    visitedShelves: planVisitedShelves(local, remote, tombstones),
    networkPrefs: planNetworkPrefs(local, remote, tombstones),
    externalConfig: isPlainObj(remote.externalConfig) ? remote.externalConfig : null,
    albumArt: isPlainObj(remote.albumArt) ? remote.albumArt : {}
  }
}
