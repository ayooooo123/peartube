import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import b4a from 'b4a'
import { createAbortController } from './abort-controller.js'
import { followedSources } from './index.js'
import { publicJob, validateJobList } from './acquire.js'
import { createMetaMirror } from './meta-mirror.js'
import { parseMetaSpec } from './node/meta-helpers.js'
import { readJsonState, writeJsonState } from './state-file.js'

// Why something failed, as text for the owner. A value that cannot be read still leaves a failure to report.
export function reasonOf(err) {
  let text = ''
  try {
    text = String(err?.message || err)
  } catch (readErr) {
    console.error(JSON.stringify({ msg: 'error stringify failed', error: String(readErr) }))
  }
  return text || 'the reason could not be read'
}

export function readRelayJson(file, opts, label) {
  try {
    return readJsonState(file, opts)
  } catch (err) {
    console.error(JSON.stringify({ msg: `${label} load failed`, error: reasonOf(err) }))
    return typeof opts.onMissing === 'function' ? opts.onMissing() : opts.onMissing
  }
}

export function readOptFile(p) {
  if (!p) return null
  try {
    return readFileSync(p)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.error(
        JSON.stringify({ msg: 'optional file read failed', path: p, error: reasonOf(err) })
      )
    }
    return null
  }
}

export function readRelayTls(env, storage) {
  const cert = readOptFile(env.PEARTUBE_TLS_CERT || join(storage, 'tls.crt'))
  const key = readOptFile(env.PEARTUBE_TLS_KEY || join(storage, 'tls.key'))
  const ca = readOptFile(env.PEARTUBE_TLS_CA || join(storage, 'ca.crt'))
  if (cert && key) return { cert, key, ca }
  return ca ? { ca } : null
}

export function createRelayPersistence({ storage, env, cfg, getNode }) {
  const jobsFile = join(storage, 'jobs.json')
  const metaChannelFile = join(storage, 'meta-channel.json')
  const sourcesFile = join(storage, 'sources.json')
  const directoryFile = join(storage, 'directory.json')

  const initialDir = readRelayJson(
    directoryFile,
    { onMissing: () => null, validate: Array.isArray },
    'directory.json'
  )
  let autoListed = initialDir ? new Set(initialDir) : null
  const saveAutoListed = () =>
    writeJsonState(directoryFile, [...autoListed], { mode: 0o600, spaces: 0 })

  let directorySync = Promise.resolve()
  function syncDirectory(list) {
    const run = directorySync.then(() => reconcileDirectory(list))
    directorySync = run.catch((err) => {
      console.error(JSON.stringify({ msg: 'directory sync failed', error: reasonOf(err) }))
    })
    return run
  }

  async function reconcileDirectory(list) {
    const node = getNode()
    if (!node) return
    const published = new Set((await node.publishedSources()).map((p) => p.key))
    if (!cfg('directory')) {
      if (!autoListed) {
        autoListed = new Set()
        saveAutoListed()
      }
      if (!autoListed.size) return
      for (const key of [...autoListed]) {
        if (published.has(key)) await node.unpublishSource(key)
        autoListed.delete(key)
        saveAutoListed()
      }
      return
    }
    if (!autoListed) {
      autoListed = new Set(list.filter((s) => !s.primary && published.has(s.key)).map((s) => s.key))
      saveAutoListed()
    }
    for (const s of list) {
      if (s.primary || published.has(s.key)) continue
      await node.publishSource({ sourceKey: s.key, title: s.alias || s.key.slice(0, 12) })
      autoListed.add(s.key)
      saveAutoListed()
    }
  }

  function loadSavedSources() {
    const saved = readRelayJson(
      sourcesFile,
      { onMissing: () => [], validate: Array.isArray },
      'sources.json'
    )
    const fromEnv = env.PEARTUBE_SOURCES
      ? env.PEARTUBE_SOURCES.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    return [...saved, ...fromEnv]
  }

  function saveSources(list) {
    writeJsonState(sourcesFile, followedSources(list), { mode: 0o600, spaces: 0 })
    syncDirectory(list).catch((err) =>
      console.error(JSON.stringify({ msg: 'directory sync failed', error: reasonOf(err) }))
    )
  }

  function fallbackJobs() {
    return readRelayJson(
      jobsFile,
      { onMissing: () => [], quarantine: false, validate: validateJobList },
      'jobs.json'
    ).map(publicJob)
  }

  // The relay's own metadata channel: `{ key }`, plus `paused: true` while the operator has unfollowed it. The record
  // is never deleted here: its key names the Corestore namespace that holds the channel's only signing key.
  function readSavedMetaChannel() {
    const saved = readJsonState(metaChannelFile, {
      validate: (v) => typeof v?.key === 'string' && /^[0-9a-f]{64}$/i.test(v.key)
    })
    if (!saved) return null
    return { key: saved.key.toLowerCase(), paused: saved.paused === true }
  }

  function saveMetaChannelKey(key, { paused = false } = {}) {
    writeJsonState(metaChannelFile, paused ? { key, paused } : { key }, { mode: 0o600 })
  }

  return {
    jobsFile,
    metaChannelFile,
    loadSavedSources,
    saveSources,
    syncDirectory,
    fallbackJobs,
    readSavedMetaChannel,
    saveMetaChannelKey
  }
}

// Why the saved own metadata channel cannot be used, and what the operator can do about it.
function lostMetaChannelError(metaChannelFile, key, reason) {
  return (
    `The relay's metadata channel ${key} is saved in ${metaChannelFile} but is not writable here (${reason}). ` +
    "Its signing key lives only in this relay's corestore, so subscribers still follow it. Restore the corestore " +
    `from a backup to keep it, or delete ${metaChannelFile} to found a new channel (subscribers must then follow ` +
    'the new key). Mirroring is stopped until then.'
  )
}

export function createGuardController({ env, cfg, onUpdate, guardScript }) {
  let guard = null
  let guardConfig = ''

  function spawnGuard(port, bootstrap) {
    const childEnv = {
      PATH: env.PATH || '',
      PEARTUBE_PRIVATE_RELAY_PORT: String(port),
      PEARTUBE_GUARD_FOLLOW_PARENT: '1'
    }
    if (bootstrap.length) childEnv.PEARTUBE_BOOTSTRAP = bootstrap.join(',')
    if (env.PEARTUBE_PRIVATE_HOST) childEnv.PEARTUBE_PRIVATE_HOST = env.PEARTUBE_PRIVATE_HOST
    const child = spawn(process.execPath, [guardScript], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'inherit']
    })
    const g = {
      child,
      publicKey: '',
      port: 0,
      stats: {},
      exited: new Promise((resolve) => {
        child.once('exit', resolve)
        child.once('error', () => resolve(null))
      })
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error('privateGuard: the guard did not start within 30 s'))
      }, 30_000)
      let buf = ''
      child.stdout.on('data', (chunk) => {
        buf += b4a.toString(chunk)
        for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          let msg = null
          try {
            msg = JSON.parse(line)
          } catch (err) {
            console.error(
              JSON.stringify({ msg: 'private guard output parse failed', error: reasonOf(err) })
            )
          }
          if (msg?.msg === 'private-guard ready') {
            Object.assign(g, { publicKey: msg.publicKey, port: msg.port })
            console.log(line)
            clearTimeout(timer)
            resolve(g)
          } else if (msg?.msg === 'private-guard heartbeat') {
            const { msg: _, publicKey, ...stats } = msg
            g.stats = stats
          }
        }
      })
      g.exited.then((code) => {
        clearTimeout(timer)
        reject(new Error(`privateGuard: the guard exited (${code})`))
        if (guard === g) {
          guard = null
          guardConfig = ''
          console.error(JSON.stringify({ msg: 'private guard stopped', code }))
          onUpdate()
        }
      })
    })
  }

  async function stopGuard() {
    const g = guard
    guard = null
    guardConfig = ''
    if (!g) return
    g.child.kill()
    const t = setTimeout(() => g.child.kill(9), 3000)
    await g.exited
    clearTimeout(t)
  }

  async function applyGuard() {
    const want = cfg('privateGuard')
      ? JSON.stringify([cfg('privateGuardPort'), cfg('bootstrap')])
      : ''
    if (want === guardConfig) return
    await stopGuard()
    if (!want) return
    const port = cfg('privateGuardPort')
    if (port && port === cfg('dhtPort'))
      throw new Error('privateGuardPort: use a different port from the peer port')
    guard = await spawnGuard(port, cfg('bootstrap'))
    guardConfig = want
  }

  function status() {
    return guard ? { publicKey: guard.publicKey, port: guard.port, ...guard.stats } : null
  }

  return { stopGuard, applyGuard, status }
}

// The key a metadata source spec names, as the node opens it (any case, a 64-hex key or a peartube://meta/ link), or
// null when the node would refuse it.
function metaKeyOf(spec) {
  if (spec === undefined || spec === null) return null
  try {
    return parseMetaSpec(spec).key
  } catch (err) {
    void err
    return null
  }
}

// The public status names the state and a fixed code; the key, the saved file's path and the open error are the owner's.
const META_CHANNEL_CODES = { lost: 'meta_channel_lost', paused: 'meta_channel_paused' }

// The relay's own metadata channel. Every open of it goes through `run`: the node opens only the other followed
// sources (`nodeMetaSources`), so a channel whose corestore is gone is reported as lost instead of stopping startup.
// A channel is founded only on first setup, when no channel is saved, and only for the auto-mirror; the operator asks
// for a new one by deleting the saved record. A saved channel that is lost or paused is reported, never replaced.
export function createAutoMirrorController({
  cfg,
  metaChannelFile,
  readSavedMetaChannel,
  saveMetaChannelKey,
  getStateNode,
  isShuttingDown
}) {
  let task = null
  let queued = null
  const started = new WeakSet()
  // Aborted by a pause: stops the running scan before its next outside request.
  let stop = null
  let activeKey = ''
  // `{ key, state: 'ok' | 'paused' | 'lost', error }` once a run has looked at the channel.
  let channelStatus = null
  const mirroring = () =>
    cfg('autoMirrorMetadata') && !cfg('privateRouting') && !cfg('p2pOnlyMetadata')

  async function run(node, resume) {
    const recover = !resume && !started.has(node)
    started.add(node)
    stop = createAbortController()
    const { signal } = stop
    const saved = readSavedMetaChannel()
    let metaKey = saved?.key || ''
    activeKey = metaKey
    if (channelStatus?.state === 'paused' && channelStatus.key === metaKey) return
    if (saved?.paused) {
      channelStatus = { key: metaKey, state: 'paused', error: '' }
      return
    }
    if (metaKey) {
      let reason = 'it opened read-only'
      let writable = false
      try {
        // Only startup opens a saved source. Any live trigger can overlap DELETE
        // before its pause is persisted, so it must never enqueue another open.
        const source = recover
          ? await node.meta.addSource(metaKey)
          : node.meta.listSources().find((s) => s.key === metaKey)
        if (!recover && !source) return
        writable = Boolean(source?.writable)
      } catch (err) {
        reason = reasonOf(err)
      }
      if (signal.aborted) return
      if (!writable) {
        const error = lostMetaChannelError(metaChannelFile, metaKey, reason)
        channelStatus = { key: metaKey, state: 'lost', error }
        console.error(JSON.stringify({ msg: 'meta-channel lost', key: metaKey, error }))
        return
      }
    } else {
      if (resume || !mirroring()) return
      metaKey = (await node.meta.createChannel({ alias: 'Local Relay' })).key
      activeKey = metaKey
      saveMetaChannelKey(metaKey)
    }
    channelStatus = { key: metaKey, state: 'ok', error: '' }
    if (!mirroring() || isShuttingDown() || getStateNode() !== node) return
    const mirror = createMetaMirror({ node, metaKey, cinemetaUrl: cfg('cinemetaUrl'), signal })
    const res = await mirror.mirrorNodeCatalog({ limit: 25 })
    if (!signal.aborted && !isShuttingDown() && getStateNode() === node && res.mirrored > 0) {
      await mirror.rebuildSnapshot()
    }
  }

  // Opens the own channel and, when the auto-mirror is on, mirrors into it. A call during a run runs once more after it.
  function trigger(resume = false) {
    if (isShuttingDown() || !getStateNode()?.meta) return
    if (task) {
      queued = resume
      return
    }
    const cur = run(getStateNode(), resume)
      .catch((err) => {
        console.error(JSON.stringify({ msg: 'auto-mirror metadata failed', error: reasonOf(err) }))
      })
      .finally(() => {
        if (task !== cur) return
        task = null
        if (queued !== null) {
          const next = queued
          queued = null
          trigger(next)
        }
      })
    task = cur
  }

  // The followed metadata sources changed. Only an explicit unfollow of the relay's own channel pauses it, and only
  // following it again resumes it, at once; any other change (a lost channel missing from the list) leaves it as it
  // is. `sources` is the followed list after the change. Neither creates nor forgets a channel.
  function noteMetaSources(sources, { added, removed } = {}) {
    const removedKey = metaKeyOf(removed)
    // An in-flight scan knows its channel even when the disk has become unreadable.
    if (removedKey && removedKey === activeKey) {
      stop.abort()
      channelStatus = { key: activeKey, state: 'paused', error: 'Pause not saved; retry unfollow' }
    }
    const saved = readSavedMetaChannel()
    if (!saved) return
    let followed
    if (metaKeyOf(added) === saved.key) followed = true
    else if (removedKey === saved.key) followed = false
    else return
    if (followed) {
      if (!sources.some((s) => metaKeyOf(s.key) === saved.key)) return
      if (!saved.paused && channelStatus?.state !== 'paused') return
      if (saved.paused) saveMetaChannelKey(saved.key)
      channelStatus = null
      trigger(true)
      return
    }
    stop?.abort()
    channelStatus = { key: saved.key, state: 'paused', error: '' }
    if (!saved.paused) {
      try {
        saveMetaChannelKey(saved.key, { paused: true })
      } catch (err) {
        channelStatus.error = `Pause not saved; retry unfollow: ${reasonOf(err)}`
        throw err
      }
    }
  }

  // The followed sources the node opens itself: every one but the relay's own channel, in any spelling the node takes.
  function nodeMetaSources(keys) {
    const own = readSavedMetaChannel()?.key
    return (keys || []).filter((key) => !own || metaKeyOf(key) !== own)
  }

  function status({ owner = false } = {}) {
    if (!channelStatus) return null
    if (owner) return channelStatus
    const code = META_CHANNEL_CODES[channelStatus.state]
    return code ? { state: channelStatus.state, code } : { state: channelStatus.state }
  }

  async function wait() {
    while (task) {
      await task.catch((err) => {
        console.error(
          JSON.stringify({ msg: 'auto-mirror metadata wait failed', error: reasonOf(err) })
        )
      })
    }
  }

  return { trigger, wait, noteMetaSources, nodeMetaSources, status }
}

export async function applyLiveRelaySettings({
  changed,
  state,
  cfg,
  list,
  syncDirectory,
  assertRunning,
  mirrorStarting,
  mirrorConfig,
  searchServe,
  triggerAutoMirrorMetadata,
  nodeMetaSources,
  lanHost,
  lanFactory
}) {
  const has = (...keys) => keys.some((k) => changed.includes(k))
  const { node } = state
  if (has('allowedPeers')) node.setAllowedPeers(list(cfg('allowedPeers')))
  if (has('acquireConcurrency')) state.acquirer.setConcurrency(cfg('acquireConcurrency'))
  if (has('cacheMaxGb')) {
    state.node.setCacheMaxBytes(cfg('cacheMaxGb') * 1e9)
    state.external?.applyNodeState?.().catch((err) => {
      console.error(JSON.stringify({ msg: 'external applyNodeState failed', error: reasonOf(err) }))
    })
  }
  if (has('directory')) {
    await syncDirectory(node.listSources())
    assertRunning()
  }
  if (has('rechunk') && cfg('rechunk')) {
    await mirrorStarting
    assertRunning()
    state.mirror?.run('blob-rechunk').catch((err) => {
      console.error(JSON.stringify({ msg: 'blob-rechunk failed', error: reasonOf(err) }))
    })
  }
  if (
    has(
      'feeds',
      'replicate',
      'replicateSources',
      'replicateFreeGb',
      'replicateMbps',
      'globalSearch',
      'slskUser',
      'slskPass',
      'slskServer'
    )
  ) {
    await mirrorStarting
    assertRunning()
    state.mirror?.configure(mirrorConfig())
  }
  if (has('globalSearch')) node.serveSearch(searchServe())
  if (has('metaSources') && node.meta) {
    const want = new Set(nodeMetaSources(cfg('metaSources')))
    for (const s of node.meta.listSources()) {
      if (!want.has(s.key) && !s.writable) await node.meta.removeSource(s.key)
    }
    for (const key of want) await node.meta.addSource(key)
  }
  if (has('p2pOnlyMetadata')) node.meta?.setP2pOnly?.(cfg('p2pOnlyMetadata'))
  if (has('seedFullMetadata')) node.meta?.setSeedFull?.(cfg('seedFullMetadata'))
  if (has('autoMirrorMetadata', 'p2pOnlyMetadata') && cfg('autoMirrorMetadata'))
    triggerAutoMirrorMetadata()
  if (has('lan', 'lanHost')) {
    await state.cast.setLanHost(lanHost()).catch((err) => {
      console.error(JSON.stringify({ msg: 'cast setLanHost failed', error: reasonOf(err) }))
    })
    assertRunning()
    await node.setLan(lanFactory())
    assertRunning()
  }
}
