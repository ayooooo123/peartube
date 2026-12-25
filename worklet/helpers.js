import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import fsNative from 'fs-native-extensions'
import { logger } from '#logger'
import { deriveIdentityFromSeed, normalizeMnemonic, validateMnemonic } from '../src/mnemonic.js'
import { seedHexFromMnemonic } from '../src/node/identity.js'
import { assertStorageFormat, openStorageFolder } from '../src/node/storage-format.js'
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

// A start's node folder, through the one storage gate: a folder a newer engine wrote is refused before anything
// writes in it. Only then, for a start given `names` (its settings' account, if any), does an old store move in.
export function openStartStorage(storageDir, names = null) {
  openStorageFolder(storageDir, names ? () => adoptLegacyNodeStore(storageDir, names) : null)
}

// Builds before #769 kept the node in `<root>/trackers/<folder>`. Since #769 every host starts it in `<root>/node`.
// On the first start after that upgrade, this moves the old folder into `node/` whole. A fresh seed cannot write to
// the channel that the settings name. Copying only the seed is not enough either: a granted writer's access lives in
// its writer core, and a founder that appends from an empty genesis core forks the core that its peers hold.
// Returns the folder it moved, or null when `storageDir` is in use or no old folder clearly belongs to this account.
// Throws, moving nothing, when the old folder was written by a newer engine (it would become the node's folder) or when
// another process has it open: a start without it would go on with a new writer.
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
  assertStorageFormat(dir)
  const locks = lockStore(dir)
  try {
    if (existsSync(storageDir)) rmdirSync(storageDir)
    renameSync(dir, storageDir)
  } catch (err) {
    logger.warn(`moving the old node store ${dir} failed:`, err?.message || err)
    return null
  } finally {
    locks.forEach((fd) => closeSync(fd))
  }
  logger.info(`moved the old node store ${dir} to ${storageDir}`)
  return dir
}

// Takes the locks that an engine holds on an open store, and returns their files; closing them lets go. Throws when
// another process holds one. On Linux and Android it cannot see the Rust engine's `flock`.
function lockStore(dir) {
  const fds = []
  try {
    for (const name of ['CORESTORE', 'db/LOCK']) {
      const file = join(dir, 'corestore', name)
      if (!existsSync(file)) continue
      const fd = openSync(file, 'r+')
      fds.push(fd)
      if (!fsNative.tryLock(fd)) throw new Error('The old library is open in another process')
    }
    return fds
  } catch (err) {
    fds.forEach((fd) => closeSync(fd))
    throw err
  }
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

// The account that the start names: its channel (the tracker, else the channel of its seed) and the seed that the
// node will load (the master seed, else the one from the recovery phrase). Both '' when it names none. null when a
// name is not valid, so that no old folder moves for it.
function namedAccount({ tracker, masterSeed, mnemonic }) {
  const key = String(tracker || '')
    .trim()
    .toLowerCase()
  if (key && !HEX64.test(key)) return null
  let seed = String(masterSeed || '')
    .trim()
    .toLowerCase()
  if (seed && !HEX64.test(seed)) return null
  const phrase = seed ? '' : normalizeMnemonic(mnemonic || '')
  if (phrase) {
    if (!validateMnemonic(phrase)) return null
    seed = seedHexFromMnemonic(phrase)
  }
  return { channel: key || (seed ? channelKeyOf(seed) : ''), seed }
}

// Where builds before #769 kept a node whose settings named no account: Android, then iOS and the Mac.
const LEGACY_DEFAULT_FOLDERS = ['channels-v2', 'default']

// The old folder whose writer the start goes on with. For a start that names an account: the folder that founded its
// channel, because only that one signs the channel's first log; else the folder those builds opened for the same
// settings (named after the channel, or `linked` for a phrase). Never one whose saved seed the start's seed would
// replace. For a start that names none: the default folder of those builds, else one that founded a channel. A folder
// that only joined one must not open without its key: it would found the channel again, over another device's log.
// Size does not count: a folder can hold most of the titles and still have no writer that works.
function pickLegacyStore(trackersDir, names) {
  const account = namedAccount(names)
  if (!account) return null
  const { channel, seed } = account
  const stores = legacyStores(trackersDir)
  const claims = stores.filter((s) =>
    channel ? s.name === channel || ownsChannel(s, channel) : s.hasIdentity
  )
  const usable = claims.filter((s) =>
    channel
      ? !seed || keepsSeed(s, seed)
      : s.founded !== '' || LEGACY_DEFAULT_FOLDERS.includes(s.name)
  )
  const order = channel ? [channel, 'linked', ...LEGACY_DEFAULT_FOLDERS] : LEGACY_DEFAULT_FOLDERS
  const rank = (s) => {
    const at = order.indexOf(s.name)
    const founder = channel && s.errors.length === 0 && s.founded === channel
    return (at < 0 ? order.length : at) + (founder ? 0 : order.length + 1)
  }
  const [pick] = usable.sort((a, b) => rank(a) - rank(b))
  // Folder names can be channel keys, so this line has only counts.
  if (stores.length > 1 || (claims.length > 0 && !pick)) {
    const unreadable = stores.filter((s) => s.errors.length > 0).length
    logger.info(
      `old node stores: ${stores.length}, of this account: ${claims.length}, unreadable: ${unreadable}, ` +
        `moving: ${pick ? 1 : 0}; the others stay`
    )
  }
  // A start that names no account must not begin a new one beside a store that a newer engine wrote.
  if (!pick && !channel) claims.forEach((s) => assertStorageFormat(s.dir))
  return pick ? pick.dir : null
}

// Every old store folder with its saved identity, in name order.
function legacyStores(trackersDir) {
  let names
  try {
    names = readdirSync(trackersDir).sort()
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.warn(`reading ${trackersDir} failed:`, err?.message || err)
    return []
  }
  return names
    .map((name) => ({ name, dir: join(trackersDir, name) }))
    .filter(({ dir }) => isNodeStore(dir))
    .map((store) => {
      const vaulted = existsSync(join(store.dir, 'vault.enc'))
      const hasIdentity = vaulted || existsSync(join(store.dir, 'identity.json'))
      return { ...store, vaulted, hasIdentity, ...readLegacyIdentity(store.dir) }
    })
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

// The node loads the start's seed over the folder's own (src/node/identity.js), so a folder keeps its account only
// when it holds that same seed, a vault for the same channel, or no seed at all.
function keepsSeed({ vaulted, channelKey, seed: saved, errors }, seed) {
  if (errors.length > 0) return false
  if (vaulted) return channelKey !== '' && channelKey === channelKeyOf(seed)
  return saved === '' || saved === seed
}

function ownsChannel({ founded, channelKey, seed, errors }, key) {
  if (errors.length > 0) return false
  return founded === key || channelKey === key || (seed !== '' && channelKeyOf(seed) === key)
}

function channelKeyOf(seed) {
  const id = deriveIdentityFromSeed(seed)
  const key = id.channelKey
  id.zeroize()
  return key
}
