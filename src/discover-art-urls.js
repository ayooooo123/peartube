const ALLOWED_IMAGE_HOSTS = [
  'mzstatic.com',
  'dzcdn.net',
  'deezer.com',
  'coverartarchive.org',
  'archive.org',
  'googleusercontent.com',
  'ytimg.com',
  'ggpht.com',
  'upload.wikimedia.org',
  'metahub.space'
]

export function normalizeHttpsUrl(raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith('//')) s = `https:${s}`
  else if (s.startsWith('http://')) s = `https://${s.slice(7)}`
  return /^https:\/\//i.test(s) ? s : ''
}

export function isAllowedImageUrl(rawUrl, allowHosts = ALLOWED_IMAGE_HOSTS) {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const h = u.hostname.toLowerCase()
    return allowHosts.some((suf) => h === suf || h.endsWith(`.${suf}`))
  } catch {
    return false
  }
}

export const upsizeItunesArt = (raw) =>
  normalizeHttpsUrl(raw).replace('/100x100bb', '/600x600bb').replace('/60x60bb', '/600x600bb')
