// Multi-platform creator channel search helpers for Discover browse (Rumble, Odysee, PeerTube).
import { asText } from './discover-feeds.js'

const TIMEOUT_MS = 12_000
const ODYSEE_SEARCH_BASE = 'https://lighthouse.odysee.tv/search'
const ODYSEE_API_BASE = 'https://api.na-backend.odysee.com/api/v1/proxy'
const ODYSEE_SITE = 'https://odysee.com'
const SEPIA_CHANNEL_SEARCH_BASE = 'https://sepiasearch.org/api/v1/search/video-channels'

function safeJson (body) {
  try { return JSON.parse(asText(body)) } catch { return null }
}

export async function searchRumbleCreatorsViaUbit ({ query, siteOrigin, ubitInfo, fetchBytes = null, registerThumb, limit = 8 }) {
  const origin = String(siteOrigin || 'https://rumble.com').replace(/\/+$/, '')
  let info = null
  try {
    info = await ubitInfo(`${origin}/search/channel?q=${encodeURIComponent(query)}`)
  } catch (err) {
    void err
  }
  const list = Array.isArray(info?.entries) ? info.entries : []
  const out = []
  const seen = new Set()
  const pushCreator = c => {
    if (!c?.id || seen.has(c.id)) return
    seen.add(c.id)
    out.push(c)
  }
  for (const e of list.slice(0, limit)) {
    const cid = String(e?.id || '').trim()
    const url = String(e?.url || '').trim()
    if (!cid || !url) continue
    const slug = String(e?.author || '').trim() || cid.split('/')[1] || cid
    let handle = ''
    if (slug) handle = slug.startsWith('@') ? slug : `@${slug}`
    pushCreator({
      id: `rumble:${cid}`,
      source: 'rumble',
      handle,
      name: String(e?.title || slug).trim().slice(0, 120),
      url,
      channelId: cid,
      avatar: e?.thumbnail && registerThumb ? registerThumb(e.thumbnail) : '',
      subscriberText: String(e?.subscriberText || '').trim(),
      verified: e?.verified === true,
      followedAt: 0,
      followed: false
    })
  }
  if (!out.length && typeof ubitInfo === 'function') {
    const clean = String(query || '').trim().replace(/^@+/, '')
    const slug = clean.replace(/[^A-Za-z0-9_-]+/g, '')
    if (slug.length >= 3 && slug.length <= 48) {
      const chUrl = `${origin}/c/${slug}`
      const direct = await ubitInfo(chUrl, { timeoutMs: 6000 }).catch(() => null)
      const entries = Array.isArray(direct?.entries) ? direct.entries : []
      if (entries.length) {
        const display = String(entries[0]?.author || direct?.title || slug).trim().slice(0, 120)
        const rawThumb = direct?.thumbnail || entries[0]?.thumbnail || ''
        pushCreator({
          id: `rumble:c/${slug.toLowerCase()}`,
          source: 'rumble',
          handle: `@${slug}`,
          name: display,
          url: chUrl,
          channelId: `c/${slug}`,
          avatar: rawThumb && registerThumb ? registerThumb(rawThumb) : '',
          subscriberText: '',
          verified: false,
          followedAt: 0,
          followed: false
        })
      }
    }
  }
  if (out.length < 3 && typeof fetchBytes === 'function') {
    const vids = await ubitInfo(`${origin}/search/video?q=${encodeURIComponent(query)}`, { timeoutMs: 10_000 }).catch(() => null)
    const sample = []
    const seenAuthor = new Set()
    for (const e of (Array.isArray(vids?.entries) ? vids.entries : [])) {
      const a = String(e?.author || '').trim().toLowerCase()
      if (!e?.url || !a || seenAuthor.has(a)) continue
      seenAuthor.add(a)
      sample.push(e)
      if (sample.length >= 4) break
    }
    const resolved = await Promise.all(sample.map(async e => {
      const oeUrl = `${origin}/api/Media/oembed.json?url=${encodeURIComponent(e.url)}`
      const r = await fetchBytes(oeUrl, { timeoutMs: 4000, maxBytes: 128 * 1024, headers: { accept: 'application/json' } }).catch(() => null)
      if (!r || r.status < 200 || r.status >= 300) return null
      const oe = safeJson(r.body)
      const m = /^https?:\/\/(?:www\.|m\.)?rumble\.com\/(c|user)\/([^/?#]+)/i.exec(String(oe?.author_url || '').trim())
      if (!m) return null
      const kind = m[1].toLowerCase(), s = m[2], cid = `${kind}/${s}`
      const thumb = e.thumbnail || oe?.thumbnail_url || ''
      return {
        id: `rumble:${cid.toLowerCase()}`,
        source: 'rumble',
        handle: `@${s}`,
        name: String(oe?.author_name || e.author || s).trim().slice(0, 120),
        url: `${origin}/${cid}`,
        channelId: cid,
        avatar: thumb && registerThumb ? registerThumb(thumb) : '',
        subscriberText: '',
        verified: false,
        followedAt: 0,
        followed: false
      }
    }))
    for (const c of resolved) if (c && out.length < limit) pushCreator(c)
  }
  return out
}

export async function searchOdyseeCreators (query, fetchBytes, registerThumb, { limit = 6, searchBase = ODYSEE_SEARCH_BASE, apiBase = ODYSEE_API_BASE } = {}) {
  const url = `${searchBase}?s=${encodeURIComponent(query)}&size=${Math.min(10, Math.max(1, limit))}&from=0&claimType=channel`
  const res = await fetchBytes(url, { timeoutMs: TIMEOUT_MS, maxBytes: 512 * 1024, headers: { accept: 'application/json' } })
  if (res.status < 200 || res.status >= 300) throw Object.assign(new Error(`Odysee channel search answered ${res.status}`), { status: 502 })
  const hits = safeJson(res.body)
  if (!Array.isArray(hits) || !hits.length) return []
  const uris = hits.filter(h => h?.name && h?.claimId).map(h => `lbry://${h.name}#${h.claimId}`)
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
    const display = String(val.title || handle || claimId).trim().slice(0, 120)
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
      subscriberText: '',
      verified: false,
      followedAt: 0,
      followed: false
    })
  }
  return creators
}

export async function searchPeertubeCreators (query, fetchBytes, registerThumb, { limit = 6, searchBase = SEPIA_CHANNEL_SEARCH_BASE } = {}) {
  const url = `${searchBase}?search=${encodeURIComponent(query)}&count=${Math.min(10, Math.max(1, limit))}&sort=-match`
  const res = await fetchBytes(url, { timeoutMs: TIMEOUT_MS, maxBytes: 1024 * 1024, headers: { accept: 'application/json' } })
  if (res.status < 200 || res.status >= 300) throw Object.assign(new Error(`PeerTube channel search answered ${res.status}`), { status: 502 })
  const data = safeJson(res.body)
  const rows = Array.isArray(data?.data) ? data.data : []
  const creators = []
  const seen = new Set()
  for (const ch of rows) {
    const nameSlug = String(ch?.name || '').trim()
    const host = String(ch?.host || '').trim().toLowerCase()
    const chUrl = String(ch?.url || '').trim()
    if (!nameSlug || !host || !chUrl) continue
    const cid = `${host}/${nameSlug}`
    if (seen.has(cid.toLowerCase())) continue
    seen.add(cid.toLowerCase())
    const display = String(ch?.displayName || nameSlug).trim().slice(0, 120)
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
      subscriberText: followers > 0 ? `${followers} followers` : '',
      verified: false,
      followedAt: 0,
      followed: false
    })
  }
  return creators
}
