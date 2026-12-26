// Rumble search parsing: the video result cards of a Rumble search page.

export const RUMBLE_SEARCH_CAP = 20

function decodeHtml(raw) {
  return String(raw || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
}

function stripTags(raw) {
  return decodeHtml(String(raw || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseRumbleDuration(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const parts = s.split(':').map((p) => Number(p.trim()))
  if (!parts.length || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0))
    return null
  if (parts.length === 1) return parts[0] > 0 ? Math.round(parts[0]) : null
  let total = 0
  for (const n of parts) total = total * 60 + n
  return total > 0 ? Math.round(total) : null
}

function parseCard(chunk, siteOrigin, thumbUrls) {
  const linkMatch =
    /href=["']((?:https?:\/\/[^"']+)?\/(v[a-z0-9]{2,32})(?:-[^"'?#]*)?\.html(?:\?[^"']*)?)["']/i.exec(
      chunk
    )
  if (!linkMatch) return null
  const rumbleId = linkMatch[2].toLowerCase()
  let url
  try {
    url = new URL(linkMatch[1], siteOrigin).href
  } catch {
    return null
  }
  const h3Match = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(chunk)
  const titleAttrMatch =
    /class=["'][^"']*(?:video-item--a|thumbnail__link|title__link)[^"']*["'][^>]*title=["']([^"']+)["']/i.exec(
      chunk
    ) ||
    /title=["']([^"']+)["'][^>]*class=["'][^"']*(?:video-item--a|thumbnail__link|title__link)[^"']*["']/i.exec(
      chunk
    )
  const altMatch = /<img[^>]+alt=["']([^"']+)["']/i.exec(chunk)
  const title =
    (
      stripTags(h3Match?.[1]) || decodeHtml(titleAttrMatch?.[1] || altMatch?.[1] || '').trim()
    ).slice(0, 300) || rumbleId

  const channelMatch =
    /<(?:div|span|a)[^>]*class=["'][^"']*(?:video-item--by-a|channel__name|ellipsis-1)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span|a)>/i.exec(
      chunk
    ) ||
    /<address[^>]*>([\s\S]*?)<\/address>/i.exec(chunk) ||
    /<a[^>]+href=["']\/(?:c|user)\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
  const channel = stripTags(channelMatch?.[1]).slice(0, 120) || null

  const durDataMatch =
    /class=["'][^"']*duration[^"']*["'][^>]*data-value=["']([^"']+)["']/i.exec(chunk) ||
    /data-value=["']([^"']+)["'][^>]*class=["'][^"']*duration[^"']*["']/i.exec(chunk)
  const durInnerMatch =
    /<(?:span|div)[^>]*class=["'][^"']*duration[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i.exec(
      chunk
    )
  const length = parseRumbleDuration(durDataMatch?.[1] || stripTags(durInnerMatch?.[1]))

  const imgMatch = /<img[^>]+(?:data-src|src)=["']([^"']+)["'][^>]*>/i.exec(chunk)
  if (imgMatch && thumbUrls) {
    try {
      const thumbUrl = new URL(decodeHtml(imgMatch[1]), siteOrigin).href
      if (/^https?:\/\//i.test(thumbUrl)) {
        thumbUrls.set(rumbleId, thumbUrl)
        while (thumbUrls.size > 256) thumbUrls.delete(thumbUrls.keys().next().value)
      }
    } catch {
      return {
        title,
        channel,
        length,
        rumbleId,
        url,
        thumbnail: `/v1/providers/rumble/thumb/${rumbleId}`,
        video: true
      }
    }
  }
  return {
    title,
    channel,
    length,
    rumbleId,
    url,
    thumbnail: `/v1/providers/rumble/thumb/${rumbleId}`,
    video: true
  }
}

export function parseRumbleSearchHtml(
  html,
  { limit = RUMBLE_SEARCH_CAP, siteOrigin = 'https://rumble.com', thumbUrls = null } = {}
) {
  const text = String(html || '')
  const rows = []
  const seen = new Set()
  const add = (card) => {
    if (!card || seen.has(card.rumbleId)) return
    seen.add(card.rumbleId)
    rows.push(card)
  }

  const cardSplit = text.split(
    /(?=<li[^>]*video-listing-entry|<div[^>]*class=["'][^"']*\bvideostream\b[^"']*["']|<article[^>]*video-item)/i
  )
  if (cardSplit.length > 1) {
    for (const chunk of cardSplit.slice(1)) {
      add(parseCard(chunk, siteOrigin, thumbUrls))
      if (rows.length >= limit) return rows
    }
  }

  if (!rows.length) {
    const linkRe =
      /<a[^>]+href=["']((?:https?:\/\/[^"']+)?\/(v[a-z0-9]{2,32})(?:-[^"'?#]*)?\.html(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi
    let m
    while ((m = linkRe.exec(text)) !== null) {
      const snippet = text.slice(
        Math.max(0, m.index - 400),
        Math.min(text.length, m.index + m[0].length + 600)
      )
      add(parseCard(snippet, siteOrigin, thumbUrls))
      if (rows.length >= limit) break
    }
  }

  return rows
}
