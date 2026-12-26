// The app's P2P worker: a Bare worklet running the same core as the relay.
// Every app (Mac, Android phone and TV, iOS) talks to it over Bare.IPC using
// multiplexed binary HRPC (`worklet/hrpc-server.js` + `spec/ipc-hrpc/`) with direct
// MediaSession byte streaming (`mediaOpen`/`mediaRead`/`mediaClose`) and PeerCommands
// (`controlCall`/`controlStream`/`artGet`) — binding zero loopback TCP ports at startup.
// An ephemeral HTTP bridge is bound lazily only when an external/Discover proxy stream
// or Google Cast (Chromecast) session requires an HTTP URL.
// Host events {event, ...} are dispatched on Bare's 'appEvent' channel; iOS
// uses this for the system Bonjour adapter without raw multicast sockets.
// 'update' means the tracker, the peer set or LAN discovery changed. 'sources' carries the followed channels as
// settings.json stores them ({key, kind, alias}; the node's own channel excluded). start and
// status return the core's status plus `lan` (see lanNote).
// Some of LAN discovery's dependencies use the global `process`, which Bare
// only has once bare-process/global has run. Imports load in order.
import 'bare-process/global'
import os from 'bare-os'
import runtime from 'bare-stow-runtime'
import Suspendify from 'suspendify'
import { logger } from '#logger'
import { createNode, diagnosticsReport, followedSources, idleStatus } from '../src/index.js'
import { parseUri } from '../src/protocol.js'
import { nodeOptions, normalizeAppSettings } from '../src/app-settings.js'
import { openPeerApi } from '../src/peer-api.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { createLan, interfaceAdapter, lanAddress } from '../src/lan.js'
import {
  createCastController,
  openReceiverStorage,
  receiverKeyPair,
  resolvePeerStorage
} from '../src/cast.js'
import {
  createDebouncedUpdate,
  createQueue,
  ipv4s,
  noteFor,
  openOrRecoverPeerApi,
  openStartStorage,
  receiverNodeExtra,
  recoverExternalLegacyDirs,
  rememberLegacyDirs,
  resolveStartStorageDir,
  withDownload as formatDownload,
  withTimeout
} from './helpers.js'
import { createProtocolBridge } from './hrpc-server.js'
import { createNodeMethods } from './node-methods.js'
import './addons.js'

let bridge = null
let node = null
let mediaSessions = null
let peerCommands = null
// The settings the last start was given: a form saved while no node runs still keeps channel names.
let lastSettings = null
let lastTrackersDir = null
let lastDefaultFolder = null
let peerApi = null
let apiUrl = null
let cast = null
let castStorage = null
let castPeerStorage = null
const extraLegacyDirs = []
// Who opened `node`: 'app' (start) or 'receiver' (a cast call before any start, as on a TV box).
let nodeOwner = null
let currentStorageDir = null
const serial = createQueue()
const serialLan = createQueue()

// Any peer can publish a title with a lone surrogate, which serde_json rejects.
const send = (msg) => bridge?.send(msg)
const update = createDebouncedUpdate({
  hasNode: () => Boolean(node),
  notifyApi: () => peerApi?.notify('update'),
  emit: () => send({ event: 'update' })
})
const sendCast = () => {
  peerApi?.notify('cast')
  if (cast) send({ event: 'cast', cast: cast.status() })
}

// The old swarm's listener goes first: closing it fires 'update' per connection.
// A closed tracker stops calling onchange on its own.
async function close() {
  update.cancel()
  const open = node
  const openMedia = mediaSessions
  const openApi = peerApi
  const openCast = cast
  node = null
  mediaSessions = null
  peerCommands = null
  peerApi = null
  apiUrl = null
  cast = null
  nodeOwner = null
  currentStorageDir = null
  lanHost = null
  lanError = null
  lanNote = null
  if (openMedia)
    await openMedia.abortAll().catch((err) => {
      void err
    })
  if (openCast) await openCast.close().catch(() => {})
  if (openApi)
    await openApi
      .close()
      .catch((err) => console.error('worker peerApi close failed:', err?.message || String(err)))
  if (!open) return
  open.swarm.off('update', update)
  await open.close()
}

// LAN discovery (src/lan.js) binds to this device's Wi-Fi or Ethernet address,
// which changes as the device moves between networks. moveLan rebinds it to
// the current address, or stops it when there is none, when it is off, or
// while the app is in the background. It runs on start, on resume and every
// few seconds, inside serial. lanNote tells the status line what it is doing:
// on <address>, paused, failed on <address>, or found no Wi-Fi address (with
// the addresses it did see). It is null while LAN discovery is off.
let lanWanted = false
let lanHost = null
let lanError = null
let lanNote = null
// Every node this worklet opens. The Android TV app starts it with `--receiver` (ReceiverWorker.kt) and never suspends
// it, so each of its nodes (guest, linked or the receiver's own) may free partly dead blob files with copies of minutes.
const workletNode = { worklet: true, suspendable: Bare.argv?.includes('--receiver') !== true }
let suspended = false

function currentDeviceIp() {
  if (suspended) return null
  try {
    return lanAddress(os.networkInterfaces())
  } catch {
    return null
  }
}

async function moveLan() {
  let host = null
  let seen = ''
  const liveIp = currentDeviceIp()
  if (node && lanWanted && !suspended) {
    try {
      const interfaces = os.networkInterfaces()
      host = lanAddress(interfaces)
      seen = ipv4s(interfaces)
    } catch (err) {
      seen = `cannot list interfaces (${err.message})`
    }
  }
  // Compared with what is bound, not with the last attempt: a failed bind is retried on the next tick.
  const target = node
  const bound = target?.hasLan() ? lanHost : null
  if (target && host !== bound) {
    lanHost = host
    lanError = null
    try {
      await withTimeout(
        target.setLan(
          host && ((keyPair) => createLan({ host, keyPair, adapter: interfaceAdapter(host) }))
        ),
        5_000,
        'LAN rebind timed out'
      )
    } catch (err) {
      lanError = err.message
    }
  }
  if (cast) await cast.setLanHost(liveIp).catch(() => {})
  const note = noteFor({ node, lanWanted, suspended, lanHost, lanError, seen })
  if (note !== lanNote) {
    lanNote = note
    update()
  }
}

// Every node goes live here, so none misses the update listener or a suspend that came while it was opening.
function attachNode(next, owner) {
  node = next
  nodeOwner = owner
  mediaSessions = createMediaSessionManager({
    getStore: () => next.openStoreSession(),
    resolveBlob: next.resolveBlob,
    findEntry: (key) => next.findEntry(key),
    windowBytes: next.blobWindowBytes
  })
  next.registerMediaSessions?.(mediaSessions)
  peerCommands = createPeerCommands(() => peerApi?.state || null, {
    ensureHttpBridge: (opts) => peerApi?.ensureHttpBridge?.(opts),
    notify: (ev = 'update') => {
      peerApi?.notify?.(ev)
      if (ev === 'update') update()
    }
  })
  node.swarm.on('update', update)
  node.onAccountChange?.(() => send({ event: 'account' }))
  node.onPairChange?.((pair) => send({ event: 'pair', pair }))
  node.onPairEvent?.((pairEvent) => send({ event: 'pairEvent', pairEvent }))
  if (suspended) node.suspend().catch(fatal)
}

const isHrpcClient = () => bridge?.getMode() === 'hrpc'

const externalCtx = () => ({
  peerApi,
  castStorage,
  castPeerStorage,
  lastTrackersDir,
  lastDefaultFolder,
  extraLegacyDirs
})

async function openNodePeerApi(storage) {
  peerApi = await openOrRecoverPeerApi({
    ...externalCtx(),
    openPeerApi,
    node,
    storage,
    listen: !isHrpcClient(),
    getCast: () => cast,
    extraStatus: (url) => ({ lan: lanNote, apiUrl: url, lanStats: node?.lanStats?.() ?? null }),
    onSourcesChanged: (list) => send({ event: 'sources', sources: followedSources(list) }),
    onchange: update
  })
  apiUrl = peerApi.url
  return peerApi
}

// A receiver's own node, when no start opened one. Runs inside serial, so it never races a start.
async function openReceiverNode(receiverOpts = null) {
  if (node) {
    try {
      await openNodePeerApi(await resolvePeerStorage(castPeerStorage, castStorage))
      return node
    } catch (err) {
      await close().catch(() => {})
      throw err
    }
  }
  const peerDir = await resolvePeerStorage(castPeerStorage, castStorage)
  openReceiverStorage(peerDir)
  const {
    settings = null,
    normalizedSettings = null,
    vaultKey = null,
    masterSeed = null,
    guest = false
  } = receiverOpts || {}
  let opts = null
  const cleanSettings = normalizedSettings || (settings ? normalizeAppSettings(settings) : null)
  if (cleanSettings) {
    lastSettings = cleanSettings
    opts = nodeOptions(
      { ...lastSettings, masterSeed: masterSeed || settings?.masterSeed },
      { trackersDir: peerDir, defaultFolder: '.' }
    )
  }
  const seed = opts ? opts.masterSeed : masterSeed || null
  const extra = receiverNodeExtra(opts, seed)
  // Under the receiver's saved key, so the senders that paired with this TV find it again after a restart.
  attachNode(
    await createNode({
      storage: peerDir,
      masterSeed: seed,
      vaultKey: vaultKey || null,
      guest: Boolean(guest),
      onchange: update,
      ...workletNode,
      streamServer: !isHrpcClient(),
      keyPair: receiverKeyPair(castStorage),
      ...extra
    }),
    'receiver'
  )
  currentStorageDir = peerDir
  try {
    // A TV box has little storage to spare: keep a small rolling window of
    // whatever it is playing instead of the whole film.
    node.setCacheMaxBytes(opts ? opts.cacheMaxGb * 1e9 : 2 * 1e9)
    lanWanted = opts ? opts.lan : true
    await moveLan()
    await openNodePeerApi(peerDir)
    return node
  } catch (err) {
    await close().catch(() => {})
    throw err
  }
}

async function ensureCast() {
  if (!castStorage) throw new Error('The app must send init with its cast storage first')
  if (cast) return cast
  const c = (cast = createCastController({
    storage: castStorage,
    getNode: () => node,
    ensureNode: () => serial(openReceiverNode),
    getLanHost: currentDeviceIp,
    onchange: sendCast
  }))
  await c.setLanHost(currentDeviceIp()).catch(() => {})
  // A close (a start, or a receiver moving its storage) during those awaits retired this controller.
  return cast === c ? c : ensureCast()
}

// A sender reaches a TV on the LAN first, so pairing, casting and attaching turn LAN discovery on.
async function castOnLan() {
  const c = await ensureCast()
  if (node && !node.privateRouting && !lanWanted) {
    lanWanted = true
    await serialLan(moveLan).catch(() => {})
  } else {
    await c.setLanHost(currentDeviceIp()).catch(() => {})
  }
  return c
}

const withDownload = (e) => formatDownload(apiUrl, e)

const report = () => ({
  ...(node ? node.status() : idleStatus()),
  lan: lanNote,
  apiUrl,
  ...(currentStorageDir ? { storageDir: currentStorageDir } : {})
})

// Reads wait for a queued start or stop, so they never see the node being replaced.
async function current() {
  await serial.idle()
  if (!node) throw new Error('Not started')
  return node
}

const methods = {
  // Sent once, right after the host spawns the worklet: where this device keeps its TV pairings, so casting works
  // before (and between) node starts.
  init: ({ castStorage: castDir, peerStorage = null, legacyExternalStorageDirs = [] } = {}) =>
    serial(async () => {
      if (castDir) castStorage = castDir
      if (peerStorage) castPeerStorage = peerStorage
      rememberLegacyDirs(extraLegacyDirs, peerStorage, legacyExternalStorageDirs)
      await recoverExternalLegacyDirs(externalCtx())
      return { ok: true }
    }),
  // `settings` is the app's settings.json as saved; `trackersDir` and `defaultFolder` say where this platform keeps
  // its node folders.
  start: ({
    trackersDir,
    defaultFolder,
    settings,
    vaultKey = null,
    masterSeed = null,
    useReceiverKey = false,
    guest = false,
    replaceAccount = false,
    peerStorage = null,
    legacyExternalStorageDirs = [],
    storageDir: explicitStorageDir = null,
    keepCurrentStorage = false
  }) =>
    serial(async () => {
      if (peerStorage) castPeerStorage = peerStorage
      rememberLegacyDirs(extraLegacyDirs, peerStorage, legacyExternalStorageDirs)
      const nextSettings = normalizeAppSettings(settings)
      const given = { ...nextSettings, masterSeed: masterSeed || settings?.masterSeed }
      const dirs = { trackersDir: trackersDir || '', defaultFolder: defaultFolder || '' }
      const opts = nodeOptions(given, dirs)
      const storageDir = resolveStartStorageDir({
        opts,
        explicitStorageDir,
        keepCurrentStorage,
        currentStorageDir
      })
      const carryVaultKey =
        !vaultKey && node && !node.vaultStatus().locked ? node.reopenVaultKey?.() || null : null
      lastTrackersDir = trackersDir || null
      lastDefaultFolder = defaultFolder || null
      await close()
      // A guest start stays a guest: the host chose it because node/ held no account.
      const adopt = !keepCurrentStorage && !guest
      openStartStorage(storageDir, adopt && { ...opts, masterSeed: masterSeed || opts.masterSeed })
      lastSettings = nextSettings
      const startOptions = {
        storage: storageDir,
        tracker: opts.tracker,
        mnemonic: opts.mnemonic,
        masterSeed: masterSeed || opts.masterSeed || null,
        vaultKey: vaultKey || carryVaultKey || null,
        bestEffortVaultKey: Boolean(!vaultKey && carryVaultKey),
        join: opts.join,
        found: Boolean(settings?.found),
        replaceAccount: replaceAccount === true,
        guest: Boolean(guest),
        sources: opts.sources,
        relayThrough: opts.relayThrough,
        bootstrap: opts.bootstrap,
        privateRouting: opts.privateRouting,
        metaSources: opts.metaSources,
        p2pOnlyMetadata: opts.p2pOnlyMetadata,
        seedFullMetadata: opts.seedFullMetadata,
        keyPair: useReceiverKey && castStorage ? receiverKeyPair(castStorage) : null,
        ...workletNode,
        streamServer: !isHrpcClient(),
        onchange: update
      }
      return createNode(startOptions, async (opened) => {
        try {
          attachNode(opened, 'app')
          currentStorageDir = storageDir
          send({ event: 'vault', vault: opened.vaultStatus() })
          // Bound playback caching: one watched 4K remux used to fill the disk.
          opened.setCacheMaxBytes(opts.cacheMaxGb * 1e9)
          lanWanted = opts.lan
          await moveLan()
          await openNodePeerApi(storageDir)
          if (node !== opened) return { ...report(), discoveredSources: [] }
          const discovered = await opened.discoveredSources()
          return { ...report(), discoveredSources: discovered }
        } catch (err) {
          await close().catch((closeError) => {
            console.error('Failed to close rejected start:', closeError?.message)
          })
          throw err
        }
      })
    }),
  // A settings form's fields (or a saved settings.json) as complete settings, or the first field error. A channel the
  // running node follows (or, with no node, the last start named) keeps its name when the form lists it without one.
  normalizeSettings: async ({ settings, requireChannel = false }) =>
    normalizeAppSettings(settings, {
      requireChannel,
      previous: node ? { sources: node.listSources() } : lastSettings
    }),
  // Settings > Share diagnostics. Never waits on `serial`, so it answers while a start or a call hangs there.
  diagnostics: async () => diagnosticsReport(peerApi?.state || { node }, { nodeOwner, suspended }),
  // The app asks for status the moment Settings opens, which can be before a queued start has
  // finished: answer with an empty node rather than throwing into the UI.
  status: async () => {
    await serial.idle()
    if (!node) return { ...report(), discoveredSources: [] }
    return { ...report(), discoveredSources: await node.discoveredSources() }
  },
  // Before the first start (no channel yet) a channel link is only parsed: the app saves it and starts.
  openUri: async ({ uri }) => {
    const parsed = parseUri(uri)
    if (parsed.action === 'receiver') {
      const receiver = await (await ensureCast()).pairReceiver({ uri: uri.trim() })
      return { action: 'receiver', receiver }
    }
    await serial.idle()
    if (!node && parsed.action === 'source')
      return {
        action: 'source',
        source: { key: parsed.key, kind: parsed.kind, alias: parsed.alias }
      }
    const res = await (await current()).openUri(uri)
    return res.entry ? { ...res, entry: withDownload(res.entry) } : res
  },
  ...createNodeMethods({
    current,
    send,
    update,
    withDownload,
    getPeerApi: () => peerApi,
    ensureCast,
    castOnLan,
    getStorageContext: () => ({ trackersDir: lastTrackersDir, castDir: castStorage })
  }),
  // The TV receiver's start: `peerStorage` (or a folder beside the cast storage) holds the films it plays.
  receiverStart: ({
    peerStorage = null,
    name = 'PearTube TV',
    openAuth = false,
    settings = null,
    vaultKey = null,
    masterSeed = null,
    guest = false
  } = {}) =>
    serial(async () => {
      if (!castStorage) throw new Error('The app must send init with its cast storage first')
      const normalizedSettings = settings ? normalizeAppSettings(settings) : null
      const nextPeer = peerStorage || castPeerStorage
      if (
        cast &&
        nextPeer &&
        nextPeer !== castPeerStorage &&
        nodeOwner === 'receiver' &&
        cast.status().receiverMode?.state?.status === 'idle'
      ) {
        await close()
      }
      if (nextPeer) {
        castPeerStorage = nextPeer
        rememberLegacyDirs(extraLegacyDirs, nextPeer)
      }
      const c = await ensureCast()
      // Already inside serial: open the node here, so the controller's ensureNode (which queues) is never needed.
      await openReceiverNode({ settings, normalizedSettings, vaultKey, masterSeed, guest })
      const info = await c.startLocalReceiver({
        name,
        openAuth,
        peerStorage: castPeerStorage,
        onCommand: async (command) => send({ event: 'receiverCommand', command })
      })
      return { ...info, apiUrl }
    })
}

// bare-stow-runtime exits the worker once the host's grace passes (5 s by default: DEFAULT_GRACE in the Android
// host's stow Ipc.kt), so teardown gets the grace minus 1 s to report its own timeout and exit code first.
let teardownMs = 4_000

// Non-fatal background warnings log to native system log and notify the host; keep the
// P2P node alive across transient peer/socket/mDNS errors instead of letting
// bare-stow-runtime tear down RocksDB and exit the worklet.
const fatal = (err) => {
  console.error('worker fatal:', err?.stack || err)
  logger.error('worker fatal: %s', err?.stack || err)
  send({ event: 'fatal', error: String(err?.message || err) })
}

const suspendState = new Suspendify({
  suspend: async () => {
    suspended = true
    peerApi?.suspend?.()
    mediaSessions?.suspend?.()
    await serialLan(moveLan).catch(() => {})
    await serial(() => node?.suspend())
  },
  resume: async () => {
    suspended = false
    peerApi?.resume?.()
    mediaSessions?.resume?.()
    await serial(() => node?.resume())
    serialLan(moveLan).catch(fatal)
  }
})
// Start suspending immediately so swarm + RocksDB flock close well inside Bare's linger deadline;
// Suspendify still serializes rapid suspend/resume transitions cleanly.
Bare.on('suspend', () => suspendState.suspend(0).catch(fatal))
Bare.on('resume', () => suspendState.resume().catch(fatal))

function start({ ipc: channel }, ready) {
  bridge = createProtocolBridge(channel, {
    workerMethods: methods,
    getPeerCommands: () => peerCommands,
    getMediaSessions: () => mediaSessions,
    onHostEvent: (msg) => Bare.emit('appEvent', msg)
  })
  const lanTimer = setInterval(() => serialLan(moveLan).catch(fatal), 10_000)
  let wasTransferring = false
  const transferTimer = setInterval(() => {
    if (!node || suspended) return
    const st = node.status()
    const active = st.downBps > 0 || st.upBps > 0 || st.inflightBlocks > 0
    if (active || wasTransferring) {
      wasTransferring = active
      update()
    }
  }, 2000)
  ready()
  return async function stop() {
    clearInterval(lanTimer)
    clearInterval(transferTimer)
    await withTimeout(serial(close), teardownMs, 'worklet teardown')
  }
}

const prevUncaught = new Set(Bare.listeners('uncaughtException'))
const prevRejection = new Set(Bare.listeners('unhandledRejection'))
const stow = runtime.attach(Bare.IPC)
stow.on('configure', ({ grace }) => {
  teardownMs = Math.max(1_000, Number(grace) - 1_000 || 4_000)
})
for (const fn of Bare.listeners('uncaughtException')) {
  if (!prevUncaught.has(fn)) Bare.off('uncaughtException', fn)
}
for (const fn of Bare.listeners('unhandledRejection')) {
  if (!prevRejection.has(fn)) Bare.off('unhandledRejection', fn)
}
Bare.on('uncaughtException', fatal).on('unhandledRejection', fatal)
stow.run(() => start, { ipc: stow })
