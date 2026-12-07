import { cleanText } from './protocol.js'

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const MAX_VISITED_SHELVES = 30

function stripDiscoverSourcePrefix(source, id) {
  if (!source || !id) return id
  const prefix = `${source}:`
  return id.toLowerCase().startsWith(prefix) ? id.slice(prefix.length).trim() : id
}

export function normalizeDiscoverValue(key, obj, now, normalizeTsMs) {
  const rest = key.slice(9)
  const sep = rest.indexOf(':')
  const keySource = rest.slice(0, sep)
  const keyId = rest.slice(sep + 1)
  const source =
    String(obj.source || keySource)
      .trim()
      .toLowerCase() || keySource
  const id = String(obj.id || keyId).trim() || keyId
  const channelId = typeof obj.channelId === 'string' ? obj.channelId.trim() : ''
  const avatarUrl =
    typeof obj.avatarUrl === 'string' && /^https?:\/\//i.test(obj.avatarUrl.trim())
      ? obj.avatarUrl.trim()
      : ''
  return {
    source,
    id,
    name: cleanText(obj.name || ''),
    url: typeof obj.url === 'string' ? obj.url.trim() : '',
    handle: cleanText(obj.handle || ''),
    ...(channelId ? { channelId } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
    addedAt: normalizeTsMs(obj.addedAt ?? obj.updatedAt, now)
  }
}

function indexLocalDiscover(creators) {
  const byKey = new Map()
  const byId = new Map()
  const byUrl = new Map()
  for (const raw of creators) {
    const src = String(raw?.source || '')
      .trim()
      .toLowerCase()
    const id = String(raw?.id || '').trim()
    const strippedId = stripDiscoverSourcePrefix(src, id)
    const channelId = String(raw?.channelId || '').trim()
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    if (src && id) byKey.set(`discover:${src}:${id}`, raw)
    if (src && strippedId) byKey.set(`discover:${src}:${strippedId}`, raw)
    if (src && channelId) byKey.set(`discover:${src}:${channelId}`, raw)
    if (id) byId.set(id, raw)
    if (strippedId) byId.set(strippedId, raw)
    if (channelId) byId.set(channelId, raw)
    if (url) byUrl.set(url.toLowerCase(), raw)
  }
  return { byKey, byId, byUrl }
}

export function planDiscoverCreators(local, remote, tombstones, normalizeTsMs) {
  const localIdx = indexLocalDiscover(
    Array.isArray(local.discoverCreators) ? local.discoverCreators : []
  )
  const follow = []
  const seenKeys = new Set()
  const seenUrls = new Set()
  const remoteKeys = new Set()
  for (const raw of Array.isArray(remote.discoverCreators) ? remote.discoverCreators : []) {
    const source = String(raw?.source || '')
      .trim()
      .toLowerCase()
    const id = String(raw?.id || '').trim()
    const strippedId = stripDiscoverSourcePrefix(source, id)
    const channelId = typeof raw?.channelId === 'string' ? raw.channelId.trim() : ''
    const avatarUrl =
      typeof raw?.avatarUrl === 'string' && /^https?:\/\//i.test(raw.avatarUrl.trim())
        ? raw.avatarUrl.trim()
        : ''
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    const dKey = source && id ? `discover:${source}:${id}` : ''
    const canonKey =
      source && (channelId || strippedId) ? `discover:${source}:${channelId || strippedId}` : dKey
    const urlLower = url.toLowerCase()
    if (dKey) remoteKeys.add(dKey)
    if (canonKey) remoteKeys.add(canonKey)
    if (!url && !dKey) continue
    const hasLocal =
      (dKey && localIdx.byKey.has(dKey)) ||
      (canonKey && localIdx.byKey.has(canonKey)) ||
      (id && localIdx.byId.has(id)) ||
      (strippedId && localIdx.byId.has(strippedId)) ||
      (channelId && localIdx.byId.has(channelId)) ||
      (urlLower && localIdx.byUrl.has(urlLower))
    if (hasLocal || (canonKey && seenKeys.has(canonKey)) || (urlLower && seenUrls.has(urlLower)))
      continue
    if (dKey) seenKeys.add(dKey)
    if (canonKey) seenKeys.add(canonKey)
    if (urlLower) seenUrls.add(urlLower)
    follow.push({
      source,
      id,
      name: cleanText(raw?.name || ''),
      url,
      handle: cleanText(raw?.handle || ''),
      ...(channelId ? { channelId } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      addedAt: normalizeTsMs(raw?.addedAt ?? raw?.updatedAt, 0)
    })
  }
  const remove = []
  const seenRemove = new Set()
  for (const tKey of Object.keys(tombstones)) {
    if (!tKey.startsWith('discover:') || remoteKeys.has(tKey) || seenRemove.has(tKey)) continue
    const rest = tKey.slice(9)
    const sep = rest.indexOf(':')
    const src = sep > 0 ? rest.slice(0, sep) : ''
    const id = sep > 0 ? rest.slice(sep + 1) : ''
    const strippedId = stripDiscoverSourcePrefix(src, id)
    const matched =
      localIdx.byKey.get(tKey) ||
      (src && strippedId ? localIdx.byKey.get(`discover:${src}:${strippedId}`) : null) ||
      (id ? localIdx.byId.get(id) : null) ||
      (strippedId ? localIdx.byId.get(strippedId) : null)
    if (!matched) continue
    seenRemove.add(tKey)
    remove.push({
      key: tKey,
      source: String(matched.source || src)
        .trim()
        .toLowerCase(),
      id: String(matched.id || id).trim(),
      url: typeof matched.url === 'string' ? matched.url.trim() : ''
    })
  }
  return { follow, remove }
}

function shelvesEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].peer !== b[i].peer || a[i].label !== b[i].label || a[i].visitedAt !== b[i].visitedAt)
      return false
    if (a[i].trackCount !== b[i].trackCount || a[i].folderCount !== b[i].folderCount) return false
  }
  return true
}

function mergeShelfEntry(cur, item) {
  if (!cur) return item
  if (item.visitedAt > cur.visitedAt) {
    return {
      ...item,
      ...(item.trackCount === undefined && cur.trackCount !== undefined
        ? { trackCount: cur.trackCount }
        : {}),
      ...(item.folderCount === undefined && cur.folderCount !== undefined
        ? { folderCount: cur.folderCount }
        : {})
    }
  }
  if (item.visitedAt === cur.visitedAt) {
    return {
      ...cur,
      ...(cur.trackCount === undefined && item.trackCount !== undefined
        ? { trackCount: item.trackCount }
        : {}),
      ...(cur.folderCount === undefined && item.folderCount !== undefined
        ? { folderCount: item.folderCount }
        : {})
    }
  }
  return cur
}

export function planVisitedShelves(local, remote, tombstones, normalizeShelfValue) {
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
    if (!tomb || (item.visitedAt > 0 && tomb.ts > 0 && item.visitedAt > tomb.ts))
      merged.set(peer.toLowerCase(), item)
  }
  localNorm.sort((a, b) => b.visitedAt - a.visitedAt || a.peer.localeCompare(b.peer))
  for (const raw of Array.isArray(remote.visitedShelves) ? remote.visitedShelves : []) {
    const peer = cleanText(raw?.peer || '').trim()
    if (!peer) continue
    const item = normalizeShelfValue(peer, isPlainObj(raw) ? raw : {}, 0)
    const k = peer.toLowerCase()
    merged.set(k, mergeShelfEntry(merged.get(k), item))
  }
  const list = [...merged.values()]
    .sort((a, b) => b.visitedAt - a.visitedAt || a.peer.localeCompare(b.peer))
    .slice(0, MAX_VISITED_SHELVES)
  return { list, changed: !shelvesEqual(localNorm.slice(0, MAX_VISITED_SHELVES), list) }
}

export function planSoulseek(local, remote, tombstones, normalizeSoulseekValue, normalizeTsMs) {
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
  const passChanged = Boolean(
    rem.password && (!locPassSet || (locPass && rem.password !== locPass))
  )
  if (
    merged.username === locUser &&
    merged.server === locServer &&
    merged.sharePublicMusic === locShare &&
    !passChanged
  ) {
    return { apply: null }
  }
  return { apply: merged }
}
