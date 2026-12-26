// Multi-platform creator channel search helpers for Discover browse (Rumble, Odysee, PeerTube).
import { asText } from './discover-feeds.js'
import { normalizeCreatorAvatarUrl } from './discover-store.js'
import { BROWSER_UA } from './external/http-client.js'

const TIMEOUT_MS = 12_000
const ODYSEE_SEARCH_BASE = 'https://lighthouse.odysee.tv/search'
const ODYSEE_API_BASE = 'https://api.na-backend.odysee.com/api/v1/proxy'
const ODYSEE_SITE = 'https://odysee.com'
const SEPIA_CHANNEL_SEARCH_BASE = 'https://sepiasearch.org/api/v1/search/video-channels'

function safeJson(body) {
  try {
    return JSON.parse(asText(body))
  } catch {
    return null
  }
}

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

  // Run direct channel slug check, channel search, default video search, and most-viewed video search
  // in parallel. Rumble's default video search is dominated by daily clippers; sort=views surfaces
  // official creator channels (e.g. "Nicholas J. Fuentes" at /c/nickjfuentes for query "nick fuentes").
  const canUbit = typeof ubitInfo === 'function'
  const [chanInfo, directInfo, topVids, recentVids] = await Promise.all([
    canUbit
      ? ubitInfo(`${origin}/search/channel?q=${encodeURIComponent(query)}`, {
          timeoutMs: 7000
        }).catch(() => null)
      : null,
    canUbit && slug.length >= 3 && slug.length <= 48
      ? ubitInfo(`${origin}/c/${slug}`, { timeoutMs: 6000 }).catch(() => null)
      : null,
    canUbit
      ? ubitInfo(`${origin}/search/video?q=${encodeURIComponent(query)}&sort=views`, {
          timeoutMs: 10_000
        }).catch(() => null)
      : null,
    canUbit
      ? ubitInfo(`${origin}/search/video?q=${encodeURIComponent(query)}`, {
          timeoutMs: 10_000
        }).catch(() => null)
      : null
  ])

  const chanList = Array.isArray(chanInfo?.entries) ? chanInfo.entries : []
  for (const e of chanList.slice(0, limit)) {
    const cid = String(e?.id || '').trim()
    const url = String(e?.url || '').trim()
    if (!cid || !url) continue
    const eSlug = String(e?.author || '').trim() || cid.split('/')[1] || cid
    let handle = ''
    if (eSlug) handle = eSlug.startsWith('@') ? eSlug : `@${eSlug}`
    pushCreator({
      id: `rumble:${cid.toLowerCase()}`,
      source: 'rumble',
      handle,
      name: String(e?.title || eSlug)
        .trim()
        .slice(0, 120),
      url,
      channelId: cid,
      avatar: e?.thumbnail && registerThumb ? registerThumb(e.thumbnail) : '',
      avatarUrl: normalizeCreatorAvatarUrl(e?.thumbnail),
      subscriberText: String(e?.subscriberText || '').trim(),
      verified: e?.verified === true,
      followedAt: 0,
      followed: false
    })
  }

  const directEntries = Array.isArray(directInfo?.entries) ? directInfo.entries : []
  if (directEntries.length) {
    const display = String(directEntries[0]?.author || directInfo?.title || slug)
      .trim()
      .slice(0, 120)
    const rawThumb = directInfo?.thumbnail || directEntries[0]?.thumbnail || ''
    pushCreator({
      id: `rumble:c/${slug.toLowerCase()}`,
      source: 'rumble',
      handle: `@${slug}`,
      name: display,
      url: `${origin}/c/${slug}`,
      channelId: `c/${slug}`,
      avatar: rawThumb && registerThumb ? registerThumb(rawThumb) : '',
      avatarUrl: normalizeCreatorAvatarUrl(rawThumb),
      subscriberText: '',
      verified: false,
      followedAt: 0,
      followed: false
    })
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
        const r = await fetchBytes(oeUrl, {
          timeoutMs: 7000,
          maxBytes: 128 * 1024,
          headers: {
            accept: 'application/json',
            'user-agent': BROWSER_UA
          }
        }).catch(() => null)
        if (r && r.status >= 200 && r.status < 300) {
          const oe = safeJson(r.body)
          const m = /^https?:\/\/(?:www\.|m\.)?rumble\.com\/(c|user)\/([^/?#]+)/i.exec(
            String(oe?.author_url || '').trim()
          )
          if (m) {
            const kind = m[1].toLowerCase(),
              s = m[2],
              cid = `${kind}/${s}`
            const thumb = e.thumbnail || oe?.thumbnail_url || ''
            return {
              id: `rumble:${cid.toLowerCase()}`,
              source: 'rumble',
              handle: `@${s}`,
              name: String(oe?.author_name || e.author || s)
                .trim()
                .slice(0, 120),
              url: `${origin}/${cid}`,
              channelId: cid,
              avatar: thumb && registerThumb ? registerThumb(thumb) : '',
              avatarUrl: normalizeCreatorAvatarUrl(thumb),
              subscriberText: '',
              verified: false,
              followedAt: 0,
              followed: false
            }
          }
        }
      }
      if (canUbit) {
        const authorSlug = String(e.author || '').replace(/[^A-Za-z0-9_-]+/g, '')
        if (authorSlug.length >= 3 && authorSlug.length <= 48) {
          const chUrl = `${origin}/c/${authorSlug}`
          const probe = await ubitInfo(chUrl, { timeoutMs: 5000 }).catch(() => null)
          if (Array.isArray(probe?.entries) && probe.entries.length) {
            const thumb = probe.thumbnail || e.thumbnail || ''
            return {
              id: `rumble:c/${authorSlug.toLowerCase()}`,
              source: 'rumble',
              handle: `@${authorSlug}`,
              name: String(probe.entries[0]?.author || e.author || authorSlug)
                .trim()
                .slice(0, 120),
              url: chUrl,
              channelId: `c/${authorSlug}`,
              avatar: thumb && registerThumb ? registerThumb(thumb) : '',
              avatarUrl: normalizeCreatorAvatarUrl(thumb),
              subscriberText: '',
              verified: false,
              followedAt: 0,
              followed: false
            }
          }
        }
      }
      return null
    }

    const resolved = await Promise.all(sample.map(resolveViaOembed))
    for (const c of resolved) if (c && out.length < limit) pushCreator(c)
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
  const res = await fetchBytes(url, {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 512 * 1024,
    headers: { accept: 'application/json' }
  })
  if (res.status < 200 || res.status >= 300)
    throw Object.assign(new Error(`Odysee channel search answered ${res.status}`), { status: 502 })
  const hits = safeJson(res.body)
  if (!Array.isArray(hits) || !hits.length) return []
  const uris = hits.filter((h) => h?.name && h?.claimId).map((h) => `lbry://${h.name}#${h.claimId}`)
  if (!uris.length) return []
  const rpcRes = await fetchBytes(apiBase, {
    method: 'POST',
    timeoutMs: TIMEOUT_MS,
    maxBytes: 2 * 1024 * 1024,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resolve', params: { urls: uris } })
  })
  if (rpcRes.status < 200 || rpcRes.status >= 300) return []
  const resolved = safeJson(rpcRes.body)?.result || {}
  const creators = []
  const seen = new Set()
  for (const uri of uris) {
    const ch = resolved?.[uri]
    const claimId = String(ch?.claim_id || '').trim()
    if (!claimId || seen.has(claimId)) continue
    seen.add(claimId)
    const handle = String(ch?.name || '').trim()
    const val = ch?.value || {}
    const display = String(val.title || handle || claimId)
      .trim()
      .slice(0, 120)
    const rawAvatar = String(val.thumbnail?.url || '').trim()
    const cleanHandle = !handle || handle.startsWith('@') ? handle : `@${handle}`
    const urlSeg = handle ? `${encodeURIComponent(handle)}:${claimId}` : claimId
    creators.push({
      id: `odysee:${claimId}`,
      source: 'odysee',
      handle: cleanHandle,
      name: display,
      url: `${ODYSEE_SITE}/${urlSeg}`,
      channelId: claimId,
      avatar: rawAvatar && registerThumb ? registerThumb(rawAvatar) : '',
      avatarUrl: normalizeCreatorAvatarUrl(rawAvatar),
      subscriberText: '',
      verified: false,
      followedAt: 0,
      followed: false
    })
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
  const res = await fetchBytes(url, {
    timeoutMs: TIMEOUT_MS,
    maxBytes: 1024 * 1024,
    headers: { accept: 'application/json' }
  })
  if (res.status < 200 || res.status >= 300)
    throw Object.assign(new Error(`PeerTube channel search answered ${res.status}`), {
      status: 502
    })
  const data = safeJson(res.body)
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
    const display = String(ch?.displayName || nameSlug)
      .trim()
      .slice(0, 120)
    const rawAvatar = String(ch?.avatar?.url || ch?.avatars?.[0]?.url || '').trim()
    const followers = Number(ch?.followersCount) || 0
    creators.push({
      id: `peertube:${cid}`,
      source: 'peertube',
      handle: `@${nameSlug}@${host}`,
      name: display,
      url: chUrl,
      channelId: cid,
      avatar: rawAvatar && registerThumb ? registerThumb(rawAvatar) : '',
      avatarUrl: normalizeCreatorAvatarUrl(rawAvatar),
      subscriberText: followers > 0 ? `${followers} followers` : '',
      verified: false,
      followedAt: 0,
      followed: false
    })
  }
  return creators
}
