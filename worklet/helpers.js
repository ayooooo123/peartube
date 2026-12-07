import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { API_PORT } from '../src/protocol.js'

export function noteFor({ node, lanWanted, suspended, lanHost, lanError, seen }) {
  if (!node || !lanWanted) return null
  if (suspended) return 'paused'
  if (!lanHost) return `found no Wi-Fi address; this device has ${seen || 'no IPv4 address'}`
  return lanError ? `failed on ${lanHost}: ${lanError}` : `on ${lanHost}`
}

export function ipv4s(interfaces) {
  return Object.entries(interfaces)
    .flatMap(([name, entries]) =>
      entries
        .filter((e) => (e.family === 'IPv4' || e.family === 4) && !e.internal)
        .map((e) => `${name} ${e.address}`)
    )
    .join(', ')
}

export function withDownload(apiUrl, entry) {
  return apiUrl && apiUrl !== 'http://peartube.ipc' && entry.streamUrl
    ? {
        ...entry,
        downloadUrl: `${apiUrl}/v1/blob${new URL(entry.streamUrl).search}&download=${encodeURIComponent(entry.title)}`
      }
    : entry
}

export function resolveSingleStore(opts, trackersDir, defaultFolder) {
  if (!trackersDir || !defaultFolder || defaultFolder === '.') return opts.storage
  if (existsSync(join(opts.storage, 'corestore'))) return opts.storage
  const primaryDir = join(trackersDir, defaultFolder)
  if (existsSync(join(primaryDir, 'corestore'))) return primaryDir
  return opts.storage
}

export function defaultLegacyDirs(lastTrackersDir, lastDefaultFolder, extra = []) {
  const dirs = [...extra]
  if (lastTrackersDir) {
    if (lastDefaultFolder && lastDefaultFolder !== '.')
      dirs.push(join(lastTrackersDir, lastDefaultFolder))
    dirs.push(
      join(lastTrackersDir, 'default'),
      join(lastTrackersDir, 'channels-v2'),
      join(lastTrackersDir, 'linked')
    )
  }
  return dirs
}

export function externalLegacyDirs(
  externalStorage,
  lastTrackersDir,
  lastDefaultFolder,
  extra = []
) {
  const raw = defaultLegacyDirs(lastTrackersDir, lastDefaultFolder, extra)
  return [...new Set(raw.filter((d) => d && d !== externalStorage))]
}

export function createDebouncedUpdate({ hasNode, notifyApi, emit }) {
  let timer = null
  let lastAt = 0
  const trigger = () => {
    if (!hasNode()) return
    notifyApi()
    if (timer) return
    const delay = Date.now() - lastAt < 3000 ? 1500 : 200
    timer = setTimeout(() => {
      timer = null
      if (!hasNode()) return
      lastAt = Date.now()
      emit()
    }, delay)
  }
  trigger.cancel = () => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }
  return trigger
}

export function receiverNodeExtra(opts, seed) {
  return opts
    ? {
        tracker: opts.tracker,
        mnemonic: opts.mnemonic,
        join: opts.join,
        sources: opts.sources,
        relayThrough: opts.relayThrough,
        bootstrap: opts.bootstrap,
        privateRouting: opts.privateRouting,
        metaSources: opts.metaSources,
        p2pOnlyMetadata: opts.p2pOnlyMetadata,
        seedFullMetadata: opts.seedFullMetadata
      }
    : { join: Boolean(seed) }
}

export function rememberLegacyDirs(target, peerStorage, extraDirs = []) {
  const incoming = [peerStorage, ...(Array.isArray(extraDirs) ? extraDirs : [])]
  for (const dir of incoming) {
    if (typeof dir === 'string' && dir && !target.includes(dir)) target.push(dir)
  }
  return target
}

export async function recoverExternalLegacyDirs({
  peerApi,
  castStorage,
  castPeerStorage,
  lastTrackersDir,
  lastDefaultFolder,
  extraLegacyDirs = []
}) {
  if (!peerApi) return false
  const externalStorage = castStorage || castPeerStorage
  if (!externalStorage) return false
  const dirs = externalLegacyDirs(externalStorage, lastTrackersDir, lastDefaultFolder, [
    castPeerStorage,
    ...extraLegacyDirs
  ])
  try {
    return Boolean(await peerApi.state?.external?.recoverFromLegacyStorage?.(dirs))
  } catch (err) {
    console.error('Failed to recover legacy external providers:', err?.message || err)
    return false
  }
}

export async function openOrRecoverPeerApi({
  peerApi,
  openPeerApi,
  node,
  storage,
  castStorage,
  castPeerStorage,
  lastTrackersDir,
  lastDefaultFolder,
  extraLegacyDirs = [],
  listen,
  getCast,
  extraStatus,
  onSourcesChanged,
  onchange
}) {
  const externalStorage = castStorage || storage
  const legacyExternalStorageDirs = externalLegacyDirs(
    externalStorage,
    lastTrackersDir,
    lastDefaultFolder,
    [storage, castPeerStorage, ...extraLegacyDirs]
  )
  if (peerApi) {
    try {
      await peerApi.state?.external?.recoverFromLegacyStorage?.(legacyExternalStorageDirs)
    } catch (err) {
      console.error('Failed to recover legacy external providers:', err?.message || err)
    }
    return peerApi
  }
  return openPeerApi({
    node,
    storage,
    externalStorage,
    legacyExternalStorageDirs,
    preferredPort: API_PORT,
    listen,
    getCast,
    extraStatus,
    onSourcesChanged,
    allowPrivateUrls: true,
    onchange
  })
}

export function createQueue() {
  let turn = Promise.resolve()
  const run = (fn) => {
    const next = turn.then(fn)
    turn = next.catch(() => {})
    return next
  }
  run.idle = () => turn
  return run
}

export function withTimeout(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

export function resolveStartStorageDir({
  opts,
  trackersDir,
  defaultFolder,
  explicitStorageDir = null,
  keepCurrentStorage = false,
  currentStorageDir = null
}) {
  if (keepCurrentStorage) {
    if (!currentStorageDir) throw new Error('No active storage directory to reopen')
    return currentStorageDir
  }
  if (explicitStorageDir) return explicitStorageDir
  return resolveSingleStore(opts, trackersDir, defaultFolder)
}

export function scheduleLegacyMigrate({
  skipAutoMigrate = false,
  opts,
  getNode,
  runningNode,
  storageDir,
  trackersDir,
  defaultFolder,
  delayMs = 1500
}) {
  if (
    skipAutoMigrate ||
    !opts.tracker ||
    runningNode.vaultStatus().locked ||
    !trackersDir ||
    !defaultFolder ||
    defaultFolder === '.'
  ) {
    return false
  }
  const primaryDir = join(trackersDir, defaultFolder)
  if (storageDir === primaryDir || !existsSync(join(primaryDir, 'corestore'))) return false
  setTimeout(() => {
    if (getNode() !== runningNode || runningNode.closing) return
    runningNode
      .migrateLocalLibrary({ legacyDirs: [primaryDir], cleanupGhosts: true })
      .catch(() => {})
  }, delayMs).unref?.()
  return true
}
