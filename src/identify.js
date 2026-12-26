import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import b4a from 'b4a'
import { send } from './art.js'
import { logger } from '#logger'
import { MEDIA_FILE, cleanMusic } from './protocol.js'
import {
  getRegisteredUbitAddon,
  registerUbitAddon as registerSharedUbitAddon
} from './ubit-addon.js'
import {
  candidateEntry,
  cinemetaSearch,
  fileName,
  guessSite,
  hostOf,
  norm,
  parseName,
  strong
} from './identify-meta.js'
import { saveTitle, withoutLinks } from './save-title.js'

export { posterUrl, backdropUrl, logoUrl } from './art.js'
export { candidateEntry, cinemetaSearch, parseName }

function ubitEnv(configDir) {
  if (!configDir) return undefined
  const out = {}
  for (const [k, v] of Object.entries(process.env)) if (v != null) out[k] = String(v)
  out.UBIT_CONFIG_DIR = configDir
  return out
}

function tagStatus(msg) {
  if (/\bdrm\b/i.test(msg)) return { status: 451 }
  const m = msg.match(/\b(401|403|404|410|451)\b/)
  return m ? { status: Number(m[1]) } : {}
}

let bareBin = null
let bareUbitCli = null
let spawnFn = null
let ubitAddonPromise = null
let ubitAddonError = null

// BareKit worklets on macOS/iOS (JSC/QuickJS) do not support dynamic `import()`, so
// `worklet/addons.js` statically imports `peartube-ubit-bare` and registers it at boot.
export function registerUbitAddon(mod) {
  registerSharedUbitAddon(mod)
  const resolved = getRegisteredUbitAddon()
  if (resolved) {
    ubitAddonError = null
    ubitAddonPromise = Promise.resolve(resolved)
  }
}

function missing() {
  const detail = ubitAddonError ? ` (${ubitAddonError})` : ''
  return Object.assign(new Error(`Install ubit to add page links${detail}`), {
    status: 501,
    code: 'UBIT_MISSING'
  })
}

// Loaded dynamically so mobile/desktop worklets (which pack no subprocess runtime) can import
// this module for direct-URL identification and optional in-process ubit without bundling bare-subprocess.
async function loadSpawn() {
  if (spawnFn) return spawnFn
  try {
    const spec = ['node', 'child_process'].join(':')
    const mod = await import(spec)
    if (typeof mod?.spawn !== 'function') throw missing()
    spawnFn = mod.spawn
    return spawnFn
  } catch {
    throw missing()
  }
}

async function loadUbitAddon() {
  const registered = getRegisteredUbitAddon()
  if (registered) return registered
  if (!ubitAddonPromise) {
    ubitAddonPromise = (async () => {
      try {
        const mod = await import('peartube-ubit-bare')
        const resolved = mod?.info || mod?.download ? mod : mod?.default
        return resolved &&
          (typeof resolved.info === 'function' || typeof resolved.download === 'function')
          ? resolved
          : null
      } catch (err) {
        // Optional in-process addon: absent on Node builds that use bare-ubit or UBIT_BIN.
        ubitAddonError = String(err?.message || err || 'unknown error').slice(0, 240)
        if (globalThis.Bare)
          console.error(
            '[peartube-ubit-bare] load failed:',
            err?.stack || err?.message || String(err)
          )
        return null
      }
    })()
  }
  return ubitAddonPromise
}

function fromFileUrl(u) {
  const p = decodeURIComponent(new URL(u).pathname)
  return process.platform === 'win32' && /^\/[a-z]:/i.test(p) ? p.slice(1) : p
}

// Collars every page job inside `bare-ubit`'s jailed WASM throat (stripped env, `/config` + `/out` only, public-IP SSRF guard)
// unless Master explicitly names an override binary via `ubit` / `UBIT_BIN`.
async function resolveUbit(args, { configDir = '', ubit = '' } = {}) {
  const bin = ubit || process.env.UBIT_BIN || ''
  if (bin) return { file: bin, args, env: ubitEnv(configDir) }
  try {
    if (!bareBin) {
      if (globalThis.Bare) {
        bareBin = process.execPath
      } else {
        const runtimePkg = ['bare', 'runtime'].join('-')
        bareBin = (await import(runtimePkg)).default()
      }
    }
    if (!bareUbitCli) {
      const ubitBin = `${['bare', 'ubit'].join('-')}/bin.js`
      bareUbitCli = fromFileUrl(import.meta.resolve(ubitBin))
    }
    const cfg = configDir || process.env.UBIT_CONFIG_DIR || join(tmpdir(), 'peartube-ubit')
    const env =
      process.platform === 'win32' && process.env.SystemRoot
        ? { SystemRoot: process.env.SystemRoot }
        : {}
    return { file: bareBin, args: [bareUbitCli, '--config', cfg, ...args], env }
  } catch {
    throw missing()
  }
}

async function ubitInfo(url, { configDir = '', ubit = '', timeoutMs = 45_000 } = {}) {
  if (!ubit && !process.env.UBIT_BIN) {
    const addon = await loadUbitAddon()
    if (addon && typeof addon.info === 'function') {
      const info = await addon.info(url, { configDir, timeoutMs })
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        throw new Error('ubit returned invalid metadata')
      }
      if (info.isDRM) throw Object.assign(new Error('This video is DRM-protected'), { status: 451 })
      return info
    }
  }
  const spawn = await loadSpawn()
  const cmd = await resolveUbit(['info', url, '--json'], { configDir, ubit })
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd.file, cmd.args, { env: cmd.env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      return reject(missing())
    }
    const out = []
    const err = []
    let exited = null
    let ended = false
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch (err) {
        logger.debug('ubit info kill failed:', err?.message || err)
      }
    }, timeoutMs)
    timer.unref?.()
    const finish = () => {
      if (exited === null || !ended) return
      clearTimeout(timer)
      if (exited !== 0) {
        const raw = b4a.toString(b4a.concat(err), 'utf8').trim()
        const line =
          raw.split('\n').find((l) => /^error:/i.test(l.trim())) ||
          raw.split('\n')[0] ||
          'This page has no video ubit can read'
        const msg =
          line
            .replace(/^error:\s*/i, '')
            .trim()
            .slice(0, 200) || 'This page has no video ubit can read'
        return reject(Object.assign(new Error(msg), tagStatus(msg)))
      }
      let info
      try {
        info = JSON.parse(b4a.toString(b4a.concat(out), 'utf8'))
      } catch {
        return reject(new Error('ubit returned no metadata'))
      }
      if (!info || typeof info !== 'object' || Array.isArray(info)) {
        return reject(new Error('ubit returned invalid metadata'))
      }
      if (info.isDRM)
        return reject(Object.assign(new Error('This video is DRM-protected'), { status: 451 }))
      resolve(info)
    }
    child.on('error', () => {
      clearTimeout(timer)
      reject(missing())
    })
    child.stdout.on('data', (c) => out.push(c))
    child.stderr.on('data', (c) => err.push(c))
    child.stdout.on('end', () => {
      ended = true
      finish()
    })
    child.on('exit', (code) => {
      exited = code ?? 1
      finish()
    })
  })
}

// Drains a page link through `ubit get` into a private scratch hole, muxing split DASH/HLS streams natively with live NDJSON progress.
// `audio` asks for the page's audio only (`-a`: the best AAC stream, copied as it is into an M4A).
export async function downloadPage(
  pageUrl,
  outDir,
  {
    configDir = '',
    ubit = '',
    stallTimeout = 30_000,
    controller = null,
    onProgress = null,
    audio = false
  } = {}
) {
  if (controller?.aborted) throw new Error('Cancelled')
  if (!ubit && !process.env.UBIT_BIN) {
    const addon = await loadUbitAddon()
    if (addon && typeof addon.download === 'function') {
      return addon.download(pageUrl, outDir, {
        configDir,
        stallTimeout,
        controller,
        onProgress,
        audio
      })
    }
  }
  const spawn = await loadSpawn()
  const cmd = await resolveUbit(
    [
      'get',
      pageUrl,
      '--no-library',
      '--no-playlist',
      '--json',
      ...(audio ? ['-a'] : []),
      '-o',
      outDir
    ],
    { configDir, ubit }
  )
  return new Promise((resolve, reject) => {
    if (controller?.aborted) return reject(new Error('Cancelled'))
    let child
    try {
      child = spawn(cmd.file, cmd.args, { env: cmd.env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      return reject(missing())
    }
    const err = []
    let buf = ''
    let donePath = null
    let doneSize = null
    let eventErr = null
    let exited = null
    let ended = false
    let timedOut = false
    let timer = null
    const arm = (ms) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        try {
          child.kill()
        } catch (err) {
          logger.debug('ubit download stall kill failed:', err?.message || err)
        }
      }, ms)
      timer.unref?.()
    }
    arm(Math.max(stallTimeout, 45_000))
    const onAbort = () => {
      try {
        child.kill()
      } catch (err) {
        logger.debug('ubit download abort kill failed:', err?.message || err)
      }
    }
    if (controller) controller.onabort = onAbort
    const parseLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let ev
      try {
        ev = JSON.parse(trimmed)
      } catch {
        return
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return
      if (ev.event === 'progress') {
        arm(stallTimeout)
        onProgress?.({
          bytes: Number(ev.downloaded) || 0,
          total: Number(ev.total) > 0 ? Number(ev.total) : null
        })
      } else if (ev.event === 'process') {
        arm(Math.max(stallTimeout * 4, 120_000))
      } else if (ev.event === 'done') {
        donePath = typeof ev.path === 'string' ? ev.path : null
        doneSize = Number(ev.size)
      } else if (ev.event === 'error' && ev.error) {
        eventErr = String(ev.error)
      } else {
        arm(stallTimeout)
      }
    }
    const finish = () => {
      if (exited === null || !ended) return
      clearTimeout(timer)
      if (controller?.onabort === onAbort) controller.onabort = null
      if (controller?.aborted) return reject(new Error('Cancelled'))
      if (timedOut) return reject(new Error('Source stalled'))
      if (exited !== 0 || !donePath) {
        const raw = eventErr || b4a.toString(b4a.concat(err), 'utf8').trim()
        const line =
          raw.split('\n').find((l) => /^error:/i.test(l.trim())) ||
          raw.split('\n')[0] ||
          'ubit failed to download this page'
        const msg =
          line
            .replace(/^error:\s*/i, '')
            .trim()
            .slice(0, 200) || 'ubit failed to download this page'
        return reject(Object.assign(new Error(msg), tagStatus(msg)))
      }
      resolve({
        path: donePath,
        size: Number.isSafeInteger(doneSize) && doneSize >= 0 ? doneSize : null
      })
    }
    child.on('error', () => {
      clearTimeout(timer)
      if (controller?.onabort === onAbort) controller.onabort = null
      reject(missing())
    })
    child.stdout.on('data', (c) => {
      buf += b4a.toString(c, 'utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        parseLine(line)
      }
    })
    child.stderr.on('data', (c) => {
      arm(stallTimeout)
      err.push(c)
    })
    child.stdout.on('end', () => {
      if (buf) {
        parseLine(buf)
        buf = ''
      }
      ended = true
      finish()
    })
    child.on('exit', (code) => {
      exited = code ?? 1
      finish()
    })
  })
}

const AUDIO_SITE = /^(soundcloud|bandcamp|mixcloud)$/i
const AUDIO_FILE = /\.(m4a|mp3|flac|ogg|opus|wav|aac)$/i

const KNOWN_PAGE_HOSTS =
  /(^|\.)(youtube\.com|youtu\.be|rumble\.com|soundcloud\.com|bandcamp\.com|mixcloud\.com|vimeo\.com|twitch\.tv)$/i

async function probe(url, opts) {
  let head = null
  const host = hostOf(url)
  if (!KNOWN_PAGE_HOSTS.test(host)) {
    try {
      head = await send(url, { method: 'HEAD', timeoutMs: 4000 })
    } catch {
      head = null
    }
  }
  const type = String(head?.headers['content-type'] || '').toLowerCase()
  const finalUrl = head?.url || url
  const name = fileName(finalUrl, head?.headers)
  const looksMedia =
    type.startsWith('video/') ||
    type.startsWith('audio/') ||
    type.includes('matroska') ||
    (MEDIA_FILE.test(name) && !type.startsWith('text/'))
  if (head && head.status < 400 && looksMedia) {
    return {
      kind: 'file',
      name,
      site: guessSite(finalUrl),
      audioOnly: Boolean(type.startsWith('audio/') || AUDIO_FILE.test(name)),
      size: Number(head.headers['content-length']) || null,
      contentType: type || null
    }
  }
  if (head && head.status >= 400 && MEDIA_FILE.test(name))
    throw new Error(`The link answered ${head.status}`)
  const info = await ubitInfo(url, opts)
  const formats = Array.isArray(info.formats) ? info.formats : []
  const height =
    Math.max(0, ...formats.map((f) => Number(f.height) || 0)) || Number(info.height) || 0
  const size =
    Number(info.filesize) || Math.max(0, ...formats.map((f) => Number(f.filesize) || 0)) || null
  const pageId = String(info.webpageURL || url)
  const site = guessSite(pageId, info.site)
  const hasAudioOnlyFormats =
    formats.length > 0 &&
    height === 0 &&
    formats.every((f) => !(Number(f.height) > 0) && (!f.vcodec || f.vcodec === 'none'))
  const audioOnly = Boolean(
    info.audioOnly || info.isAudioOnly || AUDIO_SITE.test(site) || hasAudioOnlyFormats
  )
  return {
    kind: 'page',
    name: info.title || '',
    site,
    audioOnly,
    uploader: info.author || info.uploader || '',
    duration: Number(info.duration) || null,
    thumbnail: info.thumbnail || null,
    size,
    resolution: height ? height + 'p' : '',
    pageId
  }
}

// The last part of the path as the only name can be an id or a token. That is not a title to suggest.
function isPathId(link) {
  if (link.kind === 'file') return !MEDIA_FILE.test(link.name)
  const isId = /\d/.test(link.name) && /[a-z]/i.test(link.name)
  return isId && Boolean(hostOf(link.pageId)) && link.name === fileName(link.pageId)
}

export async function identify(url, { cinemetaUrl = '', configDir = '', ubit = '' } = {}) {
  const link = await probe(url, { configDir, ubit })
  link.name = withoutLinks(link.name, url)
  const name = isPathId(link) ? '' : link.name
  const parsed = parseName(name)
  if (link.resolution) parsed.resolution = link.resolution
  const audioOnly = Boolean(link.audioOnly)
  // Page titles are free text; only ones that read like a release (a year or an episode) get movie suggestions.
  const lookup = !audioOnly && (link.kind === 'file' || parsed.year || parsed.season != null)
  const candidates = lookup ? await cinemetaSearch(cinemetaUrl, parsed).catch(() => []) : []
  const se =
    parsed.season != null
      ? ` S${String(parsed.season).padStart(2, '0')}E${String(parsed.episode).padStart(2, '0')}`
      : ''
  const named = (title) => saveTitle(title, { link: url })
  let plain
  let music = null
  if (link.kind === 'page' && audioOnly) {
    const isSc =
      /^soundcloud$/i.test(link.site) || /(^|\.)soundcloud\.com$/i.test(hostOf(link.pageId || url))
    const hash12 = createHash('sha256').update(link.pageId).digest('hex').slice(0, 12)
    const trackTitle = name.trim()
    const author = (link.uploader || '').trim()
    music = cleanMusic({ title: trackTitle, artist: author || undefined })
    plain = {
      id: `${isSc ? 'sc' : 'clip'}:${hash12}:s01e01`,
      title: named(
        author && trackTitle && !trackTitle.startsWith(`${author} · `)
          ? `${author} · ${trackTitle}`
          : trackTitle
      )
    }
  } else {
    plain = {
      id:
        'clip:' +
        createHash('sha256')
          .update(link.kind === 'page' ? link.pageId : url)
          .digest('hex')
          .slice(0, 16),
      title: named(link.kind === 'page' ? name : parsed.title + se)
    }
  }
  const { pageId: _p, ...shown } = link
  const list = candidates.map((c) => ({ ...c, ...candidateEntry(c, parsed) }))
  return {
    link: shown,
    parsed,
    candidates: list,
    match: list.find((c) => strong(c, parsed))?.id || null,
    plain,
    site: link.site || '',
    audioOnly,
    suggestedAudio: audioOnly,
    ...(music ? { music } : {})
  }
}

// The Rust port generates its fixtures from these.
export { fileName, probe, ubitInfo, norm, strong }
