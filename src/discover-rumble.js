// Rumble ubit listing, channel, search, and watch-enrichment helpers shared by discover.js and discover-video.js.
import b4a from 'b4a'
import { parseRumbleSearchHtml } from './providers/rumble-search.js'
import { RUMBLE_CHALLENGE_ERROR, isCloudflareChallenge } from './discover-channels.js'
import { acquireIdFor, asText, metaContent, parseRssItems } from './discover-feeds.js'

export function parseRumbleChannelUrl(rawUrl, siteOrigin = 'https://rumble.com') {
  const m = /^https?:\/\/(?:www\.|m\.)?rumble\.com\/(c|user)\/([^/?#]+)/i.exec(
    String(rawUrl || '').trim()
  )
  if (!m) return null
  const kind = m[1].toLowerCase()
  const slug = m[2]
  const origin = siteOrigin.replace(/\/+$/, '')
  return {
    kind,
    slug,
    url: `${origin}/${kind}/${slug}`,
    id: `rumble:${kind}/${slug.toLowerCase()}`,
    channelId: `${kind}/${slug}`
  }
}

export function mapRumbleUbitEntry(
  entry,
  { creatorId = '', creatorName = 'Rumble', creatorUrl = '', registerThumb }
) {
  const itemId = String(entry?.id || '')
    .trim()
    .toLowerCase()
  const url = String(entry?.url || '').trim()
  if (!itemId || !url) return null
  return {
    id: `rumble:${itemId}`,
    source: 'rumble',
    kind: 'video',
    itemId,
    title: String(entry.title || itemId).slice(0, 300),
    creatorId,
    creatorName: String(entry.author || creatorName).slice(0, 120),
    creatorUrl,
    url,
    thumbnail: entry.thumbnail ? registerThumb(entry.thumbnail) : '',
    duration: Number(entry.duration) > 0 ? Math.round(Number(entry.duration)) : null,
    publishedAt: entry.uploadDate ? Date.parse(entry.uploadDate) || 0 : 0,
    acquireId: acquireIdFor('rumble', url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }
}

export async function resolveRumbleNameViaUbit(canonical, ubitInfo) {
  if (typeof ubitInfo !== 'function') return { name: '', avatarUrl: '' }
  const info = await ubitInfo(canonical, { timeoutMs: 8000 }).catch(() => null)
  const rawTitle = String(info?.title || '').trim()
  const firstAuthor =
    Array.isArray(info?.entries) && info.entries[0]?.author
      ? String(info.entries[0].author).trim()
      : ''
  let name = ''
  if (firstAuthor) {
    name = firstAuthor.slice(0, 120)
  } else if (rawTitle && !/^rumble (channel|search)$/i.test(rawTitle)) {
    name = rawTitle.slice(0, 120)
  }
  const avatarUrl =
    typeof info?.thumbnail === 'string' && /^https?:\/\//i.test(info.thumbnail)
      ? info.thumbnail
      : ''
  return { name, avatarUrl }
}

export async function fetchRumbleChannelViaUbit(creator, ubitInfo, registerThumb, timeoutMs) {
  if (typeof ubitInfo !== 'function') return null
  const info = await ubitInfo(creator.url, { timeoutMs }).catch(() => null)
  const list = Array.isArray(info?.entries) ? info.entries : []
  if (!list.length) return null
  const items = list
    .slice(0, 30)
    .map((e) =>
      mapRumbleUbitEntry(e, {
        creatorId: creator.id,
        creatorName: creator.name,
        creatorUrl: creator.url,
        registerThumb
      })
    )
    .filter(Boolean)
  return items.length ? items : null
}

export async function resolveRumbleCreatorRecord({
  info,
  fallbackName,
  siteOrigin,
  ubitInfo,
  fetchBytes,
  headers,
  now
}) {
  const m = /^\/(c|user)\/([^/?#]+)/i.exec(info.parsed?.pathname || '')
  if (!m)
    throw Object.assign(
      new Error('Use a Rumble channel link like https://rumble.com/c/<channel>'),
      { status: 400 }
    )
  const kind = m[1].toLowerCase()
  const slug = m[2]
  const canonical = `${siteOrigin.replace(/\/+$/, '')}/${kind}/${slug}`
  let name = fallbackName || slug
  let avatarUrl = ''
  const ubitRes = await resolveRumbleNameViaUbit(canonical, ubitInfo)
  let named = Boolean(fallbackName)
  if (!named && ubitRes.name) {
    name = ubitRes.name
    named = true
  }
  if (ubitRes.avatarUrl) avatarUrl = ubitRes.avatarUrl
  if (typeof fetchBytes === 'function') {
    const res = await fetchBytes(canonical, {
      timeoutMs: 8000,
      maxBytes: 2 * 1024 * 1024,
      headers
    }).catch(() => null)
    if (res && res.status >= 200 && res.status < 300) {
      const html = asText(res.body)
      const og = metaContent(html, 'og:title')
      if (og && !named) name = og.replace(/\s*-\s*Rumble$/i, '').trim() || name
      avatarUrl = metaContent(html, 'og:image') || avatarUrl
    }
  }
  return {
    id: `rumble:${kind}/${slug.toLowerCase()}`,
    source: 'rumble',
    handle: slug,
    name: name.slice(0, 120),
    url: canonical,
    channelId: `${kind}/${slug}`,
    avatarUrl,
    followedAt: now()
  }
}

export async function fetchRumbleCreatorItems({
  creator,
  ubitInfo,
  fetchBytes,
  registerThumb,
  timeoutMs,
  headers,
  siteOrigin
}) {
  const ubitItems = await fetchRumbleChannelViaUbit(creator, ubitInfo, registerThumb, timeoutMs)
  if (ubitItems) return ubitItems
  const res = await fetchBytes(creator.url, { timeoutMs, maxBytes: 2 * 1024 * 1024, headers })
  if (isCloudflareChallenge(res)) throw new Error(RUMBLE_CHALLENGE_ERROR)
  if (res.status < 200 || res.status >= 300) throw new Error(`Rumble answered ${res.status}`)
  const body = asText(res.body)
  if (/^\s*<\?xml|^\s*<rss\b/i.test(body)) return parseRssItems(body, creator, registerThumb)
  const thumbs = new Map()
  const rows = parseRumbleSearchHtml(body, { limit: 15, siteOrigin, thumbUrls: thumbs })
  return rows.map((row) => ({
    id: `rumble:${row.rumbleId}`,
    source: 'rumble',
    kind: 'video',
    itemId: row.rumbleId,
    title: row.title,
    creatorId: creator.id,
    creatorName: row.channel || creator.name,
    creatorUrl: creator.url,
    url: row.url,
    thumbnail: thumbs.has(row.rumbleId) ? registerThumb(thumbs.get(row.rumbleId)) : '',
    duration: row.length ?? null,
    publishedAt: 0,
    acquireId: acquireIdFor('rumble', row.url),
    audioOnly: false,
    music: null,
    inLibrary: false
  }))
}

export async function searchRumbleViaUbit({ query, siteOrigin, ubitInfo, registerThumb, limit }) {
  const searchUrl = `${siteOrigin.replace(/\/+$/, '')}/search/video?q=${encodeURIComponent(query)}`
  const info = await ubitInfo(searchUrl, { timeoutMs: 15_000 })
  const list = Array.isArray(info?.entries) ? info.entries : []
  return list
    .slice(0, limit)
    .map((e) => mapRumbleUbitEntry(e, { registerThumb }))
    .filter(Boolean)
}

export async function enrichRumbleWatch({
  rawUrl,
  webpageUrl,
  itemId,
  baseAuthor,
  siteOrigin,
  fetchBytes,
  ubitInfo,
  registerThumb,
  isFollowed,
  inLib
}) {
  let creator = {
    id: '',
    source: 'rumble',
    name: baseAuthor,
    handle: '',
    url: '',
    channelId: '',
    avatar: '',
    subscriberText: '',
    followed: false
  }
  const related = []
  if (typeof fetchBytes === 'function') {
    const oeUrl = `${siteOrigin.replace(/\/+$/, '')}/api/Media/oembed.json?url=${encodeURIComponent(rawUrl)}`
    const oeRes = await fetchBytes(oeUrl, {
      timeoutMs: 4000,
      maxBytes: 256 * 1024,
      headers: { accept: 'application/json' }
    }).catch(() => null)
    if (oeRes && oeRes.status >= 200 && oeRes.status < 300) {
      let oe = null
      try {
        oe = JSON.parse(b4a.toString(oeRes.body, 'utf8'))
      } catch (err) {
        void err
      }
      if (oe?.author_name && /^rumble$/i.test(creator.name))
        creator.name = String(oe.author_name).trim().slice(0, 120) || creator.name
      const ch = parseRumbleChannelUrl(oe?.author_url, siteOrigin)
      if (ch) {
        creator = {
          ...creator,
          id: ch.id,
          handle: ch.slug,
          url: ch.url,
          channelId: ch.channelId,
          followed: isFollowed('rumble', ch.url, ch.id)
        }
      }
    }
  }
  if (creator.url && typeof ubitInfo === 'function') {
    const chInfo = await ubitInfo(creator.url, { timeoutMs: 6000 }).catch(() => null)
    const list = Array.isArray(chInfo?.entries) ? chInfo.entries : []
    const curLow = String(itemId || '').toLowerCase()
    const rawBase = String(rawUrl || '')
      .split(/[?#]/)[0]
      .toLowerCase()
    const webBase = String(webpageUrl || '')
      .split(/[?#]/)[0]
      .toLowerCase()
    for (const e of list) {
      if (related.length >= 12) break
      const mapped = mapRumbleUbitEntry(e, {
        creatorId: creator.id,
        creatorName: creator.name,
        creatorUrl: creator.url,
        registerThumb
      })
      if (!mapped || mapped.itemId === curLow) continue
      const relBase = mapped.url.split(/[?#]/)[0].toLowerCase()
      if (
        relBase === rawBase ||
        relBase === webBase ||
        rawBase.includes(`/${mapped.itemId}-`) ||
        rawBase.endsWith(`/${mapped.itemId}.html`)
      )
        continue
      related.push({
        ...mapped,
        inLibrary: inLib({ acquireId: mapped.acquireId, title: mapped.title })
      })
    }
  }
  return { creator, related }
}
