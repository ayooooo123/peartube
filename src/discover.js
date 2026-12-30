// Creator discovery and feed controller for PearTube peers and relays:
//   - Persists followed creators (YouTube, SoundCloud, Rumble) privately in `<storage>/discover.json` (0600)
//   - Fetches public feeds via injected SSRF-guarded `fetchBytes` and proxies thumbnails through `/v1/discover/thumb/:token`
//   - Supports on-demand browsing (`browse`) over YouTube, SoundCloud, and Rumble via the peer's mirror host
import { buildDirectCreatorRecord, createDiscoverStore } from './discover-store.js'
import { createDiscoverBrowse, createSoundcloudDiscover } from './discover-browse.js'
import { fetchYoutubeCreatorItems } from './discover-channels.js'
import {
  fetchOdyseeChannelItems,
  fetchPeertubeChannelItems,
  resolveOdyseeCreator,
  resolvePeertubeCreator
} from './discover-platforms.js'
import { createDiscoverVideo } from './discover-video.js'
import { fetchRumbleCreatorItems, resolveRumbleCreatorRecord } from './discover-rumble.js'
import {
  BROWSER_HEADERS,
  DISCOVER_SOURCES,
  THUMB_HEADERS,
  asText,
  buildLibraryMatcher,
  detectSourceFromInput,
  extractYoutubeChannelId,
  metaContent,
  parseYoutubeFeedXml,
  sha256Hex,
  sniffImageMime
} from './discover-feeds.js'
import { logger } from '#logger'

export { DISCOVER_SOURCES, parseYoutubeFeedXml }

const MAX_CREATORS = 200
const FEED_TTL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 12_000
const THUMB_MAX_BYTES = 4 * 1024 * 1024
const THUMB_URLS_MAX = 2048
const THUMB_CACHE_MAX = 512
const THUMB_TOKEN = /^[0-9a-f]{20}$/
const IMAGE_MIME = /^image\/(jpe?g|png|webp|gif)\b/i

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++
      results[idx] = await fn(items[idx], idx)
    }
  })
  await Promise.all(workers)
  return results
}

export function createDiscover({
  storage,
  fetchBytes = null,
  ubitInfo = null,
  getMirror = null,
  getEntries = null,
  youtubeSiteBase = 'https://www.youtube.com',
  youtubeFeedBase = 'https://www.youtube.com/feeds/videos.xml',
  soundcloudSiteBase = 'https://soundcloud.com',
  soundcloudApiBase = 'https://api-v2.soundcloud.com',
  rumbleSiteOrigin = 'https://rumble.com',
  odyseeApiBase = 'https://api.na-backend.odysee.com/api/v1/proxy',
  allowPrivateUrls = false,
  now = () => Date.now(),
  isVaultConfigured = () => false,
  isVaultLocked = () => false,
  encryptAtRest = null,
  decryptAtRest = null,
  onchange = null
}) {
  const store = createDiscoverStore({
    storage,
    isVaultConfigured,
    isVaultLocked,
    encryptAtRest,
    decryptAtRest
  })
  const thumbUrls = new Map()
  const thumbCache = new Map()
  const feedCache = new Map()
  // Counts the vault locks. A request that was running during one must not put anything back in memory.
  let locks = 0

  function registerThumb(rawUrl) {
    if (typeof rawUrl !== 'string') return ''
    let clean = rawUrl.trim()
    if (clean.startsWith('//')) clean = `https:${clean}`
    if (!/^https?:\/\//i.test(clean)) return ''
    const token = sha256Hex(clean).slice(0, 20)
    thumbUrls.set(token, clean)
    while (thumbUrls.size > THUMB_URLS_MAX) thumbUrls.delete(thumbUrls.keys().next().value)
    return `/v1/discover/thumb/${token}`
  }

  function hydrateCreator(c) {
    return {
      id: c.id,
      source: c.source,
      handle: c.handle || '',
      name: c.name || c.handle || c.id,
      url: c.url,
      channelId: c.channelId || '',
      avatar: c.avatarUrl ? registerThumb(c.avatarUrl) : c.avatar || '',
      followedAt: Number(c.followedAt) || 0
    }
  }

  function registerCreatorThumbs(list) {
    for (const c of list) {
      if (c.avatarUrl) registerThumb(c.avatarUrl)
    }
  }

  let creators = store.loadInitial()
  registerCreatorThumbs(creators)

  const assertUnlocked = () => {
    if (!isVaultLocked()) return
    throw Object.assign(
      new Error(
        'Vault is locked, so your followed creators cannot be read or changed. Unlock it in the vault settings with your passphrase or passkey, then try again.'
      ),
      { status: 503, code: 'DISCOVER_VAULT_LOCKED' }
    )
  }

  const persist = (nextCreators) => {
    assertUnlocked()
    const saved = store.save(nextCreators)
    if (!saved) {
      throw Object.assign(new Error('Failed to persist followed creators'), {
        status: 503,
        code: 'DISCOVER_PERSIST_FAILED'
      })
    }
    creators = nextCreators
    onchange?.()
  }

  function reloadFromVault() {
    const merged = store.loadForVaultUnlock(creators)
    if (!merged) return false
    const changed =
      merged.length !== creators.length || merged.some((c, i) => c.id !== creators[i]?.id)
    creators = merged
    registerCreatorThumbs(creators)
    if (changed) onchange?.()
    return changed
  }

  // Adds the follows saved in a pre-unification store folder to this list; on the same creator this list wins.
  // True only once every one of them is durably saved here, so the caller need not import them again.
  function importLegacyFollows(dir) {
    const legacy = store.loadFrom(dir)
    if (!legacy) return false
    const have = new Set(creators.map((c) => c.id))
    const missing = legacy.filter((c) => !have.has(c.id))
    if (missing.length === 0) return true
    if (creators.length + missing.length > MAX_CREATORS) return false
    try {
      persist([...creators, ...missing])
    } catch (err) {
      logger.warn('legacy discover follows import failed:', err?.message || err)
      return false
    }
    registerCreatorThumbs(missing)
    return true
  }

  function clearForVaultLock() {
    // A failed write here loses no follow: `persist` saves every change before it is shown, or fails that request.
    try {
      store.flushBeforeLock(creators)
    } catch (err) {
      logger.error('discover follows save before the vault lock failed:', err?.message || err)
    } finally {
      locks++
      creators = []
      feedCache.clear()
      thumbUrls.clear()
      thumbCache.clear()
    }
  }
  const requireFetch = () => {
    if (typeof fetchBytes !== 'function') {
      throw Object.assign(new Error('Network fetch is not available on this device'), {
        status: 503
      })
    }
    return fetchBytes
  }

  const { resolveSoundcloudCreator, fetchSoundcloudItems } = createSoundcloudDiscover({
    requireFetch,
    registerThumb,
    soundcloudSiteBase,
    soundcloudApiBase,
    fetchTimeoutMs: FETCH_TIMEOUT_MS,
    now
  })

  async function resolveYoutubeCreator(info, fallbackName) {
    const fetch = requireFetch()
    let channelId = info.channelId || ''
    let handle = info.handle || ''
    let name = fallbackName || ''
    let avatarUrl = ''
    const pathMatch = info.parsed?.pathname?.match(/^\/channel\/(UC[A-Za-z0-9_-]{22})/)
    if (pathMatch) channelId = pathMatch[1]
    const handleMatch = info.parsed?.pathname?.match(/^\/(@[^/?#]+)/)
    if (handleMatch) handle = handleMatch[1]

    if (!channelId) {
      const target = info.url.startsWith('http')
        ? info.url
        : `${youtubeSiteBase.replace(/\/+$/, '')}/${handle}`
      const isWatch = /\/watch\b|youtu\.be\//i.test(target)
      const res = await fetch(target, {
        timeoutMs: FETCH_TIMEOUT_MS,
        maxBytes: 4 * 1024 * 1024,
        headers: BROWSER_HEADERS
      })
      if (res.status < 200 || res.status >= 300)
        throw Object.assign(new Error(`YouTube answered ${res.status}`), { status: 502 })
      const html = asText(res.body)
      channelId = extractYoutubeChannelId(html, isWatch)
      if (!channelId)
        throw Object.assign(new Error('Could not find a YouTube channel ID for that link'), {
          status: 400
        })
      if (!isWatch) {
        name = metaContent(html, 'og:title') || name
        avatarUrl = metaContent(html, 'og:image') || avatarUrl
      } else {
        const authorMatch = /"videoDetails"\s*:\s*\{[^}]{0,1200}?"author"\s*:\s*"([^"]+)"/.exec(
          html
        )
        if (authorMatch) name = authorMatch[1]
      }
    }
    if (!name) {
      try {
        const res = await fetch(`${youtubeFeedBase}?channel_id=${encodeURIComponent(channelId)}`, {
          timeoutMs: FETCH_TIMEOUT_MS,
          maxBytes: 1024 * 1024
        })
        if (res.status >= 200 && res.status < 300) {
          const parsed = parseYoutubeFeedXml(asText(res.body), null, null)
          if (parsed.feedTitle) name = parsed.feedTitle
        }
      } catch {
        name = handle || channelId
      }
    }
    return {
      id: `youtube:${channelId}`,
      source: 'youtube',
      handle,
      name: (name || handle || channelId).slice(0, 120),
      url: `${youtubeSiteBase.replace(/\/+$/, '')}/channel/${channelId}`,
      channelId,
      avatarUrl,
      followedAt: now()
    }
  }

  function resolveRumbleCreator(info, fallbackName) {
    return resolveRumbleCreatorRecord({
      info,
      fallbackName,
      siteOrigin: rumbleSiteOrigin,
      ubitInfo,
      fetchBytes,
      headers: BROWSER_HEADERS,
      now
    })
  }

  function listCreators() {
    return { creators: creators.map(hydrateCreator) }
  }

  async function followCreator(payload = {}) {
    assertUnlocked()
    const rawUrl = String(payload.url || payload.handle || '').trim()
    const fallbackName = String(payload.name || '')
      .trim()
      .slice(0, 120)
    let record = buildDirectCreatorRecord(payload, now)
    if (!record) {
      const detected = detectSourceFromInput(rawUrl)
      if (!detected)
        throw Object.assign(
          new Error(
            'Paste a YouTube (@handle or link), Rumble, Odysee, PeerTube, or SoundCloud creator link'
          ),
          { status: 400 }
        )
      if (detected.source === 'youtube')
        record = await resolveYoutubeCreator(detected, fallbackName)
      else if (detected.source === 'soundcloud')
        record = await resolveSoundcloudCreator(detected, fallbackName)
      else if (detected.source === 'odysee')
        record = {
          ...(await resolveOdyseeCreator(detected.url, requireFetch(), { apiBase: odyseeApiBase })),
          followedAt: now()
        }
      else if (detected.source === 'peertube')
        record = {
          ...(await resolvePeertubeCreator(detected.url, requireFetch())),
          followedAt: now()
        }
      else record = await resolveRumbleCreator(detected, fallbackName)
    }
    creators = store.mergePlaintext(creators)
    const nextCreators = [...creators]
    const idx = nextCreators.findIndex((c) => c.id === record.id)
    if (idx >= 0) {
      record.followedAt = nextCreators[idx].followedAt || record.followedAt
      if (!record.avatarUrl && nextCreators[idx].avatarUrl) {
        record.avatarUrl = nextCreators[idx].avatarUrl
      }
      nextCreators[idx] = record
    } else {
      if (nextCreators.length >= MAX_CREATORS)
        throw Object.assign(new Error(`You can follow at most ${MAX_CREATORS} creators`), {
          status: 400
        })
      nextCreators.unshift(record)
    }
    persist(nextCreators)
    feedCache.delete(record.id)
    return { creator: hydrateCreator(record), creators: listCreators().creators }
  }

  function unfollowCreator(rawId) {
    assertUnlocked()
    const id = decodeURIComponent(String(rawId || '')).trim()
    creators = store.mergePlaintext(creators)
    const nextCreators = creators.filter((c) => c.id !== id)
    const removed = nextCreators.length !== creators.length
    if (removed) {
      if (store.plaintextWouldRestore(id)) {
        throw Object.assign(
          new Error(
            'Failed to persist this unfollow: the old discover.json cannot be read or deleted, and it would bring the creator back'
          ),
          { status: 503, code: 'DISCOVER_PERSIST_FAILED' }
        )
      }
      persist(nextCreators)
      feedCache.delete(id)
    }
    return { removed, creators: listCreators().creators }
  }

  async function fetchCreatorItems(creator, register = registerThumb) {
    const fetch = requireFetch()
    if (creator.source === 'youtube') {
      return fetchYoutubeCreatorItems(creator, fetch, register, {
        feedBase: youtubeFeedBase,
        apiBase: youtubeSiteBase,
        timeoutMs: FETCH_TIMEOUT_MS
      })
    }
    if (creator.source === 'soundcloud') return fetchSoundcloudItems(creator, register)
    if (creator.source === 'odysee')
      return fetchOdyseeChannelItems(creator, fetch, register, { apiBase: odyseeApiBase })
    if (creator.source === 'peertube') return fetchPeertubeChannelItems(creator, fetch, register)
    return fetchRumbleCreatorItems({
      creator,
      ubitInfo,
      fetchBytes: fetch,
      registerThumb: register,
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: BROWSER_HEADERS,
      siteOrigin: rumbleSiteOrigin
    })
  }

  async function feed({
    source = '',
    creator: creatorFilter = '',
    refresh = false,
    limit = 40
  } = {}) {
    const srcFilter = String(source || '')
      .trim()
      .toLowerCase()
    const cidFilter = String(creatorFilter || '').trim()
    const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit)) || 40))
    const selected = creators.filter(
      (c) => (!srcFilter || c.source === srcFilter) && (!cidFilter || c.id === cidFilter)
    )
    const errors = []
    const tNow = now()
    const locksBefore = locks
    const register = (url) => (locks === locksBefore ? registerThumb(url) : '')
    const batches = await runPool(selected, 4, async (c) => {
      if (locks !== locksBefore) return []
      const cached = feedCache.get(c.id)
      if (!refresh && cached && tNow - cached.at < FEED_TTL_MS) return cached.items
      try {
        const items = await fetchCreatorItems(c, register)
        if (locks === locksBefore) feedCache.set(c.id, { at: tNow, items })
        return items
      } catch (err) {
        errors.push({
          creatorId: c.id,
          source: c.source,
          name: c.name,
          message: String(err?.message || err).slice(0, 200)
        })
        return cached ? cached.items : []
      }
    })
    const entries =
      typeof getEntries === 'function' ? await Promise.resolve(getEntries()).catch(() => []) : []
    if (locks !== locksBefore)
      return { creators: listCreators().creators, items: [], errors: [], updatedAt: tNow }
    const inLib = buildLibraryMatcher(entries)
    const merged = []
    const seen = new Set()
    for (const batch of batches) {
      for (const item of batch) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        merged.push({ ...item, inLibrary: inLib(item) })
      }
    }
    merged.sort((a, b) => b.publishedAt - a.publishedAt || a.title.localeCompare(b.title))
    return {
      creators: creators.map(hydrateCreator),
      items: merged.slice(0, cap),
      errors,
      updatedAt: tNow
    }
  }

  const browse = createDiscoverBrowse({
    fetchBytes,
    ubitInfo,
    getMirror,
    getEntries,
    getCreators: () => creators,
    registerThumb,
    youtubeSiteBase,
    soundcloudSiteBase,
    rumbleSiteOrigin,
    odyseeApiBase
  })

  async function thumb(token) {
    if (!THUMB_TOKEN.test(String(token || ''))) return null
    const cached = thumbCache.get(token)
    if (cached) return cached
    const url = thumbUrls.get(token)
    if (!url || typeof fetchBytes !== 'function') return null
    const locksBefore = locks
    let res
    try {
      res = await fetchBytes(url, {
        timeoutMs: 8000,
        maxBytes: THUMB_MAX_BYTES,
        headers: THUMB_HEADERS
      })
    } catch {
      return null
    }
    if (
      locks !== locksBefore ||
      !res ||
      res.status !== 200 ||
      !res.body ||
      res.body.byteLength === 0 ||
      res.body.byteLength > THUMB_MAX_BYTES
    )
      return null
    const rawType = String(res.headers?.['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase()
    const normalized = rawType === 'image/jpg' ? 'image/jpeg' : rawType
    const mime = IMAGE_MIME.test(normalized) ? normalized : sniffImageMime(res.body)
    if (!mime) return null
    const entry = { type: mime, bytes: res.body }
    thumbCache.set(token, entry)
    while (thumbCache.size > THUMB_CACHE_MAX) thumbCache.delete(thumbCache.keys().next().value)
    return entry
  }

  const video = createDiscoverVideo({
    fetchBytes: (...a) => requireFetch()(...a),
    ubitInfo,
    registerThumb,
    getEntries: () => (typeof getEntries === 'function' ? getEntries() : []),
    getFollowedCreators: () => creators,
    fetchCreatorItems,
    resolveYoutubeCreator,
    resolveRumbleCreator,
    resolveSoundcloudCreator,
    youtubeApiBase: youtubeSiteBase,
    odyseeApiBase,
    rumbleSiteOrigin,
    allowPrivateUrls
  })

  return {
    listCreators,
    followCreator,
    unfollowCreator,
    feed,
    browse,
    thumb,
    reloadFromVault,
    importLegacyFollows,
    clearForVaultLock,
    watch: video.watch,
    channel: video.channel,
    serveStream: video.serveStream,
    serveSubtitle: video.serveSubtitle,
    describeStreamToken: video.describeStreamToken
  }
}
