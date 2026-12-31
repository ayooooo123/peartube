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
import { resolveYoutubeCreatorRecord } from './discover-youtube-creator.js'
import {
  BROWSER_HEADERS,
  DISCOVER_SOURCES,
  THUMB_HEADERS,
  buildLibraryMatcher,
  detectSourceFromInput,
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
  let hidden = isVaultLocked()
  // One set per follow that still waits for its site: the creators unfollowed since it began.
  const waitingFollows = new Set()

  function dropCaches() {
    locks++
    feedCache.clear()
    thumbUrls.clear()
    thumbCache.clear()
  }

  // The follows, or none while the vault is locked. A relay's vault can count as locked without a lock event (a vault
  // file that the open node does not hold), so the caches go at the first read that finds it so.
  function visibleCreators() {
    const locked = isVaultLocked()
    if (locked && !hidden) dropCaches()
    hidden = locked
    return locked ? [] : creators
  }

  function lockRound() {
    visibleCreators()
    return locks
  }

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

  const persist = (nextCreators, save = store.save) => {
    assertUnlocked()
    const saved = save(nextCreators)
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
      creators = []
      hidden = true
      dropCaches()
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
    return resolveYoutubeCreatorRecord({
      info,
      fallbackName,
      siteBase: youtubeSiteBase,
      feedBase: youtubeFeedBase,
      fetch: requireFetch(),
      timeoutMs: FETCH_TIMEOUT_MS,
      now
    })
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
    return { creators: visibleCreators().map(hydrateCreator) }
  }

  async function resolveCreator(payload) {
    const rawUrl = String(payload.url || payload.handle || '').trim()
    const fallbackName = String(payload.name || '')
      .trim()
      .slice(0, 120)
    const detected = detectSourceFromInput(rawUrl)
    if (!detected)
      throw Object.assign(
        new Error(
          'Paste a YouTube (@handle or link), Rumble, Odysee, PeerTube, or SoundCloud creator link'
        ),
        { status: 400 }
      )
    if (detected.source === 'youtube') return resolveYoutubeCreator(detected, fallbackName)
    if (detected.source === 'soundcloud') return resolveSoundcloudCreator(detected, fallbackName)
    if (detected.source === 'odysee')
      return {
        ...(await resolveOdyseeCreator(detected.url, requireFetch(), { apiBase: odyseeApiBase })),
        followedAt: now()
      }
    if (detected.source === 'peertube')
      return {
        ...(await resolvePeertubeCreator(detected.url, requireFetch())),
        followedAt: now()
      }
    return resolveRumbleCreator(detected, fallbackName)
  }

  async function followCreator(payload = {}) {
    assertUnlocked()
    let record = buildDirectCreatorRecord(payload, now)
    if (!record) {
      const locksBefore = lockRound()
      const unfollowed = new Set()
      waitingFollows.add(unfollowed)
      try {
        record = await resolveCreator(payload)
      } finally {
        waitingFollows.delete(unfollowed)
      }
      assertUnlocked()
      if (lockRound() !== locksBefore || unfollowed.has(record.id))
        throw Object.assign(
          new Error(
            'Not followed: the vault was locked, or this creator was unfollowed, while the link was being looked up. Follow it again if you still want it.'
          ),
          { status: 409 }
        )
    }
    if (!record.id.isWellFormed())
      throw Object.assign(new Error('Not followed: the creator id is damaged'), { status: 400 })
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
    const removed = nextCreators.length !== creators.length || store.hasRejected(id)
    if (removed) {
      if (store.plaintextWouldRestore(id)) {
        throw Object.assign(
          new Error(
            'Failed to persist this unfollow: the old discover.json cannot be read or deleted, and it would bring the creator back'
          ),
          { status: 503, code: 'DISCOVER_PERSIST_FAILED' }
        )
      }
      persist(nextCreators, (list) => store.saveUnfollow(list, id))
      feedCache.delete(id)
    }
    for (const unfollowed of waitingFollows) unfollowed.add(id)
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
    const selected = visibleCreators().filter(
      (c) => (!srcFilter || c.source === srcFilter) && (!cidFilter || c.id === cidFilter)
    )
    const errors = []
    const tNow = now()
    const locksBefore = locks
    const register = (url) => (lockRound() === locksBefore ? registerThumb(url) : '')
    const batches = await runPool(selected, 4, async (c) => {
      if (lockRound() !== locksBefore) return []
      const cached = feedCache.get(c.id)
      if (!refresh && cached && tNow - cached.at < FEED_TTL_MS) return cached.items
      try {
        const items = await fetchCreatorItems(c, register)
        if (lockRound() === locksBefore) feedCache.set(c.id, { at: tNow, items })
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
    if (lockRound() !== locksBefore)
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
      creators: listCreators().creators,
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
    getCreators: visibleCreators,
    registerThumb,
    youtubeSiteBase,
    soundcloudSiteBase,
    rumbleSiteOrigin,
    odyseeApiBase
  })

  async function thumb(token) {
    if (!THUMB_TOKEN.test(String(token || ''))) return null
    const locksBefore = lockRound()
    const cached = thumbCache.get(token)
    if (cached) return cached
    const url = thumbUrls.get(token)
    if (!url || typeof fetchBytes !== 'function') return null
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
      lockRound() !== locksBefore ||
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
    getFollowedCreators: visibleCreators,
    lockRound,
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
    isFollowed: video.isFollowed,
    serveStream: video.serveStream,
    serveSubtitle: video.serveSubtitle,
    describeStreamToken: video.describeStreamToken
  }
}
