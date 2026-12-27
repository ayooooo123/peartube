import { join } from 'node:path'
import b4a from 'b4a'
import { ID, mediaFormat } from './protocol.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'
import { send } from './art.js'

async function fetchJson(url, headers = {}) {
  const res = await send(url, {
    headers: { accept: 'application/json', ...headers },
    timeoutMs: 60_000,
    maxBytes: 8 * 1024 * 1024
  })
  if (res.status < 200 || res.status >= 300) {
    const { host, pathname } = new URL(res.url)
    // Plugin errors are public on /v1/plugins: name the feed by host and path, never its query or credentials.
    throw new Error(`Feed ${host}${pathname} answered ${res.status}`)
  }
  return JSON.parse(res.body)
}

export function registerFeeds({ feeds, mirrorChannel, register }) {
  const configuredFeeds = [...feeds]
  async function mirrorFeedItems(items, headers, ctx) {
    let enqueued = 0
    let skipped = 0
    const jobs = []
    // The same file claimed by a followed channel (same sha256): the copy job copies that core rather than
    // downloading, and hashes it against this feed's digest before announcing it. `has` above answers only for
    // copies this relay wrote or has a job for, never for another channel's claim.
    let bySha = null
    const copyOf = async (sha256) => {
      if (!bySha) {
        bySha = new Map()
        for (const e of await ctx.node.search(null))
          if (e.sha256 && !e.private && !e.locked && !e.epoch) bySha.set(e.sha256, e)
      }
      const e = bySha.get(sha256)
      const op = e ? await ctx.node.findEntry(e.key).catch(() => null) : null
      return op?.blobs && op.blob && !op.wrappedKey && !op.epoch ? { ...op, key: e.key } : null
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const id = String(item.id || '').toLowerCase()
      if (!ID.test(id)) continue
      const sha256 =
        typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256)
          ? item.sha256.toLowerCase()
          : null
      if (await ctx.has({ id, sha256 })) {
        skipped++
        continue
      }
      const url = item.source?.url || item.url || item.streamUrl
      if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
        skipped++
        continue
      }
      const job = ctx.enqueue({
        id,
        title: item.title || id,
        source: { url, headers: { ...headers, ...(item.source?.headers || item.headers) } },
        channel: mirrorChannel,
        existing: sha256 ? await copyOf(sha256) : null
      })
      enqueued++
      jobs.push(job)
    }
    return { enqueued, skipped, jobs }
  }

  register({
    name: 'feed-mirror',
    description:
      'Mirrors remote JSON manifests or peer PearTube relay /v1/entries catalogs with idempotent deduplication',
    async run(payload, ctx) {
      if (Array.isArray(payload?.items))
        return mirrorFeedItems(payload.items, payload.headers || {}, ctx)
      const targetUrls = payload?.url ? [payload.url] : configuredFeeds
      let enqueued = 0
      let skipped = 0
      for (const u of targetUrls) {
        const data = await fetchJson(u, payload?.headers || {})
        let list = []
        if (Array.isArray(data)) list = data
        else if (Array.isArray(data?.items)) list = data.items
        else if (Array.isArray(data?.results)) list = data.results
        const res = await mirrorFeedItems(list, payload?.headers || {}, ctx)
        enqueued += res.enqueued
        skipped += res.skipped
      }
      return { feeds: targetUrls.length, enqueued, skipped }
    },
    async poll(ctx) {
      if (!configuredFeeds.length) return null
      return this.run({}, ctx)
    },
    // Feed URLs can carry access tokens; they stay in settings.json.
    info: () => ({ feeds: configuredFeeds.length })
  })

  return configuredFeeds
}

export function registerMediaCheck({
  storage,
  node,
  traffic,
  loopBackoff,
  mediaCheck,
  register,
  isClosed
}) {
  // Global search offers only files whose first bytes are media (src/search.js). Each held public file is read once,
  // its first block from local disk, and the verdict kept in media-checked.json, keyed by `<blobs>:<blockOffset>` (the
  // bytes at a pointer never change). It reads 2 files a second at most, and one every 5 s while viewers are served.
  const mediaCheckedFile = join(storage, 'media-checked.json')
  const mediaChecked = new Map()
  try {
    const saved = readJsonState(mediaCheckedFile, {
      onMissing: () => null,
      validate: (val) =>
        Boolean(
          val &&
          typeof val === 'object' &&
          !Array.isArray(val) &&
          val.version === 1 &&
          val.checked &&
          typeof val.checked === 'object' &&
          !Array.isArray(val.checked)
        )
    })
    if (saved) {
      for (const [k, v] of Object.entries(saved.checked))
        if (typeof v === 'boolean') mediaChecked.set(k, v)
    }
  } catch (err) {
    logger.error('mirror media-checked load failed:', err?.message || err)
  }
  let mediaCheckEnabled = Boolean(mediaCheck)
  let mediaChecking = false
  function saveMediaChecked() {
    writeJsonState(
      mediaCheckedFile,
      { version: 1, checked: Object.fromEntries(mediaChecked) },
      { mode: 0o600, spaces: 0 }
    )
  }
  async function readFirstBlock(entry) {
    const core = node.store.get({ key: b4a.from(entry.blobs, 'hex'), active: false })
    try {
      await core.ready()
      return await core.get(entry.blob.blockOffset, { wait: false })
    } finally {
      await core
        .close()
        .catch((err) => logger.debug('media core close failed:', err?.message || err))
    }
  }
  register({
    name: 'media-check',
    description: 'Checks once that each held public file is media, so global search can offer it',
    async run() {
      if (!mediaCheckEnabled || mediaChecking) return { busy: mediaChecking }
      mediaChecking = true
      let checked = 0
      try {
        const held = new Set()
        let whole = true
        let savedAt = Date.now()
        for (const entry of await node.publicEntries()) {
          const key = `${entry.blobs}:${entry.blob.blockOffset}`
          held.add(key)
          if (mediaChecked.has(key)) continue
          if (loopBackoff.backoff()) await loopBackoff.wait()
          await new Promise((resolve) =>
            setTimeout(resolve, traffic.info().servingViewers ? 5000 : 500)
          )
          if (isClosed() || !mediaCheckEnabled) {
            whole = false
            break
          }
          const head = await readFirstBlock(entry).catch(() => null)
          if (!head) continue // not on this disk after all: the next run tries again
          mediaChecked.set(key, Boolean(mediaFormat(head)))
          checked++
          if (Date.now() - savedAt > 10_000) {
            saveMediaChecked()
            savedAt = Date.now()
          }
        }
        let dropped = 0
        if (whole)
          for (const key of mediaChecked.keys())
            if (!held.has(key)) {
              mediaChecked.delete(key)
              dropped++
            }
        if (checked || dropped) saveMediaChecked()
        return { checked, dropped }
      } finally {
        mediaChecking = false
      }
    },
    async poll() {
      if (!mediaCheckEnabled || mediaChecking) return null
      return this.run()
    },
    info() {
      let media = 0
      for (const v of mediaChecked.values()) if (v) media++
      return {
        enabled: mediaCheckEnabled,
        checking: mediaChecking,
        checkedFiles: mediaChecked.size,
        mediaFiles: media
      }
    }
  })
  // Whether the file at `<blobs>:<blockOffset>` has been checked and is media (src/search.js offers only those).
  const isMedia = (key) => mediaChecked.get(key) === true
  return {
    isMedia,
    enabled: () => mediaCheckEnabled,
    configure(check) {
      mediaCheckEnabled = Boolean(check)
    }
  }
}
