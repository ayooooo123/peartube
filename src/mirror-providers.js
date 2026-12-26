import { resolve } from 'node:path'
import { writableDir } from './mirror-files.js'
import { send } from './art.js'
import { createSoulseekPlugin } from './providers/soulseek.js'
import { createYoutubePlugin } from './providers/youtube.js'
import { createSoundcloudPlugin } from './providers/soundcloud.js'
import { createRumblePlugin } from './providers/rumble.js'

// File names whose codec is lossy by definition. A `.flac` or `.wav` proves only a lossless container, and `.m4a`
// and `.ogg` hold lossless codecs too (ALAC, FLAC), so those stay unknown (`null`), never `false`.
const LOSSY_FILE = /\.(mp3|aac|opus|wma)$/i

export function registerProviders({
  storage,
  watchDir,
  stagingDir,
  placeAndScan,
  register,
  slskUser,
  slskPass,
  slskServer,
  slskListenPort,
  slskShare,
  slskShareMaxFiles,
  onchange,
  soulseekOpts,
  youtube,
  soundcloud,
  rumble
}) {
  // Soulseek mirrors land in the import folder the relay already sweeps, so a mirrored album sits beside (and joins)
  // the albums imported from there, under the same ledger keys. A read-only import folder (a `:ro` Docker mount)
  // cannot take them; they go to `<storage>/staging`, which `watch-dir` sweeps too under the `staging:` prefix.
  const slskStaging = watchDir && writableDir(watchDir) ? resolve(watchDir) : stagingDir
  let slskStagingLabel = 'import folder'
  if (slskStaging === stagingDir) {
    slskStagingLabel = watchDir ? 'storage (import folder is read-only)' : 'storage'
  }
  console.error(
    JSON.stringify({
      msg: 'soulseek staging root',
      root: slskStaging,
      sweptAs: slskStaging === stagingDir ? 'staging:' : 'watch-dir'
    })
  )
  const scanStaged = (place, ctx, opts) =>
    placeAndScan(
      slskStaging,
      ctx,
      watchDir && resolve(watchDir) === resolve(slskStaging) ? '' : 'staging:',
      place,
      opts
    )
  const fetchBytes = (url, opts = {}) =>
    send(url, {
      binary: true,
      timeoutMs: opts.timeoutMs || 12_000,
      maxBytes: opts.maxBytes || 4 * 1024 * 1024,
      headers: opts.headers || {}
    })
  const soulseekPlugin = register(
    createSoulseekPlugin({
      storage,
      stagingRoot: slskStaging,
      stagingLabel: slskStagingLabel,
      placeAndScan: scanStaged,
      slskUser,
      slskPass,
      slskServer,
      slskListenPort,
      slskShare,
      slskShareMaxFiles,
      onchange,
      ...soulseekOpts
    })
  )
  register(
    createYoutubePlugin({
      storage,
      stagingRoot: slskStaging,
      stagingLabel: slskStagingLabel,
      placeAndScan: scanStaged,
      info: youtube?.info || null,
      download: youtube?.download || null,
      fetchBytes: (url) => send(url, { binary: true, timeoutMs: 8000, maxBytes: 512 * 1024 }),
      onchange
    })
  )
  register(
    createSoundcloudPlugin({
      storage,
      stagingRoot: slskStaging,
      stagingLabel: slskStagingLabel,
      placeAndScan: scanStaged,
      download: soundcloud?.download || youtube?.download || null,
      fetchBytes: soundcloud?.fetchBytes || fetchBytes,
      siteBase: soundcloud?.siteBase,
      apiBase: soundcloud?.apiBase,
      searchTracks: soundcloud?.searchTracks,
      onchange
    })
  )
  register(
    createRumblePlugin({
      storage,
      stagingRoot: slskStaging,
      stagingLabel: slskStagingLabel,
      placeAndScan: scanStaged,
      download: rumble?.download || youtube?.download || null,
      fetchBytes: rumble?.fetchBytes || fetchBytes,
      ubitInfo: rumble?.info || youtube?.info || null,
      searchBase: rumble?.searchBase,
      siteOrigin: rumble?.siteOrigin,
      onchange
    })
  )
  return soulseekPlugin
}

export function providerMethods(plugins, ctxFor) {
  return {
    providerThumb(name, id) {
      const p = plugins.get(name)
      return typeof p?.thumbnail === 'function' ? p.thumbnail(id) : null
    },
    searchProvider(name, payload) {
      const p = plugins.get(name)
      if (!p || typeof p.search !== 'function')
        throw Object.assign(new Error(`Unknown provider: ${name}`), { status: 404 })
      return p.search(payload, ctxFor(name))
    },
    // One query over several sources. Each source answers under its own deadline and its own ranking: a queue place
    // on one and relevance on another cannot be compared, so rows are grouped by source, never scored across them.
    // A source that fails is one `errors` entry; the others still answer. `onSource` gets each source's part as it
    // finishes (the fastest first), for a caller that streams.
    async searchSources({ query, sources, limit, timeoutMs } = {}, onSource = null) {
      const q = String(query || '').trim()
      if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
      const known = [...plugins.entries()]
        .filter(([, p]) => typeof p.search === 'function')
        .map(([name]) => name)
      // No `sources` means every source. Anything else must be a list that names at least one: a string or an
      // empty list is a caller's mistake, not a request for everything.
      if (
        sources != null &&
        (!Array.isArray(sources) || !sources.length || sources.some((s) => typeof s !== 'string'))
      ) {
        throw Object.assign(
          new Error(`sources must be a list of source names (known: ${known.join(', ')})`),
          { status: 400 }
        )
      }
      const wanted = sources ? [...new Set(sources)] : known
      const unknown = wanted.find((name) => !known.includes(name))
      if (unknown)
        throw Object.assign(new Error(`Unknown source: ${unknown} (known: ${known.join(', ')})`), {
          status: 400
        })
      const deadline = Math.max(1000, Math.min(45_000, Number(timeoutMs) || 30_000))
      const parts = await Promise.all(
        wanted.map(async (name) => {
          let timer
          let part
          try {
            const res = await Promise.race([
              plugins.get(name).search({ query: q, ...(limit ? { limit } : {}) }, ctxFor(name)),
              new Promise((_resolve, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      Object.assign(new Error(`No answer in ${Math.round(deadline / 1000)} s`), {
                        status: 504
                      })
                    ),
                  deadline
                )
              })
            ])
            const results = (res?.candidates || []).map((c) => ({
              title:
                c.title ||
                String(c.filename || '')
                  .replace(/\\/g, '/')
                  .split('/')
                  .pop() ||
                '',
              lossy: c.lossy === true || LOSSY_FILE.test(String(c.filename || '')) ? true : null,
              ...c,
              source: name
            }))
            part = { source: name, results, truncated: Boolean(res?.truncated) }
          } catch (err) {
            part = {
              source: name,
              results: [],
              truncated: false,
              error: {
                source: name,
                status: Number(err?.status) || 502,
                message: String(err?.message || err).slice(0, 300)
              }
            }
          } finally {
            clearTimeout(timer)
          }
          onSource?.(part)
          return part
        })
      )
      return {
        query: q,
        sources: wanted,
        results: parts.flatMap((p) => p.results),
        bySource: Object.fromEntries(parts.map((p) => [p.source, p.results.length])),
        truncated: Object.fromEntries(parts.map((p) => [p.source, p.truncated])),
        errors: parts.filter((p) => p.error).map((p) => p.error)
      }
    },
    browseProvider(name, payload) {
      const p = plugins.get(name)
      if (!p || typeof p.browse !== 'function')
        throw Object.assign(new Error(`Unknown provider: ${name}`), { status: 404 })
      return p.browse(payload, ctxFor(name))
    },
    mirrorProvider(name, payload) {
      const p = plugins.get(name)
      if (!p || typeof p.mirror !== 'function')
        throw Object.assign(new Error(`Unknown provider: ${name}`), { status: 404 })
      return p.mirror(payload, ctxFor(name))
    },
    // `names`: list only the jobs of these plugins; without it, every plugin's jobs.
    listProviderJobs(names = null) {
      const out = []
      for (const [name, p] of plugins) {
        if (names && !names.includes(name)) continue
        if (typeof p.listJobs === 'function') out.push(...p.listJobs())
      }
      return out
    },
    getProviderJob(jobId) {
      for (const p of plugins.values()) {
        const j = p.getJob?.(jobId)
        if (j) return j
      }
      return null
    },
    cancelProviderJob(jobId) {
      for (const p of plugins.values()) {
        const j = p.cancelJob?.(jobId)
        if (j) return j
      }
      return null
    },
    retryProviderJob(jobId) {
      for (const [name, p] of plugins) {
        const j = p.retryJob?.(jobId, ctxFor(name))
        if (j) return j
      }
      return null
    },
    wakeProviderJobs() {
      let count = 0
      for (const [name, p] of plugins) {
        count += Number(p.wakeJobs?.(ctxFor(name))) || 0
      }
      return count
    }
  }
}
