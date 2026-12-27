// Formal Mirror Plugin Host for PearTube relays:
//   - Integrates the durable HTTP/debrid acquirer (`jobs.json`) as the core `http-acquire` plugin
//   - Automatically backfills all previously saved tracker blobs into this relay's single-writer Channel (`channel-backfill`)
//   - Mirrors local media folders (`watch-dir`, e.g. `/data/import` on Unraid) without re-ingesting unchanged files
//   - Mirrors remote JSON manifests or peer relay `/v1/entries` catalogs (`feed-mirror`)
//   - Greedy P2P Hyperblobs block replication (`p2p-replicate`) to stuff a replica disk full without duplicating catalog ops
//   - Recruits existing HiveRelays (`hiverelay-seed`) via HTTP `/seed-core` and P2P `hiverelay-seed` DHT as supplemental seeders
//   - Checks that held public files are media before global search offers them (`media-check`)
//   - Dynamically loads custom user plugins dropped into `/data/plugins/*.mjs` or `*.js`
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import TaskBackoff from 'task-backoff'
import { createHiverelaySeeder } from './hiverelay.js'
import { createTrafficGate } from './traffic.js'
import { announceWithin } from './announce-within.js'
import { logger } from '#logger'
import { registerImports } from './mirror-import.js'
import { registerFeeds, registerMediaCheck } from './mirror-catalog.js'
import { registerProviders, providerMethods } from './mirror-providers.js'
import { registerReplication } from './mirror-replicate.js'
import { onChannelReady } from './on-channel-ready.js'

export async function createMirrorHost({
  node,
  storage,
  acquirer,
  mirrorChannel = true,
  rechunk = false,
  watchDir = null,
  feeds = [],
  replicate = false,
  replicateMinFreeBytes = 20 * 1024 * 1024 * 1024,
  replicateConcurrency = 1,
  replicateStallMs = 20_000,
  replicateMbps = 0,
  hiverelay = null,
  // Global search is on (src/search.js): check held files with `media-check`.
  mediaCheck = false,
  slskUser = '',
  slskPass = '',
  slskServer = 'vps.slsknet.org:2271',
  slskListenPort = 50300,
  slskShare = false,
  slskShareMaxFiles = 2000,
  soulseekOpts = null,
  // `{ info, download }`: the relay's `ubitInfo` and `downloadPage`. Without them the page sources are unavailable.
  youtube = null,
  soundcloud = null,
  rumble = null,
  pluginsDir = join(storage, 'plugins'),
  pollIntervalMs = 60_000,
  // How long a provider's finished save waits for another import to finish before it gives up with nothing placed.
  importWaitMs = 120_000,
  // How long an imported file waits for its channel write before the import moves on (`announceWithin`).
  announceTimeoutMs = 60_000,
  onchange = null,
  // Called with the host before the startup backfill and folder import, so a caller can close it while they run.
  // A host that is closed inside this call starts neither.
  onstarting = null
}) {
  const plugins = new Map()
  const stats = new Map()
  const loopBackoff = new TaskBackoff({ maxDelay: 100, ref: false })

  let closed = null // The close promise, set before the first plugin stops.
  let stopCaller = null // The plugin whose stop() the host is calling right now: the synchronous part of that call only.
  let othersStopped = null // What a close() call made in that part gets.
  const closeCallers = new Set() // The plugins that made such a call.
  const isClosed = () => Boolean(closed)

  function ctxFor(pluginName) {
    return {
      node,
      storage,
      acquirer,
      async has({ id = null, sha256 = null } = {}) {
        if (acquirer) {
          const active = acquirer
            .list()
            .some(
              (j) =>
                (j.status === 'queued' ||
                  j.status === 'copying' ||
                  j.status === 'running' ||
                  j.status === 'announcing' ||
                  j.status === 'done') &&
                ((id && j.id === id) || (sha256 && j.sha256 === sha256))
            )
          if (active) return true
        }
        const entries = await node.search(id || null)
        return entries.some(
          (e) =>
            (id ? e.id === id : true) &&
            (sha256 ? e.sha256 === sha256 : true) &&
            (e.local || !sha256)
        )
      },
      // `existing`: the announce of a public copy another followed channel already publishes; the job copies that
      // core from peers and falls back to `source` (src/acquire.js `copyExisting`).
      enqueue({ id, title, source, channel = mirrorChannel, existing = null }) {
        if (!acquirer) throw new Error('HTTP acquirer unavailable on this peer')
        const job = acquirer.add({ id, title, source, channel, plugin: pluginName, existing })
        onchange?.()
        return job
      },
      // A write that runs past the limit rejects with `late`: the op once that write lands, or null if it fails.
      async ingestStream({ id, title, stream, private: isPrivate = false, music = null }) {
        const op = await node.put({ id, title, private: Boolean(isPrivate), music }, stream)
        const write = Promise.resolve().then(() => node.append(op))
        try {
          await announceWithin(write, announceTimeoutMs)
        } catch (err) {
          if (err.code === 'ANNOUNCE_TIMEOUT') {
            err.late = write.then(
              () => {
                onchange?.()
                return op
              },
              () => null
            )
          }
          throw err
        }
        onchange?.()
        return op
      },
      async repost(entry, { pin = false, channel = mirrorChannel, tracker = true } = {}) {
        const op = {
          type: 'announce',
          id: entry.id,
          title: entry.title,
          size: entry.size,
          sha256: entry.sha256,
          blobs: entry.blobs,
          blob: entry.blob,
          ...(entry.epoch ? { epoch: entry.epoch } : {}),
          ...(entry.wrappedKey ? { wrappedKey: entry.wrappedKey } : {})
        }
        if (tracker || channel) await node.append(op)
        if (pin) await node.warm(op)
        onchange?.()
        return op
      },
      async publishDirectory({ sourceKey, title }) {
        const res = await node.publishSource({ sourceKey, title })
        onchange?.()
        return res
      }
    }
  }

  function register(plugin) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) {
      throw new Error('Mirror plugin requires a non-empty name')
    }
    const name = plugin.name.trim()
    plugins.set(name, plugin)
    if (!stats.has(name))
      stats.set(name, { runs: 0, lastRunAt: null, lastResult: null, lastError: null })
    return plugin
  }

  async function run(name, payload = {}) {
    const plugin = plugins.get(name)
    if (!plugin) throw Object.assign(new Error(`Unknown mirror plugin: ${name}`), { status: 404 })
    if (typeof plugin.run !== 'function') throw new Error(`Plugin ${name} has no run handler`)
    const st = stats.get(name)
    st.runs++
    st.lastRunAt = Date.now()
    st.lastError = null
    try {
      const result = await plugin.run(payload, ctxFor(name))
      st.lastResult = result
      onchange?.()
      return result
    } catch (err) {
      st.lastError = err.message
      throw err
    }
  }

  register({
    name: 'http-acquire',
    description: 'Durable HTTP/HTTPS stream acquirer backed by jobs.json',
    async run(payload, ctx) {
      const { id, title, source, channel = mirrorChannel, dedupe = false } = payload || {}
      if (dedupe && id && (await ctx.has({ id })))
        return { skipped: true, id, reason: 'already_present' }
      return { queued: true, job: ctx.enqueue({ id, title, source, channel }) }
    },
    info() {
      const list = acquirer ? acquirer.list() : []
      return {
        totalJobs: list.length,
        activeJobs: list.filter(
          (j) =>
            j.status === 'queued' ||
            j.status === 'copying' ||
            j.status === 'running' ||
            j.status === 'announcing'
        ).length,
        doneJobs: list.filter((j) => j.status === 'done').length
      }
    }
  })

  register({
    name: 'channel-backfill',
    description:
      "Backfills previously saved local tracker blobs into this relay's single-writer channel with zero byte duplication",
    async run() {
      if (typeof node.status === 'function' && node.status()?.writable === false) {
        return { backfilled: 0, skipped: true }
      }
      return node.syncLocalChannel()
    }
  })

  let rechunkProgress = {
    running: false,
    total: 0,
    migrated: 0,
    deduped: 0,
    remaining: 0,
    migratedBytes: 0,
    currentId: null,
    currentTitle: null
  }
  register({
    name: 'blob-rechunk',
    description:
      'Re-chunks legacy variable-block local blobs into uniform 512 KiB blocks with SHA-256 verification and space reclamation',
    async run(payload = {}) {
      if (rechunkProgress.running) return { busy: true, ...rechunkProgress }
      if (node.channel === null || typeof node.rechunkLegacyBlobs !== 'function')
        return { skipped: true }
      rechunkProgress = { ...rechunkProgress, running: true }
      try {
        const res = await node.rechunkLegacyBlobs({
          id: typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : null,
          foreground: Boolean(payload?.foreground),
          limit:
            Number.isFinite(Number(payload?.limit)) && Number(payload.limit) > 0
              ? Number(payload.limit)
              : Infinity,
          onMigrate: (oldTag, target) => {
            acquirer?.repointBlob?.(oldTag, target)
          },
          onProgress: (p) => {
            rechunkProgress = { running: true, ...p }
          }
        })
        rechunkProgress = { running: false, ...res, currentId: null, currentTitle: null }
        return res
      } finally {
        rechunkProgress.running = false
      }
    },
    info() {
      return { ...rechunkProgress }
    }
  })

  const { stagingDir, scanFolder, placeAndScan, forgetImported, stagedCopies } = registerImports({
    node,
    register,
    storage,
    watchDir,
    mirrorChannel,
    importWaitMs,
    isClosed
  })
  const configuredFeeds = registerFeeds({ feeds, mirrorChannel, register })

  let hrOpts = {}
  if (typeof hiverelay === 'boolean') hrOpts = { discover: hiverelay }
  else if (typeof hiverelay === 'string' || Array.isArray(hiverelay)) hrOpts = { relays: hiverelay }
  else if (hiverelay && typeof hiverelay === 'object') hrOpts = hiverelay
  const traffic = createTrafficGate({ node, uploadMbps: hrOpts.uploadMbps })

  const replication = registerReplication({
    node,
    storage,
    traffic,
    replicate,
    replicateMinFreeBytes,
    replicateMbps,
    replicateStallMs,
    replicateConcurrency,
    register,
    onchange,
    isClosed
  })

  const hiverelayPlugin = register(
    createHiverelaySeeder({
      node,
      ...hrOpts,
      traffic,
      onchange
    })
  )

  const media = registerMediaCheck({
    storage,
    node,
    traffic,
    loopBackoff,
    mediaCheck,
    register,
    isClosed
  })
  const soulseekPlugin = registerProviders({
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
  })

  if (pluginsDir && existsSync(pluginsDir)) {
    for (const file of readdirSync(pluginsDir).sort()) {
      if (!file.endsWith('.mjs') && !file.endsWith('.js')) continue
      try {
        const mod = await import(`file://${resolve(pluginsDir, file)}`)
        const plug =
          typeof mod.default === 'function'
            ? await mod.default({ storage, node })
            : mod.default || mod
        if (plug?.name) register(plug)
      } catch (err) {
        console.error(
          JSON.stringify({ msg: 'plugin load error', file, error: err?.message || String(err) })
        )
      }
    }
  }

  const reportFailure = (err) => logger.debug('mirror job failed:', err?.message || err)
  let cancelMigration
  let timer = null
  onstarting?.({ close })
  if (mirrorChannel && !closed) {
    const writable = typeof node.status === 'function' ? node.status()?.writable !== false : true
    if (writable) await run('channel-backfill').catch(reportFailure)
  }
  if (!closed)
    cancelMigration = onChannelReady(node, () => {
      if (rechunk) {
        run('blob-rechunk').catch((err) =>
          logger.warn('blob migration failed:', err?.message || err)
        )
        return
      }
      // Count legacy blobs without moving any, so the UI can offer the migration only when there is something to migrate.
      node
        .rechunkLegacyBlobs?.({ limit: 0 })
        .then((res) => {
          if (!rechunkProgress.running)
            rechunkProgress = { ...rechunkProgress, ...res, running: false }
        })
        .catch((err) => logger.warn('blob count failed:', err?.message || err))
    })

  // The folder import stops between files once the host is closed.
  const canWrite = typeof node.status === 'function' ? node.status()?.writable !== false : true
  if (watchDir && canWrite && !closed) {
    mkdirSync(watchDir, { recursive: true })
    await run('watch-dir').catch(reportFailure)
  }
  if (
    canWrite &&
    existsSync(stagingDir) &&
    (!watchDir || resolve(watchDir) !== resolve(stagingDir)) &&
    !closed
  ) {
    await scanFolder(stagingDir, ctxFor('watch-dir'), 'staging:').catch(reportFailure)
  }
  if (configuredFeeds.length && !closed) {
    run('feed-mirror').catch(reportFailure)
  }
  if (replication.enabled() && !closed) {
    run('p2p-replicate').catch(reportFailure)
  }
  if (hiverelayPlugin.enabled() && !closed) {
    run('hiverelay-seed').catch(reportFailure)
  }
  if (media.enabled() && !closed) {
    run('media-check').catch(reportFailure)
  }
  if (!closed) {
    soulseekPlugin.resumePersisted?.(ctxFor('soulseek'))
  }

  timer =
    pollIntervalMs > 0 && !closed
      ? setInterval(async () => {
          if (closed) return
          for (const [name, p] of plugins) {
            if (typeof p.poll !== 'function') continue
            try {
              const res = await p.poll(ctxFor(name))
              if (res) {
                const st = stats.get(name)
                st.lastRunAt = Date.now()
                st.lastResult = res
              }
            } catch (err) {
              const st = stats.get(name)
              st.lastError = err.message
            }
          }
        }, pollIntervalMs)
      : null
  timer?.unref?.()

  function list() {
    return [...plugins.entries()].map(([name, p]) => ({
      name,
      description: p.description || '',
      searchable: typeof p.search === 'function',
      ...(typeof p.info === 'function' ? p.info() : {}),
      ...stats.get(name)
    }))
  }

  // Live settings: followed feeds and replication take effect without a restart. The import folder is fixed at start.
  function configure({
    feeds: nextFeeds,
    replicate: rep,
    replicateMinFreeBytes: minFree,
    replicateMbps: mbps,
    mediaCheck: check,
    slskUser: nextSlskUser,
    slskPass: nextSlskPass,
    slskServer: nextSlskServer
  } = {}) {
    if (check !== undefined && Boolean(check) !== media.enabled()) {
      media.configure(check)
      if (media.enabled()) run('media-check').catch(reportFailure)
    }
    if (Array.isArray(nextFeeds) && JSON.stringify(nextFeeds) !== JSON.stringify(configuredFeeds)) {
      const added = nextFeeds.filter((u) => !configuredFeeds.includes(u))
      configuredFeeds.splice(0, configuredFeeds.length, ...nextFeeds)
      for (const url of added) run('feed-mirror', { url }).catch(reportFailure)
    }
    replication.configure(rep, minFree, mbps)
    if (rep !== undefined && replication.enabled()) run('p2p-replicate').catch(reportFailure)
    if (nextSlskUser !== undefined || nextSlskPass !== undefined || nextSlskServer !== undefined) {
      soulseekPlugin.configure({
        slskUser: nextSlskUser,
        slskPass: nextSlskPass,
        slskServer: nextSlskServer
      })
    }
    onchange?.()
  }

  // A restart, a shutdown signal, or a plugin's stop can call close() on the same host.
  // A call made while a plugin's stop is in its synchronous part, by that stop or by code that it
  // calls, gets a second promise, so that the stop does not wait for itself: the promise resolves
  // with undefined once the stops of the plugins that made no such call have settled, and it never
  // rejects, so failures reach only the callers of the shared promise.
  // Every other call gets the one shared promise, as before: it waits for every stop, stops the
  // traffic gate once, then throws the single failure as it is or an AggregateError. Every stop
  // still runs once and all stops start in the first call.
  // Limit: a close() call that a stop makes after its first await gets the shared promise, because
  // the host cannot tell it from another caller. Such a stop waits for itself.
  function close() {
    if (stopCaller) {
      closeCallers.add(stopCaller)
      return othersStopped
    }
    if (closed) return closed
    const { promise, resolve } = Promise.withResolvers()
    closed = promise
    resolve(stopAll())
    return closed
  }

  async function stopAll() {
    clearInterval(timer)
    cancelMigration?.()
    // Cancel parked work in this turn. Keep the node available until every stop has settled.
    const others = Promise.withResolvers()
    othersStopped = others.promise
    const stops = [...plugins.values()].map((plugin) => {
      stopCaller = plugin
      const stop = (async () => plugin.stop?.())()
      stopCaller = null
      return { plugin, stop }
    })
    // A stop's own close() must not wait for that stop, so this promise covers only the other plugins.
    others.resolve(
      Promise.allSettled(stops.filter((s) => !closeCallers.has(s.plugin)).map((s) => s.stop)).then(
        () => {}
      )
    )
    const stopped = await Promise.allSettled(stops.map((s) => s.stop))
    loopBackoff.destroy()
    traffic.stop()
    const errors = stopped.filter((r) => r.status === 'rejected').map((r) => r.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, `${errors.length} plugins failed to stop`)
  }

  return {
    register,
    run,
    list,
    configure,
    close,
    isMedia: media.isMedia,
    forgetImported,
    stagedCopies,
    ...providerMethods(plugins, ctxFor)
  }
}
