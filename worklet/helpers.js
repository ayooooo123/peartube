import { existsSync, lstatSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { logger } from '#logger'
import {
  deriveIdentity,
  deriveIdentityFromSeed,
  normalizeMnemonic,
  validateMnemonic
} from '../src/mnemonic.js'
import { readLegacyIdentity } from '../src/node/migrate-helpers.js'
import { API_PORT, HEX64 } from '../src/protocol.js'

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

export function externalLegacyDirs(
  externalStorage,
  _lastTrackersDir,
  _lastDefaultFolder,
  extra = []
) {
  return [...new Set(extra.filter((d) => d && d !== externalStorage))]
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
  explicitStorageDir = null,
  keepCurrentStorage = false,
  currentStorageDir = null
}) {
  if (keepCurrentStorage) {
    if (!currentStorageDir) throw new Error('No active storage directory to reopen')
    return currentStorageDir
  }
  if (explicitStorageDir) return explicitStorageDir
  return opts.storage
}

// Builds before #769 kept the node in `<root>/trackers/<folder>`. Since #769 every host starts it in `<root>/node`.
// On the first start after that upgrade, this moves the old folder into `node/` whole. A fresh seed cannot write to
// the channel that the settings name. Copying only the seed is not enough either: a granted writer's access lives in
// its writer core, and a founder that appends from an empty genesis core forks the core that its peers hold.
// Returns the folder it moved, or null when `storageDir` is in use or no old folder clearly belongs to this account.
export function adoptLegacyNodeStore(
  storageDir,
  { tracker = '', masterSeed = '', mnemonic = '' } = {}
) {
  if (!storageDir || basename(storageDir) !== 'node' || !isUnusedDir(storageDir)) return null
  const dir = pickLegacyStore(join(dirname(storageDir), 'trackers'), {
    tracker,
    masterSeed,
    mnemonic
  })
  if (!dir) return null
  try {
    if (existsSync(storageDir)) rmdirSync(storageDir)
    renameSync(dir, storageDir)
  } catch (err) {
    logger.warn(`moving the old node store ${dir} failed:`, err?.message || err)
    return null
  }
  logger.info(`moved the old node store ${dir} to ${storageDir}`)
  return dir
}

function isUnusedDir(dir) {
  let stat
  try {
    stat = lstatSync(dir)
  } catch (err) {
    return err?.code === 'ENOENT'
  }
  if (!stat.isDirectory()) return false
  try {
    return readdirSync(dir).length === 0
  } catch (err) {
    logger.warn(`reading ${dir} failed:`, err?.message || err)
    return false
  }
}

// The channel of the account that the start names: its tracker, else its master seed, else its recovery phrase.
// '' when it names none. null when it names one that is not valid, so that no old folder moves for it.
function namedChannel({ tracker, masterSeed, mnemonic }) {
  const key = String(tracker || '')
    .trim()
    .toLowerCase()
  if (key) return HEX64.test(key) ? key : null
  const seed = String(masterSeed || '')
    .trim()
    .toLowerCase()
  if (seed) return HEX64.test(seed) ? channelKeyOf(seed) : null
  const phrase = normalizeMnemonic(mnemonic || '')
  if (!phrase) return ''
  if (!validateMnemonic(phrase)) return null
  const id = deriveIdentity(phrase)
  const channel = id.channelKey
  id.zeroize()
  return channel
}

// The old folder of the account that the start names: the folder named after its channel, as builds before #769
// named it, or else the only one whose identity owns that channel. When the start names no account, the only old
// folder that holds an identity.
function pickLegacyStore(trackersDir, account) {
  const owner = namedChannel(account)
  if (owner === null) return null
  let names
  try {
    names = readdirSync(trackersDir)
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.warn(`reading ${trackersDir} failed:`, err?.message || err)
    return null
  }
  const stores = names.map((name) => join(trackersDir, name)).filter(isNodeStore)
  if (owner) {
    const named = stores.find((dir) => basename(dir) === owner)
    if (named) return named
    const owned = stores.filter((dir) => ownsChannel(dir, owner))
    return owned.length === 1 ? owned[0] : null
  }
  const withIdentity = stores.filter(
    (dir) => existsSync(join(dir, 'identity.json')) || existsSync(join(dir, 'vault.enc'))
  )
  return withIdentity.length === 1 ? withIdentity[0] : null
}

function isNodeStore(dir) {
  const name = basename(dir)
  if (name === 'node' || name === 'cast') return false
  try {
    return lstatSync(dir).isDirectory() && lstatSync(join(dir, 'corestore')).isDirectory()
  } catch {
    return false
  }
}

function ownsChannel(dir, key) {
  const { founded, channelKey, seed, errors } = readLegacyIdentity(dir)
  if (errors.length > 0) return false
  return founded === key || channelKey === key || (seed !== '' && channelKeyOf(seed) === key)
}

function channelKeyOf(seed) {
  const id = deriveIdentityFromSeed(seed)
  const key = id.channelKey
  id.zeroize()
  return key
}
