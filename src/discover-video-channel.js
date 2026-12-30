// Creator channel pages for Discover: a YouTube channel page first, then the per-platform creator resolvers.
import { buildLibraryMatcher, detectSourceFromInput } from './discover-feeds.js'
import { fetchYoutubeChannelPage } from './discover-channels.js'
import {
  fetchOdyseeChannelItems,
  fetchPeertubeChannelItems,
  resolveOdyseeCreator,
  resolvePeertubeCreator
} from './discover-platforms.js'

function isPeertubeChannelUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    return (
      /^\/(?:c|video-channels|a|accounts)\/[^/?#]+/i.test(u.pathname) &&
      !/youtube\.com|rumble\.com|odysee\.com|soundcloud\.com/i.test(u.hostname)
    )
  } catch {
    return false
  }
}

export function createDiscoverChannel({
  fetchBytes,
  registerThumb,
  getEntries,
  getFollowedCreators,
  lockRound,
  fetchCreatorItems,
  resolveYoutubeCreator,
  resolveRumbleCreator,
  resolveSoundcloudCreator,
  youtubeApiBase,
  odyseeApiBase,
  rumbleSiteOrigin,
  isFollowed
}) {
  // The page can carry the saved record of a followed creator, so it is not given out once a lock came in between.
  async function channel(payload = {}) {
    const round = lockRound()
    const page = await loadChannel(payload, (url) =>
      lockRound() === round ? registerThumb(url) : ''
    )
    if (lockRound() === round) return page
    throw Object.assign(
      new Error(
        'The vault was locked while this channel was loading. Unlock it and open the channel again.'
      ),
      { status: 503, code: 'DISCOVER_VAULT_LOCKED' }
    )
  }

  async function loadChannel(payload, register) {
    const rawUrl = String(payload.url || '').trim()
    const explicitSource = String(payload.source || '')
      .trim()
      .toLowerCase()
    const cid = String(payload.creatorId || '').trim()
    const followed = typeof getFollowedCreators === 'function' ? getFollowedCreators() : []
    const existing = cid ? followed.find((c) => c.id === cid) : null
    let fallbackUrl = ''
    if (cid.startsWith('youtube:UC')) {
      fallbackUrl = `https://www.youtube.com/channel/${cid.slice(8)}`
    } else if (/^rumble:(c|user)\//i.test(cid)) {
      fallbackUrl = `${rumbleSiteOrigin.replace(/\/+$/, '')}/${cid.slice(7)}`
    }
    const targetUrl = rawUrl || existing?.url || fallbackUrl
    if (!targetUrl)
      throw Object.assign(new Error('channel url or creatorId is required'), { status: 400 })
    const detected = detectSourceFromInput(targetUrl)
    const src =
      explicitSource ||
      existing?.source ||
      detected?.source ||
      (isPeertubeChannelUrl(targetUrl) ? 'peertube' : '')
    if (src === 'youtube' && typeof fetchBytes === 'function') {
      const refs = [
        ...new Set(
          [existing?.channelId, targetUrl, existing?.url, existing?.handle]
            .map((s) => String(s || '').trim())
            .filter(Boolean)
        )
      ]
      for (const ref of refs) {
        try {
          const yt = await fetchYoutubeChannelPage(ref, fetchBytes, register, {
            apiBase: youtubeApiBase,
            tab: payload.tab || '',
            cursor: payload.cursor || ''
          })
          if (yt?.creator && (yt.items.length || payload.cursor || payload.tab)) {
            const inLib = buildLibraryMatcher(await Promise.resolve(getEntries()).catch(() => []))
            return {
              creator: {
                ...yt.creator,
                avatar: yt.creator.avatarUrl ? register(yt.creator.avatarUrl) : '',
                banner: yt.creator.bannerUrl ? register(yt.creator.bannerUrl) : '',
                followed: isFollowed('youtube', yt.creator.url, yt.creator.id)
              },
              items: yt.items.map((it) => ({ ...it, inLibrary: inLib(it) })),
              nextCursor: yt.nextCursor || null,
              hasMore: Boolean(yt.hasMore),
              totalItems: null,
              tabs: yt.tabs || ['videos'],
              errors: []
            }
          }
        } catch (err) {
          void err
        }
      }
    }
    let record = existing
    if (!record) {
      if (src === 'odysee')
        record = await resolveOdyseeCreator(targetUrl, fetchBytes, { apiBase: odyseeApiBase })
      else if (src === 'peertube') record = await resolvePeertubeCreator(targetUrl, fetchBytes)
      else if (src === 'youtube' && resolveYoutubeCreator)
        record = await resolveYoutubeCreator(
          detected || { source: 'youtube', url: targetUrl, parsed: new URL(targetUrl) },
          payload.name || ''
        )
      else if (src === 'rumble' && resolveRumbleCreator)
        record = await resolveRumbleCreator(
          detected || { source: 'rumble', url: targetUrl, parsed: new URL(targetUrl) },
          payload.name || ''
        )
      else if (src === 'soundcloud' && resolveSoundcloudCreator)
        record = await resolveSoundcloudCreator(
          detected || { source: 'soundcloud', url: targetUrl, parsed: new URL(targetUrl) },
          payload.name || ''
        )
      else throw Object.assign(new Error('Unsupported channel URL'), { status: 400 })
    }
    let items = []
    const errors = []
    try {
      if (record.source === 'odysee')
        items = await fetchOdyseeChannelItems(record, fetchBytes, register, {
          apiBase: odyseeApiBase
        })
      else if (record.source === 'peertube')
        items = await fetchPeertubeChannelItems(record, fetchBytes, register)
      else if (typeof fetchCreatorItems === 'function')
        items = await fetchCreatorItems(record, register)
    } catch (err) {
      errors.push({
        creatorId: record.id,
        source: record.source,
        name: record.name,
        message: String(err?.message || err).slice(0, 200)
      })
    }
    const entries = await Promise.resolve(getEntries()).catch(() => [])
    const inLib = buildLibraryMatcher(entries)
    return {
      creator: {
        id: record.id,
        source: record.source,
        handle: record.handle || '',
        name: record.name || record.handle || record.id,
        url: record.url,
        channelId: record.channelId || '',
        avatar: record.avatarUrl ? register(record.avatarUrl) : record.avatar || '',
        banner: record.bannerUrl ? register(record.bannerUrl) : '',
        description: record.description || '',
        subscriberText: record.subscriberText || '',
        followed: isFollowed(record.source, record.url, record.id)
      },
      items: items.map((it) => ({ ...it, inLibrary: inLib(it) })),
      errors
    }
  }

  return { channel }
}
