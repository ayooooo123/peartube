import { safeJson } from './discover-feeds.js'
import { fetchJsonOk, odyseeRpc } from './discover-platforms.js'
import { parseRumbleChannelUrl } from './discover-rumble.js'
import { BROWSER_UA } from './external/http-client.js'
import { logger } from '#logger'

const TIMEOUT_MS = 12_000
const ODYSEE_SEARCH_BASE = 'https://lighthouse.odysee.tv/search'
const ODYSEE_API_BASE = 'https://api.na-backend.odysee.com/api/v1/proxy'
const ODYSEE_SITE = 'https://odysee.com'
const SEPIA_CHANNEL_SEARCH_BASE = 'https://sepiasearch.org/api/v1/search/video-channels'

function authorMatchScore(author, queryTokens) {
  const low = String(author || '').toLowerCase()
  if (!low || !queryTokens.length) return 0
  const compact = low.replace(/[^a-z0-9]+/g, '')
  let score = 0
  for (const tok of queryTokens) {
    if (low.includes(tok) || compact.includes(tok)) score += 3
    else if (tok.length >= 3 && compact.includes(tok.slice(0, 3))) score += 1
  }
  if (/\b(?:updates?|clips?|archive|highlights?|fan|reupload)\b/i.test(low)) score -= 2
  return score
}

function makeCreator({
  source,
  id,
  handle,
  name,
  url,
  channelId,
  rawAvatar,
  registerThumb,
  subscriberText = '',
  verified = false
}) {
  return {
    id,
    source,
    handle,
    name: String(name || '')
      .trim()
      .slice(0, 120),
    url,
    channelId,
    avatar: rawAvatar && registerThumb ? registerThumb(rawAvatar) : '',
    subscriberText,
    verified,
    followedAt: 0,
    followed: false
  }
}

async function tryOpt(promise, label) {
  try {
    return await promise
  } catch (err) {
    logger.debug(`${label} skipped:`, err?.message || err)
    return null
  }
}

export async function searchRumbleCreatorsViaUbit({
  query,
  siteOrigin,
  ubitInfo,
  fetchBytes = null,
  registerThumb,
  limit = 8
}) {
  const origin = String(siteOrigin || 'https://rumble.com').replace(/\/+$/, '')
  const clean = String(query || '')
    .trim()
    .replace(/^@+/, '')
  const slug = clean.replace(/[^A-Za-z0-9_-]+/g, '')
  const queryTokens = clean
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2)
  const out = []
  const seen = new Set()
  const pushCreator = (c) => {
    if (!c?.id || seen.has(c.id)) return
    seen.add(c.id)
    out.push(c)
  }

  const canUbit = typeof ubitInfo === 'function'
  const [chanInfo, directInfo, topVids, recentVids] = await Promise.all([
    canUbit
      ? tryOpt(
          ubitInfo(`${origin}/search/channel?q=${encodeURIComponent(query)}`, { timeoutMs: 7000 }),
          'rumble chan search'
        )
      : null,
    canUbit && slug.length >= 3 && slug.length <= 48
      ? tryOpt(ubitInfo(`${origin}/c/${slug}`, { timeoutMs: 6000 }), 'rumble direct slug')
      : null,
    canUbit
      ? tryOpt(
          ubitInfo(`${origin}/search/video?q=${encodeURIComponent(query)}&sort=views`, {
            timeoutMs: 10_000
          }),
          'rumble top vids'
        )
      : null,
    canUbit
      ? tryOpt(
          ubitInfo(`${origin}/search/video?q=${encodeURIComponent(query)}`, { timeoutMs: 10_000 }),
          'rumble recent vids'
        )
      : null
  ])

  for (const e of (Array.isArray(chanInfo?.entries) ? chanInfo.entries : []).slice(0, limit)) {
    const cid = String(e?.id || '').trim()
    const url = String(e?.url || '').trim()
    if (!cid || !url) continue
    const eSlug = String(e?.author || '').trim() || cid.split('/')[1] || cid
    let handle = ''
    if (eSlug) handle = eSlug.startsWith('@') ? eSlug : `@${eSlug}`
    pushCreator(
      makeCreator({
        source: 'rumble',
        id: `rumble:${cid.toLowerCase()}`,
        handle,
        name: e?.title || eSlug,
        url,
        channelId: cid,
        rawAvatar: e?.thumbnail || '',
        registerThumb,
        subscriberText: String(e?.subscriberText || '').trim(),
        verified: e?.verified === true
      })
    )
  }

  const directEntries = Array.isArray(directInfo?.entries) ? directInfo.entries : []
  if (directEntries.length) {
    pushCreator(
      makeCreator({
        source: 'rumble',
        id: `rumble:c/${slug.toLowerCase()}`,
        handle: `@${slug}`,
        name: directEntries[0]?.author || directInfo?.title || slug,
        url: `${origin}/c/${slug}`,
        channelId: `c/${slug}`,
        rawAvatar: directInfo?.thumbnail || directEntries[0]?.thumbnail || '',
        registerThumb
      })
    )
  }

  if (out.length < limit) {
    const combinedEntries = [
      ...(Array.isArray(topVids?.entries) ? topVids.entries : []),
      ...(Array.isArray(recentVids?.entries) ? recentVids.entries : [])
    ]
    const byAuthor = new Map()
    for (const e of combinedEntries) {
      const a = String(e?.author || '').trim()
      const aKey = a.toLowerCase()
      if (!e?.url || !aKey || byAuthor.has(aKey)) continue
      byAuthor.set(aKey, { entry: e, score: authorMatchScore(a, queryTokens) })
    }
    const sample = [...byAuthor.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map((x) => x.entry)

    const resolveViaOembed = async (e) => {
      if (typeof fetchBytes === 'function') {
        const oeUrl = `${origin}/api/Media/oembed.json?url=${encodeURIComponent(e.url)}`
        const r = await tryOpt(
          fetchBytes(oeUrl, {
            timeoutMs: 7000,
            maxBytes: 128 * 1024,
            headers: { accept: 'application/json', 'user-agent': BROWSER_UA }
          }),
          'rumble oembed'
        )
        if (r && r.status >= 200 && r.status < 300) {
          const oe = safeJson(r.body)
          const ch = parseRumbleChannelUrl(oe?.author_url, origin)
          if (ch) {
            return makeCreator({
              source: 'rumble',
              id: ch.id,
              handle: `@${ch.slug}`,
              name: oe?.author_name || e.author || ch.slug,
              url: ch.url,
              channelId: ch.channelId,
              rawAvatar: e.thumbnail || oe?.thumbnail_url || '',
              registerThumb
            })
          }
        }
      }
      if (canUbit) {
        const authorSlug = String(e.author || '').replace(/[^A-Za-z0-9_-]+/g, '')
        if (authorSlug.length >= 3 && authorSlug.length <= 48) {
          const chUrl = `${origin}/c/${authorSlug}`
          const probe = await tryOpt(ubitInfo(chUrl, { timeoutMs: 5000 }), 'rumble author probe')
          if (Array.isArray(probe?.entries) && probe.entries.length) {
            return makeCreator({
              source: 'rumble',
              id: `rumble:c/${authorSlug.toLowerCase()}`,
              handle: `@${authorSlug}`,
              name: probe.entries[0]?.author || e.author || authorSlug,
              url: chUrl,
              channelId: `c/${authorSlug}`,
              rawAvatar: probe.thumbnail || e.thumbnail || '',
              registerThumb
            })
          }
        }
      }
      return null
    }

    for (const c of await Promise.all(sample.map(resolveViaOembed))) {
      if (c && out.length < limit) pushCreator(c)
    }
  }
  return out
}

export async function searchOdyseeCreators(
  query,
  fetchBytes,
  registerThumb,
  { limit = 6, searchBase = ODYSEE_SEARCH_BASE, apiBase = ODYSEE_API_BASE } = {}
) {
  const url = `${searchBase}?s=${encodeURIComponent(query)}&size=${Math.min(10, Math.max(1, limit))}&from=0&claimType=channel`
  const hits = await fetchJsonOk(fetchBytes, url, 'Odysee channel search', {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 512 * 1024
  })
  if (!Array.isArray(hits) || !hits.length) return []
  const uris = hits.filter((h) => h?.name && h?.claimId).map((h) => `lbry://${h.name}#${h.claimId}`)
  if (!uris.length) return []
  const resolved =
    (await tryOpt(odyseeRpc('resolve', { urls: uris }, fetchBytes, apiBase), 'odysee resolve')) ||
    {}
  const creators = []
  const seen = new Set()
  for (const uri of uris) {
    const ch = resolved?.[uri]
    const claimId = String(ch?.claim_id || '').trim()
    if (!claimId || seen.has(claimId)) continue
    seen.add(claimId)
    const handle = String(ch?.name || '').trim()
    const val = ch?.value || {}
    const urlSeg = handle ? `${encodeURIComponent(handle)}:${claimId}` : claimId
    creators.push(
      makeCreator({
        source: 'odysee',
        id: `odysee:${claimId}`,
        handle: !handle || handle.startsWith('@') ? handle : `@${handle}`,
        name: val.title || handle || claimId,
        url: `${ODYSEE_SITE}/${urlSeg}`,
        channelId: claimId,
        rawAvatar: String(val.thumbnail?.url || '').trim(),
        registerThumb
      })
    )
  }
  return creators
}

export async function searchPeertubeCreators(
  query,
  fetchBytes,
  registerThumb,
  { limit = 6, searchBase = SEPIA_CHANNEL_SEARCH_BASE } = {}
) {
  const url = `${searchBase}?search=${encodeURIComponent(query)}&count=${Math.min(10, Math.max(1, limit))}&sort=-match`
  const data = await fetchJsonOk(fetchBytes, url, 'PeerTube channel search', {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 1024 * 1024
  })
  const rows = Array.isArray(data?.data) ? data.data : []
  const creators = []
  const seen = new Set()
  for (const ch of rows) {
    const nameSlug = String(ch?.name || '').trim()
    const host = String(ch?.host || '')
      .trim()
      .toLowerCase()
    const chUrl = String(ch?.url || '').trim()
    if (!nameSlug || !host || !chUrl) continue
    const cid = `${host}/${nameSlug}`
    if (seen.has(cid.toLowerCase())) continue
    seen.add(cid.toLowerCase())
    const followers = Number(ch?.followersCount) || 0
    creators.push(
      makeCreator({
        source: 'peertube',
        id: `peertube:${cid}`,
        handle: `@${nameSlug}@${host}`,
        name: ch?.displayName || nameSlug,
        url: chUrl,
        channelId: cid,
        rawAvatar: String(ch?.avatar?.url || ch?.avatars?.[0]?.url || '').trim(),
        registerThumb,
        subscriberText: followers > 0 ? `${followers} followers` : ''
      })
    )
  }
  return creators
}
