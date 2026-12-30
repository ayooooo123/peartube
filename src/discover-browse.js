import { RUMBLE_CHALLENGE_ERROR, searchYoutubeInnerTube } from './discover-channels.js'
import { searchOdysee, searchPeertube } from './discover-platforms.js'
import {
  searchOdyseeCreators,
  searchPeertubeCreators,
  searchRumbleCreatorsViaUbit
} from './discover-creators.js'
import { searchRumbleViaUbit } from './discover-rumble.js'
import {
  DISCOVER_SOURCES,
  DISCOVER_SOURCE_SET,
  acquireIdFor,
  asText,
  browseRowToItem,
  buildLibraryMatcher,
  extractClientId,
  extractScScripts,
  normText,
  scArtwork
} from './discover-feeds.js'

export function createSoundcloudDiscover({
  requireFetch,
  registerThumb,
  soundcloudSiteBase,
  soundcloudApiBase,
  fetchTimeoutMs,
  now
}) {
  let scClientId = null

  async function ensureScClientId(forceRefresh = false) {
    if (scClientId && !forceRefresh) return scClientId
    const fetch = requireFetch()
    const res = await fetch(soundcloudSiteBase, {
      timeoutMs: fetchTimeoutMs,
      maxBytes: 4 * 1024 * 1024,
      headers: { accept: 'text/html' }
    })
    if (res.status < 200 || res.status >= 300)
      throw Object.assign(new Error(`SoundCloud homepage answered ${res.status}`), { status: 502 })
    const html = asText(res.body)
    const inline = extractClientId(html)
    if (inline) {
      scClientId = inline
      return inline
    }
    for (const src of extractScScripts(html, soundcloudSiteBase).slice(-8).reverse()) {
      try {
        const sRes = await fetch(src, { timeoutMs: fetchTimeoutMs, maxBytes: 6 * 1024 * 1024 })
        if (sRes.status !== 200) continue
        const found = extractClientId(asText(sRes.body))
        if (found) {
          scClientId = found
          return found
        }
      } catch {
        continue
      }
    }
    throw Object.assign(new Error('Could not find a SoundCloud client_id'), { status: 502 })
  }

  async function scApiGet(pathAndQuery) {
    const fetch = requireFetch()
    const base = soundcloudApiBase.replace(/\/+$/, '')
    for (let attempt = 0; attempt < 2; attempt++) {
      const cid = await ensureScClientId(attempt > 0)
      const sep = pathAndQuery.includes('?') ? '&' : '?'
      const url = `${base}${pathAndQuery}${sep}client_id=${encodeURIComponent(cid)}`
      const res = await fetch(url, {
        timeoutMs: fetchTimeoutMs,
        maxBytes: 2 * 1024 * 1024,
        headers: { accept: 'application/json' }
      })
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        scClientId = null
        continue
      }
      if (res.status < 200 || res.status >= 300)
        throw Object.assign(new Error(`SoundCloud answered ${res.status}`), { status: 502 })
      try {
        return JSON.parse(asText(res.body))
      } catch {
        throw Object.assign(new Error('SoundCloud returned invalid JSON'), { status: 502 })
      }
    }
    throw Object.assign(new Error('SoundCloud authorization failed'), { status: 502 })
  }

  async function resolveSoundcloudCreator(info, fallbackName) {
    const resolved = await scApiGet(`/resolve?url=${encodeURIComponent(info.url)}`)
    const user = resolved?.kind === 'user' ? resolved : resolved?.user
    const uid = String(user?.id ?? '').trim()
    if (!uid)
      throw Object.assign(new Error('Could not resolve a SoundCloud artist from that link'), {
        status: 400
      })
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
    const data = await scApiGet(`/users/${encodeURIComponent(creator.channelId)}/tracks?limit=12`)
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

// Odysee and PeerTube answer in 0.6 to 1.5 s on a good line. A slow line stretches every site alike and Odysee needs
// two requests in a row where the fastest site needs one, so the time allowed also grows with the first site's time.
const LATE_SITE_MIN_MS = 3_000
const LATE_SITE_FACTOR = 2

// Resolves when every task is done, or when only `mayBeLate` tasks are left and their time after the first rows is up.
// Each finished task keeps its rows in `task.rows`. The promises must not reject.
async function waitForSites(tasks) {
  const startedAt = Date.now()
  let timer = null
  let timeUp
  const lateTime = new Promise((resolve) => {
    timeUp = resolve
  })
  for (const task of tasks) {
    task.done = task.promise.then((rows) => {
      task.rows = rows
      if (!rows.length || timer) return
      const allowed = Math.max(LATE_SITE_MIN_MS, LATE_SITE_FACTOR * (Date.now() - startedAt))
      timer = setTimeout(timeUp, allowed)
    })
  }
  await Promise.race([
    Promise.all(tasks.map((task) => task.done)),
    Promise.all([lateTime, ...tasks.filter((task) => !task.mayBeLate).map((task) => task.done)])
  ])
  clearTimeout(timer)
  return Date.now() - startedAt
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
    if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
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
    const useYtDirect = activeSources.includes('youtube') && typeof fetchBytes === 'function'
    const useRumbleDirect = activeSources.includes('rumble') && typeof ubitInfo === 'function'
    const mirrorSources = activeSources.filter(
      (s) =>
        s === 'soundcloud' ||
        (s === 'rumble' && !useRumbleDirect) ||
        (s === 'youtube' && !useYtDirect)
    )
    if (
      mirrorSources.length &&
      activeSources.length === mirrorSources.length &&
      (!mirror || typeof mirror.searchSources !== 'function')
    ) {
      throw Object.assign(new Error('Source search is not available on this device'), {
        status: 503
      })
    }
    const errors = []
    const tasks = []
    const lateTasks = []
    const directCreators = []
    if (useYtDirect) {
      tasks.push(
        searchYoutubeInnerTube(q, fetchBytes, registerThumb, {
          limit: cap,
          apiBase: youtubeSiteBase
        })
          .then((r) => {
            if (Array.isArray(r?.creators)) directCreators.push(...r.creators)
            return Array.isArray(r?.items) ? r.items : []
          })
          .catch(async (err) => {
            if (mirror && typeof mirror.searchSources === 'function') {
              const fb = await mirror
                .searchSources({ query: q, sources: ['youtube'], limit: cap })
                .catch(() => null)
              if (Array.isArray(fb?.results) && fb.results.length) return fb.results
            }
            errors.push({
              source: 'youtube',
              status: Number(err?.status) || 502,
              message: String(err?.message || err).slice(0, 200)
            })
            return []
          })
      )
    }
    if (useRumbleDirect) {
      tasks.push(
        searchRumbleViaUbit({
          query: q,
          siteOrigin: rumbleSiteOrigin,
          ubitInfo,
          registerThumb,
          limit: cap
        }).catch(async (err) => {
          if (mirror && typeof mirror.searchSources === 'function') {
            const fb = await mirror
              .searchSources({ query: q, sources: ['rumble'], limit: cap })
              .catch(() => null)
            if (Array.isArray(fb?.results) && fb.results.length) return fb.results
          }
          errors.push({
            source: 'rumble',
            status: Number(err?.status) || 502,
            message: String(err?.message || err).slice(0, 200)
          })
          return []
        })
      )
      tasks.push(
        searchRumbleCreatorsViaUbit({
          query: q,
          siteOrigin: rumbleSiteOrigin,
          ubitInfo,
          fetchBytes,
          registerThumb
        })
          .then((list) => {
            directCreators.push(...list)
            return []
          })
          .catch(() => [])
      )
    }
    if (mirrorSources.length && mirror && typeof mirror.searchSources === 'function') {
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
      lateTasks.push({
        source: 'odysee',
        promise: searchOdysee(q, fetchBytes, registerThumb, {
          limit: cap,
          apiBase: odyseeApiBase
        }).catch((err) => {
          errors.push({
            source: 'odysee',
            status: Number(err?.status) || 502,
            message: String(err?.message || err).slice(0, 200)
          })
          return []
        })
      })
      lateTasks.push({
        promise: searchOdyseeCreators(q, fetchBytes, registerThumb, {
          limit: 6,
          apiBase: odyseeApiBase
        })
          .then((list) => {
            directCreators.push(...list)
            return []
          })
          .catch(() => [])
      })
    }
    if (activeSources.includes('peertube') && typeof fetchBytes === 'function') {
      lateTasks.push({
        source: 'peertube',
        promise: searchPeertube(q, fetchBytes, registerThumb, { limit: cap }).catch((err) => {
          errors.push({
            source: 'peertube',
            status: Number(err?.status) || 502,
            message: String(err?.message || err).slice(0, 200)
          })
          return []
        })
      })
      lateTasks.push({
        promise: searchPeertubeCreators(q, fetchBytes, registerThumb, { limit: 6 })
          .then((list) => {
            directCreators.push(...list)
            return []
          })
          .catch(() => [])
      })
    }
    const sites = [
      ...tasks.map((promise) => ({ promise })),
      ...lateTasks.map((task) => ({ ...task, mayBeLate: true }))
    ]
    const waitedMs = await waitForSites(sites)
    const entries =
      typeof getEntries === 'function' ? await Promise.resolve(getEntries()).catch(() => []) : []
    // No await from here on: a late site still runs until its own time limit and may add to `errors` afterwards.
    const batches = sites.map((site) => site.rows || [])
    const lateErrors = sites
      .filter((site) => site.source && !site.rows)
      .map((site) => ({
        source: site.source,
        status: 504,
        message: `No answer in ${Math.round(waitedMs / 1000)} s`
      }))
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
      errors: [...errors, ...lateErrors]
    }
  }
}
