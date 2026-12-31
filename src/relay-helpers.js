import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import b4a from 'b4a'
import { followedSources } from './index.js'
import { publicJob, validateJobList } from './acquire-jobs.js'
import { createMetaMirror } from './meta-mirror.js'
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

  // The relay's own metadata channel, or null when none was ever saved. A damaged or unreadable file throws and stays
  // in place: it is no reason to create another channel. `paused`: the owner removed the channel from the list.
  function readSavedMetaChannel() {
    const saved = readJsonState(metaChannelFile, {
      quarantine: false,
      validate: (v) => typeof v?.key === 'string' && /^[0-9a-f]{64}$/i.test(v.key)
    })
    return saved && { key: saved.key.toLowerCase(), paused: saved.paused === true }
  }

  function saveMetaChannelKey(key, { paused = false } = {}) {
    writeJsonState(metaChannelFile, paused ? { key, paused } : { key }, { mode: 0o600 })
  }

  return {
    jobsFile,
    loadSavedSources,
    saveSources,
    syncDirectory,
    fallbackJobs,
    readSavedMetaChannel,
    saveMetaChannelKey
  }
}

// What /v1/status says of this relay on its LAN: the endpoint and the peer key that answers there, so that a device
// with this relay as its Home relay can dial it (src/external/home-relay.js).
export function lanStatus(node) {
  const lan = node?.lanEndpoint()
  return { lan: lan ? { host: lan.host, port: lan.port } : null, peerKey: lan?.publicKey ?? null }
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

// Opens the relay's own metadata channel and mirrors into it. Followers know only its key, so a channel is created only
// when no key was ever saved. A saved one that cannot be used now is left as it is until the next trigger.
export function createAutoMirrorController({
  cfg,
  readSavedMetaChannel,
  saveMetaChannelKey,
  getStateNode,
  isShuttingDown
}) {
  let task = null
  // A created channel whose key is not on disk yet: a save that failed is tried again with the same one.
  let unsaved = null
  const mirroring = () =>
    cfg('autoMirrorMetadata') && !cfg('privateRouting') && !cfg('p2pOnlyMetadata')

  async function run(node, resume) {
    const saved = readSavedMetaChannel()
    if (!saved && !mirroring()) return
    if (saved?.paused && !resume && !cfg('metaSources').includes(saved.key)) {
      const msg = 'own metadata channel is off: it was removed; follow it again to go on'
      console.log(JSON.stringify({ msg, key: saved.key }))
      return
    }
    if (!saved) unsaved ??= (await node.meta.createChannel({ alias: 'Local Relay' })).key
    const metaKey = saved?.key ?? unsaved
    if (!saved || saved.paused) saveMetaChannelKey(metaKey)
    unsaved = null
    let error = 'it is read-only here'
    let writable = false
    try {
      writable = (await node.meta.addSource(metaKey)).writable
    } catch (err) {
      error = reasonOf(err)
    }
    // Removed by the owner while it was opening.
    if (readSavedMetaChannel()?.paused) return void (await node.meta.removeSource(metaKey))
    if (!writable) {
      const msg = 'own metadata channel cannot be written; its key is kept, nothing is mirrored'
      console.error(JSON.stringify({ msg, key: metaKey, error }))
      return
    }
    if (!mirroring() || isShuttingDown() || getStateNode() !== node) return
    const mirror = createMetaMirror({ node, metaKey, cinemetaUrl: cfg('cinemetaUrl') })
    const res = await mirror.mirrorNodeCatalog({ limit: 25 })
    if (!isShuttingDown() && getStateNode() === node && res.mirrored > 0) {
      await mirror.rebuildSnapshot()
    }
  }

  // `resume`: also when the owner had removed the own channel.
  function trigger(resume = false) {
    if (isShuttingDown() || task || !getStateNode()?.meta) return
    const cur = run(getStateNode(), resume)
      .catch((err) => {
        console.error(JSON.stringify({ msg: 'auto-mirror metadata failed', error: reasonOf(err) }))
      })
      .finally(() => {
        if (task === cur) task = null
      })
    task = cur
  }

  async function wait() {
    if (task) {
      await task.catch((err) => {
        console.error(
          JSON.stringify({ msg: 'auto-mirror metadata wait failed', error: reasonOf(err) })
        )
      })
    }
  }

  return { trigger, wait }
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
    const want = new Set(cfg('metaSources'))
    for (const s of node.meta.listSources()) {
      if (!want.has(s.key) && !s.writable) await node.meta.removeSource(s.key)
    }
    for (const key of want) await node.meta.addSource(key)
  }
  if (has('p2pOnlyMetadata')) node.meta?.setP2pOnly?.(cfg('p2pOnlyMetadata'))
  if (has('seedFullMetadata')) node.meta?.setSeedFull?.(cfg('seedFullMetadata'))
  if (has('autoMirrorMetadata', 'p2pOnlyMetadata') && cfg('autoMirrorMetadata'))
    triggerAutoMirrorMetadata(has('autoMirrorMetadata'))
  if (has('lan', 'lanHost')) {
    await state.cast.setLanHost(lanHost()).catch((err) => {
      console.error(JSON.stringify({ msg: 'cast setLanHost failed', error: reasonOf(err) }))
    })
    assertRunning()
    await node.setLan(lanFactory())
    assertRunning()
  }
}
