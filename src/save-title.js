// The title a save gets. Everybody with the channel link reads the title of every entry, private ones too, and a link
// can hold a token: a title never contains one.
import { jobError } from './diagnostics.js'
import { cleanMusic } from './protocol.js'
import { hostOf } from './identify-meta.js'

const LINK_START =
  /(?:[a-z][a-z0-9+.-]{0,15}(?::|%3a)(?:\/\/|%2f%2f)|magnet:\?|peartube:[a-z]*\/).*$/i
const EDGES = /^[\s\-–—:|·,([<{"'“‘]+|[\s\-–—:|·,([<{"'“‘]+$/g

function decoded(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

// The ways to write the link of a save without its scheme. A bare host is not one: it says nothing secret.
function formsOf(link) {
  let url
  try {
    url = new URL(link)
  } catch {
    return []
  }
  const forms = new Set()
  for (const full of [link.trim(), url.href, url.href.split('#')[0]])
    for (const text of [full, decoded(full)]) {
      const rest = text.replace(/^[^/]*\/\//, '').replace(/\/$/, '')
      for (const form of [rest, rest.replace(/^[^/@]*@/, '')])
        if (/[/?]/.test(form)) forms.add(form)
    }
  return [...forms].sort((a, b) => b.length - a.length)
}

// Cuts every link out of `text`: `link` in each way to write it, then whatever starts with a scheme, up to the next
// space. Text without a link comes back as it was; '' when the rest has no letter or digit.
export function withoutLinks(text, link = '') {
  const raw = typeof text === 'string' ? text : ''
  let out = raw
  for (const form of formsOf(link)) {
    for (let at = out.indexOf(form); at >= 0; at = out.indexOf(form)) {
      const end = out.slice(at + form.length).search(/\s/)
      out = out.slice(0, at) + (end < 0 ? '' : out.slice(at + form.length + end))
    }
  }
  out = out
    .split(/(\s+)/)
    .map((word) => word.replace(LINK_START, ''))
    .join('')
  if (out !== raw) out = out.replace(/\s+/g, ' ').replace(EDGES, '')
  return /[\p{L}\p{N}]/u.test(out) ? out : ''
}

// An address or a name of the home network is not a host to show.
const NOT_A_SITE = /^[\d.]+$|^\[|^[^.]*$|\.(?:internal|local|lan|home\.arpa)$/

// `title` without its links; without a title "Private video", else the host of `link` (or of the link that was the
// title) and the date of the save, else "Untitled".
export function saveTitle(title, { link = '', private: isPrivate = false, at = Date.now() } = {}) {
  const clean = withoutLinks(title, link)
  if (clean) return clean
  if (isPrivate) return 'Private video'
  const host = hostOf(link) || hostOf(String(title || '').trim())
  if (!host || NOT_A_SITE.test(host)) return 'Untitled'
  return `${host} ${new Date(Number(at) || Date.now()).toISOString().slice(0, 10)}`
}

// The music fields of a save are as public as its title.
export function saveMusic(music, link = '') {
  if (!music || typeof music !== 'object') return null
  return cleanMusic({
    ...music,
    title: withoutLinks(music.title, link),
    artist: withoutLinks(music.artist, link)
  })
}

// Versions up to v0.5.0 let a link into the title and the error of a job. An entry that is already in the channel keeps
// its title; only the job, and an announce that is still to come, change.
export function cleanStoredJob(job) {
  if (job.error) job.error = jobError(job.error)
  const link = job.source?.url || ''
  const pending = job.announce && !job.announcedVerified ? [job, job.announce] : [job]
  for (const it of pending) {
    if (typeof it.title === 'string')
      it.title = saveTitle(it.title, { link, private: job.private, at: job.created })
    if (it.music) it.music = saveMusic(it.music, link)
  }
}
