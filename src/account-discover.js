import { cleanText } from './protocol.js'

function stripDiscoverSourcePrefix (source, id) {
  if (!source || !id) return id
  const prefix = `${source}:`
  return id.toLowerCase().startsWith(prefix) ? id.slice(prefix.length).trim() : id
}

export function normalizeDiscoverValue (key, obj, now, normalizeTsMs) {
  const rest = key.slice(9)
  const sep = rest.indexOf(':')
  const keySource = rest.slice(0, sep)
  const keyId = rest.slice(sep + 1)
  const source = String(obj.source || keySource).trim().toLowerCase() || keySource
  const id = String(obj.id || keyId).trim() || keyId
  const channelId = typeof obj.channelId === 'string' ? obj.channelId.trim() : ''
  const avatarUrl = typeof obj.avatarUrl === 'string' && /^https?:\/\//i.test(obj.avatarUrl.trim())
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

function indexLocalDiscover (creators) {
  const byKey = new Map()
  const byId = new Map()
  const byUrl = new Map()
  for (const raw of creators) {
    const src = String(raw?.source || '').trim().toLowerCase()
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

export function planDiscoverCreators (local, remote, tombstones, normalizeTsMs) {
  const localIdx = indexLocalDiscover(Array.isArray(local.discoverCreators) ? local.discoverCreators : [])
  const follow = []
  const seenKeys = new Set()
  const seenUrls = new Set()
  const remoteKeys = new Set()
  for (const raw of Array.isArray(remote.discoverCreators) ? remote.discoverCreators : []) {
    const source = String(raw?.source || '').trim().toLowerCase()
    const id = String(raw?.id || '').trim()
    const strippedId = stripDiscoverSourcePrefix(source, id)
    const channelId = typeof raw?.channelId === 'string' ? raw.channelId.trim() : ''
    const avatarUrl = typeof raw?.avatarUrl === 'string' && /^https?:\/\//i.test(raw.avatarUrl.trim())
      ? raw.avatarUrl.trim()
      : ''
    const url = typeof raw?.url === 'string' ? raw.url.trim() : ''
    const dKey = source && id ? `discover:${source}:${id}` : ''
    const canonKey = source && (channelId || strippedId) ? `discover:${source}:${channelId || strippedId}` : dKey
    const urlLower = url.toLowerCase()
    if (dKey) remoteKeys.add(dKey)
    if (canonKey) remoteKeys.add(canonKey)
    if (!url && !dKey) continue
    const hasLocal = (dKey && localIdx.byKey.has(dKey)) ||
      (canonKey && localIdx.byKey.has(canonKey)) ||
      (id && localIdx.byId.has(id)) ||
      (strippedId && localIdx.byId.has(strippedId)) ||
      (channelId && localIdx.byId.has(channelId)) ||
      (urlLower && localIdx.byUrl.has(urlLower))
    if (hasLocal || (canonKey && seenKeys.has(canonKey)) || (urlLower && seenUrls.has(urlLower))) continue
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
    const matched = localIdx.byKey.get(tKey) ||
      (src && strippedId ? localIdx.byKey.get(`discover:${src}:${strippedId}`) : null) ||
      (id ? localIdx.byId.get(id) : null) ||
      (strippedId ? localIdx.byId.get(strippedId) : null)
    if (!matched) continue
    seenRemove.add(tKey)
    remove.push({
      key: tKey,
      source: String(matched.source || src).trim().toLowerCase(),
      id: String(matched.id || id).trim(),
      url: typeof matched.url === 'string' ? matched.url.trim() : ''
    })
  }
  return { follow, remove }
}
