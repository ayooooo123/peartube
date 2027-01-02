import { RUMBLE_CHALLENGE_ERROR, searchYoutubeInnerTube } from './discover-channels.js'
import { searchOdysee, searchPeertube } from './discover-platforms.js'
import {
  searchOdyseeCreators,
  searchPeertubeCreators,
  searchRumbleCreatorsViaUbit
} from './discover-creators.js'
import { searchRumbleViaUbit } from './discover-rumble.js'
import { createSoundcloudApi, scArtwork } from './providers/soundcloud-search.js'
import {
  DISCOVER_SOURCES,
  DISCOVER_SOURCE_SET,
  acquireIdFor,
  browseRowToItem,
  buildLibraryMatcher,
  httpError,
  normText
} from './discover-feeds.js'
import { logger } from '#logger'

export function createSoundcloudDiscover({
  requireFetch,
  registerThumb,
  soundcloudSiteBase,
  soundcloudApiBase,
  fetchTimeoutMs,
  now
}) {
  const scApi = createSoundcloudApi({
    getFetch: requireFetch,
    siteBase: soundcloudSiteBase,
    apiBase: soundcloudApiBase,
    defaultTimeoutMs: fetchTimeoutMs
  })

  async function resolveSoundcloudCreator(info, fallbackName) {
    const resolved = await scApi.getJson(`/resolve?url=${encodeURIComponent(info.url)}`)
    const user = resolved?.kind === 'user' ? resolved : resolved?.user
    const uid = String(user?.id ?? '').trim()
    if (!uid) throw httpError('Could not resolve a SoundCloud artist from that link', 400)
    const permalink = String(user?.permalink || '').trim()
    const url =
      typeof user?.permalink_url === 'string' && /^https?:\/\//i.test(user.permalink_url)
        ? user.permalink_url
        : `${soundcloudSiteBase.replace(/\/+$/, '')}/${permalink || uid}`
    return {
      id: `soundcloud:${uid}`,
      source: 'soundcloud',
      handle: permalink ? `@${permalink}` : '',
      name: String(user?.username || user?.full_name || fallbackName || uid)
        .trim()
        .slice(0, 120),
      url,
      channelId: uid,
      avatarUrl: scArtwork(user?.avatar_url),
      followedAt: now()
    }
  }

  async function fetchSoundcloudItems(creator) {
    const data = await scApi.getJson(
      `/users/${encodeURIComponent(creator.channelId)}/tracks?limit=12`
    )
    let list = []
    if (Array.isArray(data?.collection)) list = data.collection
    else if (Array.isArray(data)) list = data
    const items = []
    for (const e of list) {
      const trackId = String(e?.id ?? '').trim()
      const url = typeof e?.permalink_url === 'string' ? e.permalink_url : ''
      if (!trackId || !/^https?:\/\//i.test(url)) continue
      const title = String(e?.title || trackId)
        .trim()
        .slice(0, 300)
      const artist = String(e?.user?.username || creator.name)
        .trim()
        .slice(0, 120)
      const durMs = Number(e?.duration ?? e?.full_duration)
      const pubMs = e?.created_at ? Date.parse(e.created_at) : NaN
      const rawArt = scArtwork(e?.artwork_url || e?.user?.avatar_url)
      items.push({
        id: `soundcloud:${trackId}`,
        source: 'soundcloud',
        kind: 'audio',
        itemId: trackId,
        title,
        creatorId: creator.id,
        creatorName: artist,
        creatorUrl: creator.url,
        url,
        thumbnail: rawArt ? registerThumb(rawArt) : '',
        duration: Number.isFinite(durMs) && durMs > 0 ? Math.round(durMs / 1000) : null,
        publishedAt: Number.isFinite(pubMs) ? pubMs : 0,
        acquireId: acquireIdFor('soundcloud', url),
        audioOnly: true,
        music: { title, artist },
        inLibrary: false
      })
    }
    return items
  }

  return { resolveSoundcloudCreator, fetchSoundcloudItems }
}

export function createDiscoverBrowse({
  fetchBytes,
  ubitInfo,
  getMirror,
  getEntries,
  getCreators,
  registerThumb,
  youtubeSiteBase,
  soundcloudSiteBase,
  rumbleSiteOrigin,
  odyseeApiBase
}) {
  return async function browse({ query = '', sources = DISCOVER_SOURCES, limit = 12 } = {}) {
    const q = String(query || '')
      .trim()
      .slice(0, 200)
    if (!q) throw httpError('query is required', 400)
    const picked = (Array.isArray(sources) ? sources : DISCOVER_SOURCES)
      .map((s) =>
        String(s || '')
          .trim()
          .toLowerCase()
      )
      .filter((s) => DISCOVER_SOURCE_SET.has(s))
    const activeSources = picked.length ? picked : DISCOVER_SOURCES
    const cap = Math.max(1, Math.min(20, Math.trunc(Number(limit)) || 12))
    const mirror = typeof getMirror === 'function' ? getMirror() : null
    const canMirror = Boolean(mirror && typeof mirror.searchSources === 'function')
    const useYtDirect = activeSources.includes('youtube') && typeof fetchBytes === 'function'
    const useRumbleDirect = activeSources.includes('rumble') && typeof ubitInfo === 'function'
    const mirrorSources = activeSources.filter(
      (s) =>
        s === 'soundcloud' ||
        (s === 'rumble' && !useRumbleDirect) ||
        (s === 'youtube' && !useYtDirect)
    )
    if (mirrorSources.length && activeSources.length === mirrorSources.length && !canMirror)
      throw httpError('Source search is not available on this device', 503)

    const errors = []
    const tasks = []
    const directCreators = []
    const recordErr = (source, err) => {
      errors.push({
        source,
        status: Number(err?.status) || 502,
        message: String(err?.message || err).slice(0, 200)
      })
      return []
    }
    const withMirrorFallback = (source, promise) =>
      promise.catch(async (err) => {
        if (canMirror) {
          try {
            const fb = await mirror.searchSources({ query: q, sources: [source], limit: cap })
            if (Array.isArray(fb?.results) && fb.results.length) return fb.results
          } catch (fbErr) {
            logger.debug(
              `discover browse ${source} mirror fallback failed:`,
              fbErr?.message || fbErr
            )
          }
        }
        return recordErr(source, err)
      })
    const addCreatorSearch = (label, promise) => {
      tasks.push(
        promise
          .then((list) => {
            directCreators.push(...list)
            return []
          })
          .catch((err) => {
            logger.debug(`discover creator search (${label}) failed:`, err?.message || err)
            return []
          })
      )
    }

    if (useYtDirect) {
      tasks.push(
        withMirrorFallback(
          'youtube',
          searchYoutubeInnerTube(q, fetchBytes, registerThumb, {
            limit: cap,
            apiBase: youtubeSiteBase
          }).then((r) => {
            if (Array.isArray(r?.creators)) directCreators.push(...r.creators)
            return Array.isArray(r?.items) ? r.items : []
          })
        )
      )
    }
    if (useRumbleDirect) {
      tasks.push(
        withMirrorFallback(
          'rumble',
          searchRumbleViaUbit({
            query: q,
            siteOrigin: rumbleSiteOrigin,
            ubitInfo,
            registerThumb,
            limit: cap
          })
        )
      )
      addCreatorSearch(
        'rumble',
        searchRumbleCreatorsViaUbit({
          query: q,
          siteOrigin: rumbleSiteOrigin,
          ubitInfo,
          fetchBytes,
          registerThumb
        })
      )
    }
    if (mirrorSources.length && canMirror) {
      tasks.push(
        mirror
          .searchSources({ query: q, sources: mirrorSources, limit: cap })
          .then((r) => {
            if (Array.isArray(r?.errors)) {
              errors.push(
                ...r.errors.map((e) =>
                  e?.source === 'rumble' && /403/.test(String(e?.message || ''))
                    ? { ...e, message: RUMBLE_CHALLENGE_ERROR }
                    : e
                )
              )
            }
            return Array.isArray(r?.results)
              ? r.results.filter((row) => DISCOVER_SOURCE_SET.has(row?.source) && row?.url)
              : []
          })
          .catch((err) => {
            errors.push({ source: 'mirror', message: String(err?.message || err).slice(0, 200) })
            return []
          })
      )
    }
    if (activeSources.includes('odysee') && typeof fetchBytes === 'function') {
      tasks.push(
        searchOdysee(q, fetchBytes, registerThumb, { limit: cap, apiBase: odyseeApiBase }).catch(
          (err) => recordErr('odysee', err)
        )
      )
      addCreatorSearch(
        'odysee',
        searchOdyseeCreators(q, fetchBytes, registerThumb, { limit: 6, apiBase: odyseeApiBase })
      )
    }
    if (activeSources.includes('peertube') && typeof fetchBytes === 'function') {
      tasks.push(
        searchPeertube(q, fetchBytes, registerThumb, { limit: cap }).catch((err) =>
          recordErr('peertube', err)
        )
      )
      addCreatorSearch(
        'peertube',
        searchPeertubeCreators(q, fetchBytes, registerThumb, { limit: 6 })
      )
    }

    const batches = await Promise.all(tasks)
    let entries = []
    if (typeof getEntries === 'function') {
      try {
        entries = await Promise.resolve(getEntries())
      } catch (err) {
        logger.debug('discover browse getEntries failed:', err?.message || err)
      }
    }
    const inLib = buildLibraryMatcher(entries)
    const creators = getCreators()
    const items = []
    const seenItems = new Set()
    const creatorMap = new Map()
    const seenCreatorNames = new Set()
    const followedUrls = new Set(creators.map((c) => c.url.toLowerCase()))
    const followedNames = new Set(creators.map((c) => `${c.source}:${normText(c.name)}`))
    for (const ch of directCreators) {
      const nameKey = `${ch.source}:${normText(ch.name)}`
      const dedupKey = ch.channelId ? `${ch.source}:${String(ch.channelId).toLowerCase()}` : nameKey
      if (!creatorMap.has(dedupKey)) {
        seenCreatorNames.add(nameKey)
        creatorMap.set(dedupKey, {
          ...ch,
          followed: followedUrls.has(ch.url.toLowerCase()) || followedNames.has(nameKey)
        })
      }
    }
    for (const batch of batches) {
      for (const row of batch) {
        const item =
          row.itemId && row.acquireId
            ? { ...row, inLibrary: inLib(row) }
            : browseRowToItem(row, inLib, soundcloudSiteBase)
        if (seenItems.has(item.id)) continue
        seenItems.add(item.id)
        items.push(item)
        const cKey = `${item.source}:${normText(item.creatorName)}`
        if (
          item.creatorUrl &&
          !seenCreatorNames.has(cKey) &&
          !['YouTube', 'Rumble', 'Odysee', 'PeerTube'].includes(item.creatorName)
        ) {
          seenCreatorNames.add(cKey)
          creatorMap.set(cKey, {
            id: item.creatorId,
            source: item.source,
            handle: '',
            name: item.creatorName,
            url: item.creatorUrl,
            channelId: '',
            avatar: item.thumbnail,
            followedAt: 0,
            followed: followedUrls.has(item.creatorUrl.toLowerCase()) || followedNames.has(cKey)
          })
        }
      }
    }
    return {
      query: q,
      sources: activeSources,
      creators: [...creatorMap.values()].slice(0, 24),
      items,
      errors
    }
  }
}
