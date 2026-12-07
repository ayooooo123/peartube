import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { Duplex } from 'streamx'
import HRPC from '../spec/ipc-hrpc/index.js'
import { nodeOptions, normalizeAppSettings } from '../src/app-settings.js'
import { createNode } from '../src/index.js'
import { createProtocolBridge } from '../worklet/hrpc-server.js'
import * as workletHelpers from '../worklet/helpers.js'
import { createNodeMethods } from '../worklet/node-methods.js'

function requireFirstRunHelpers() {
  assert.equal(
    typeof workletHelpers.resolveStartStorageDir,
    'function',
    'worklet/helpers.js must export resolveStartStorageDir'
  )
  assert.equal(
    typeof workletHelpers.scheduleLegacyMigrate,
    'function',
    'worklet/helpers.js must export scheduleLegacyMigrate'
  )
  return {
    createQueue: workletHelpers.createQueue,
    resolveStartStorageDir: workletHelpers.resolveStartStorageDir,
    scheduleLegacyMigrate: workletHelpers.scheduleLegacyMigrate
  }
}

const TEST_WATCH_KEY = 'watch/imdb:tt9900002'

function createPipePair() {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      b.push(chunk)
      cb(null)
    },
    final(cb) {
      b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      a.push(chunk)
      cb(null)
    },
    final(cb) {
      a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

function formatBootstrap(testnet) {
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

/**
 * Mirrors worklet/worker.js lifecycle over a real binary HRPC protocol bridge,
 * using real createNode, Corestore on disk, createNodeMethods, resolveStartStorageDir,
 * and scheduleLegacyMigrate so tests exercise the actual worklet path end-to-end.
 */
function createWorkletSession({ legacyMigrateDelayMs = 80 } = {}) {
  const { createQueue, resolveStartStorageDir, scheduleLegacyMigrate } = requireFirstRunHelpers()
  const [clientStream, serverStream] = createPipePair()
  const events = []
  let node = null
  let currentStorageDir = null
  let lastTrackersDir = null
  let lastDefaultFolder = null
  let lastSettings = null
  let legacyMigrateScheduled = false
  const serial = createQueue()
  let bridge = null

  const send = (msg) => bridge?.send(msg)
  const update = () => send({ event: 'update' })
  const report = () => ({
    ...(node
      ? node.status()
      : {
          guest: false,
          channel: '',
          tracker: '',
          writable: false,
          sources: []
        }),
    ...(currentStorageDir ? { storageDir: currentStorageDir } : {})
  })

  async function closeNode() {
    const open = node
    node = null
    currentStorageDir = null
    if (!open) return
    open.swarm.off('update', update)
    await open.close()
  }

  async function current() {
    await serial.idle()
    if (!node) throw new Error('Not started')
    return node
  }

  const methods = {
    start: ({
      trackersDir,
      defaultFolder = 'channels-v2',
      settings = {},
      vaultKey = null,
      masterSeed = null,
      guest = false,
      storageDir: explicitStorageDir = null,
      keepCurrentStorage = false,
      skipAutoMigrate = false
    }) =>
      serial(async () => {
        const nextSettings = normalizeAppSettings(settings)
        const opts = nodeOptions(
          { ...nextSettings, masterSeed: masterSeed || settings?.masterSeed },
          { trackersDir, defaultFolder }
        )
        const storageDir = resolveStartStorageDir({
          opts,
          trackersDir,
          defaultFolder,
          explicitStorageDir,
          keepCurrentStorage,
          currentStorageDir
        })
        const carryVaultKey =
          !vaultKey && node && !node.vaultStatus().locked ? node.reopenVaultKey?.() || null : null
        lastTrackersDir = trackersDir || null
        lastDefaultFolder = defaultFolder || null
        await closeNode()
        lastSettings = nextSettings
        const nextNode = await createNode({
          storage: storageDir,
          tracker: opts.tracker,
          mnemonic: opts.mnemonic,
          masterSeed: masterSeed || opts.masterSeed || null,
          vaultKey: vaultKey || carryVaultKey || null,
          bestEffortVaultKey: Boolean(!vaultKey && carryVaultKey),
          join: opts.join,
          guest: Boolean(guest),
          sources: opts.sources,
          relayThrough: opts.relayThrough,
          bootstrap: opts.bootstrap,
          privateRouting: opts.privateRouting,
          metaSources: opts.metaSources,
          p2pOnlyMetadata: opts.p2pOnlyMetadata,
          seedFullMetadata: opts.seedFullMetadata,
          worklet: true,
          streamServer: false,
          onchange: update
        })
        node = nextNode
        currentStorageDir = storageDir
        nextNode.swarm.on('update', update)
        nextNode.onAccountChange?.(() => send({ event: 'account' }))
        nextNode.onPairChange?.((pair) => send({ event: 'pair', pair }))
        nextNode.onPairEvent?.((pairEvent) => send({ event: 'pairEvent', pairEvent }))
        send({ event: 'vault', vault: nextNode.vaultStatus() })
        legacyMigrateScheduled = scheduleLegacyMigrate({
          skipAutoMigrate,
          opts,
          getNode: () => node,
          runningNode: nextNode,
          storageDir,
          trackersDir,
          defaultFolder,
          delayMs: legacyMigrateDelayMs
        })
        const discovered = await nextNode.discoveredSources()
        return { ...report(), discoveredSources: discovered }
      }),
    status: async () => {
      await serial.idle()
      if (!node) return { ...report(), discoveredSources: [] }
      return { ...report(), discoveredSources: await node.discoveredSources() }
    },
    ...createNodeMethods({
      current,
      send,
      update,
      withDownload: (entry) => entry,
      getPeerApi: () => null,
      getTrackersContext: () => ({
        trackersDir: lastTrackersDir,
        defaultFolder: lastDefaultFolder
      }),
      ensureCast: async () => {
        throw new Error('cast not configured in worklet E2E harness')
      },
      castOnLan: async () => {
        throw new Error('cast not configured in worklet E2E harness')
      }
    })
  }

  bridge = createProtocolBridge(serverStream, {
    workerMethods: methods,
    getPeerCommands: () => null,
    getMediaSessions: () => null
  })

  const hrpc = new HRPC(clientStream)
  hrpc.onWorkerEvent(({ name, payloadJson }) => {
    let payload = {}
    if (payloadJson) {
      try {
        payload = JSON.parse(payloadJson)
      } catch (err) {
        payload = { parseError: err?.message || String(err), raw: payloadJson }
      }
    }
    events.push({ event: name || '', ...payload })
  })

  async function call(method, params = {}) {
    const res = await hrpc.controlCall({ method, paramsJson: JSON.stringify(params) })
    if (res.error) throw new Error(res.error)
    return res.resultJson ? JSON.parse(res.resultJson) : {}
  }

  async function close() {
    await serial(closeNode)
    clientStream.destroy()
    serverStream.destroy()
  }

  return {
    call,
    events,
    getNode: () => node,
    getStorageDir: () => currentStorageDir,
    wasLegacyMigrateScheduled: () => legacyMigrateScheduled,
    getLastSettings: () => lastSettings,
    waitForEvent: (predicate, opts) => waitFor(() => events.find(predicate), opts),
    close
  }
}

async function waitForLinked(tvSession, phoneSession, { deviceName = 'Living Room TV' } = {}) {
  const started = await tvSession.call('pairStart', { mode: 'candidate', deviceName })
  assert.equal(started.mode, 'candidate')
  assert.ok(started.qrPayload.includes('m=c'), 'QR payload must include m=c')
  assert.match(started.qrPayload, /[?&]pk=[0-9a-f]{64}/, 'QR payload must include 64-hex pk')
  assert.equal(started.shortCode, undefined, 'QR-only candidate invite must omit shortCode')

  const accepted = await phoneSession.call('pairAccept', {
    uri: started.qrPayload,
    phoneName: 'Pixel Phone',
    timeoutMs: 15_000
  })
  assert.equal(accepted.mode, 'candidate')
  assert.match(accepted.sasCode, /^\d{4}$/, 'phone SAS must be 4 digits')

  const tvSasEvent = await tvSession.waitForEvent(
    (ev) => ev.event === 'pairEvent' && ev.pairEvent?.type === 'sas',
    { timeoutMs: 15_000, label: 'TV sas pairEvent' }
  )
  assert.equal(tvSasEvent.pairEvent.code, accepted.sasCode, 'TV and Phone SAS must match')

  const approved = await phoneSession.call('pairApprove', { requestId: accepted.requestId })
  assert.equal(approved.approved, true)
  assert.equal(approved.linked, true)

  const linkedEvent = await tvSession.waitForEvent(
    (ev) => ev.event === 'pairEvent' && ev.pairEvent?.type === 'linked',
    { timeoutMs: 15_000, label: 'TV linked pairEvent' }
  )
  assert.equal(linkedEvent.pairEvent.type, 'linked')
  assert.equal(linkedEvent.pairEvent.reopenNeeded, true)
  assert.match(linkedEvent.pairEvent.channelKey, /^[0-9a-f]{64}$/)
  return { started, accepted, approved, linkedEvent: linkedEvent.pairEvent }
}

test(
  '1. Fresh TV guest boot and cold restart never mint a founder channel',
  { timeout: 45_000 },
  async (t) => {
    requireFirstRunHelpers()
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-guest-'))
    const trackersDir = join(root, 'trackers')
    let session1 = null
    let session2 = null
    t.after(async () => {
      await Promise.allSettled([session1?.close(), session2?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    session1 = createWorkletSession()
    const boot1 = await session1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: true
    })
    assert.equal(boot1.guest, true)
    assert.equal(boot1.channel, '')
    assert.equal(boot1.writable, false)
    assert.ok(boot1.storageDir, 'start report must include storageDir')

    const id1 = await session1.call('identity')
    assert.equal(id1.guest, true)
    assert.equal(id1.channel, '')
    assert.equal(id1.founded, '')
    assert.equal(id1.writable, false)
    assert.equal(existsSync(join(boot1.storageDir, 'identity.json')), false)
    assert.equal(existsSync(join(boot1.storageDir, 'account-store')), false)

    // Cold restart: tear down entire worklet session and open a fresh one on the same disk dir.
    await session1.close()
    session1 = null

    session2 = createWorkletSession()
    const boot2 = await session2.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: true
    })
    assert.equal(boot2.guest, true)
    assert.equal(boot2.channel, '')
    assert.equal(boot2.writable, false)
    assert.equal(boot2.storageDir, boot1.storageDir)

    const id2 = await session2.call('identity')
    assert.equal(id2.guest, true)
    assert.equal(id2.founded, '')
    assert.equal(existsSync(join(boot2.storageDir, 'identity.json')), false)
    assert.equal(existsSync(join(boot2.storageDir, 'account-store')), false)
  }
)

test(
  '2. Full phone-scans-TV QR-only link with S4 skipAutoMigrate, S6 Keep separate, and cold restart',
  { timeout: 60_000 },
  async (t) => {
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const bootstrap = formatBootstrap(testnet)
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-keep-sep-'))
    const tvTrackersDir = join(root, 'tv-trackers')
    const phoneTrackersDir = join(root, 'phone-trackers')
    const tvLinkedDir = join(tvTrackersDir, 'linked')
    let tv1 = null
    let tv2 = null
    let phone = null
    t.after(async () => {
      await Promise.allSettled([tv1?.close(), tv2?.close(), phone?.close(), testnet.destroy()])
      rmSync(root, { recursive: true, force: true })
    })

    // Seed a legacy guest store in defaultFolder (channels-v2) with a local guest clip.
    const guestSeedSession = createWorkletSession()
    try {
      await guestSeedSession.call('start', {
        trackersDir: tvTrackersDir,
        defaultFolder: 'channels-v2',
        settings: { join: false, bootstrap: [] },
        guest: true
      })
      await guestSeedSession
        .getNode()
        .publish(
          { id: 'imdb:tt9900001', title: 'Guest Local Film', file: 'guest.mp4' },
          Readable.from([b4a.from('guest-local-bytes')])
        )
    } finally {
      await guestSeedSession.close()
    }

    // Boot Phone with a founded Account B.
    phone = createWorkletSession()
    await phone.call('start', {
      trackersDir: phoneTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: false
    })
    const phoneIdentity = await phone.call('identity')
    assert.match(phoneIdentity.channel, /^[0-9a-f]{64}$/)
    await phone.call('accountPut', {
      key: TEST_WATCH_KEY,
      value: { position: 120, duration: 1800 }
    })

    // Boot TV in guest mode on its active store (distinct from defaultFolder so scheduleLegacyMigrate would fire if not suppressed).
    tv1 = createWorkletSession({ legacyMigrateDelayMs: 60 })
    const guestStart = await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: true,
      storageDir: tvLinkedDir
    })
    assert.equal(guestStart.guest, true)
    assert.equal(guestStart.storageDir, tvLinkedDir)

    // Full QR-only candidate pairing over real HyperDHT testnet.
    const { linkedEvent } = await waitForLinked(tv1, phone)
    assert.equal(linkedEvent.channelKey, phoneIdentity.channel)

    // S4 reopen: keepCurrentStorage=true + skipAutoMigrate=true must suppress scheduleLegacyMigrate.
    const linkedReport = await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: true, bootstrap },
      guest: false,
      keepCurrentStorage: true,
      skipAutoMigrate: true
    })
    assert.equal(linkedReport.storageDir, tvLinkedDir)
    assert.equal(tv1.wasLegacyMigrateScheduled(), false, 'S4 skipAutoMigrate must suppress timer')

    // Wait well past the 60ms legacy migrate delay to prove zero auto-migration occurred.
    await new Promise((resolve) => setTimeout(resolve, 200))
    const tvLinkedId = await tv1.call('identity')
    assert.equal(tvLinkedId.guest, false)
    assert.equal(tvLinkedId.channel, phoneIdentity.channel)
    assert.equal(tvLinkedId.writable, true)
    const guestHitsBeforeRestart = await tv1.call('search', { id: 'imdb:tt9900001' })
    assert.equal(
      guestHitsBeforeRestart.length,
      0,
      'S6 Keep separate must NOT auto-migrate guest library into Account B'
    )

    // Cold restart with pinned linkedStorageDir + skipAutoMigrate=true:
    // even when settings.json lost its tracker (empty tracker), pinned storageDir boots Account B
    // from identity.json and still suppresses auto-migration of the separate guest store.
    await tv1.close()
    tv1 = null

    tv2 = createWorkletSession({ legacyMigrateDelayMs: 60 })
    const restartReport = await tv2.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: '', join: false, bootstrap: [] },
      guest: false,
      storageDir: linkedReport.storageDir,
      skipAutoMigrate: true
    })
    assert.equal(restartReport.storageDir, tvLinkedDir)
    assert.equal(tv2.wasLegacyMigrateScheduled(), false)
    await new Promise((resolve) => setTimeout(resolve, 200))

    const tvRestartId = await tv2.call('identity')
    assert.equal(tvRestartId.guest, false)
    assert.equal(tvRestartId.channel, phoneIdentity.channel)
    const guestHitsAfterRestart = await tv2.call('search', { id: 'imdb:tt9900001' })
    assert.equal(
      guestHitsAfterRestart.length,
      0,
      'Cold restart with pinned storageDir must still keep guest data separate'
    )

    // Also verify resolveStartStorageDir keeps pinned linkedStorageDir even when tracker is set
    // (matching TvFirstRunLogic.resolveBootSettings overriding any stale settings.json tracker).
    const restartWithTracker = await tv2.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: false, bootstrap: [] },
      guest: false,
      storageDir: linkedReport.storageDir,
      skipAutoMigrate: true
    })
    assert.equal(restartWithTracker.storageDir, tvLinkedDir)
    assert.equal(tv2.wasLegacyMigrateScheduled(), false)
    assert.equal((await tv2.call('identity')).channel, phoneIdentity.channel)
  }
)

test(
  '3. Full phone-scans-TV QR-only link with S6 explicit import survives cold restart',
  { timeout: 60_000 },
  async (t) => {
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const bootstrap = formatBootstrap(testnet)
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-import-'))
    const tvTrackersDir = join(root, 'tv-trackers')
    const phoneTrackersDir = join(root, 'phone-trackers')
    const guestDefaultDir = join(tvTrackersDir, 'channels-v2')
    const tvLinkedDir = join(tvTrackersDir, 'linked')
    let tv1 = null
    let tv2 = null
    let phone = null
    t.after(async () => {
      await Promise.allSettled([tv1?.close(), tv2?.close(), phone?.close(), testnet.destroy()])
      rmSync(root, { recursive: true, force: true })
    })

    // Create local guest content in defaultFolder.
    const guestSeed = createWorkletSession()
    try {
      await guestSeed.call('start', {
        trackersDir: tvTrackersDir,
        defaultFolder: 'channels-v2',
        settings: { join: false, bootstrap: [] },
        guest: true
      })
      await guestSeed
        .getNode()
        .publish(
          { id: 'imdb:tt9900010', title: 'Guest Movie To Import', file: 'import.mp4' },
          Readable.from([b4a.from('guest-import-video-payload')])
        )
    } finally {
      await guestSeed.close()
    }

    // Boot Phone with a founded Account B.
    phone = createWorkletSession()
    await phone.call('start', {
      trackersDir: phoneTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: false
    })
    const phoneIdentity = await phone.call('identity')

    // Boot TV in guest mode on tvLinkedDir, link to Phone, reopen with skipAutoMigrate=true.
    tv1 = createWorkletSession({ legacyMigrateDelayMs: 60 })
    await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: true,
      storageDir: tvLinkedDir
    })
    const { linkedEvent } = await waitForLinked(tv1, phone)
    await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: true, bootstrap },
      guest: false,
      keepCurrentStorage: true,
      skipAutoMigrate: true
    })

    // Before S6 explicit import, guest movie is absent from Account B.
    assert.equal((await tv1.call('search', { id: 'imdb:tt9900010' })).length, 0)

    // S6 explicit import: migrateLocalLibrary + persist guest watch progress into account store.
    const mig = await tv1.call('migrateLocalLibrary', {
      legacyDirs: [guestDefaultDir],
      cleanupGhosts: false
    })
    assert.ok(mig.migrated >= 1, `expected >=1 migrated entry, got ${JSON.stringify(mig)}`)
    await tv1.call('accountPut', {
      key: 'watch/imdb:tt9900010',
      value: { position: 420, duration: 3600 }
    })

    const hits = await tv1.call('search', { id: 'imdb:tt9900010' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].title, 'Guest Movie To Import')
    assert.equal(
      existsSync(join(guestDefaultDir, 'corestore')),
      true,
      'explicit import must be non-destructive to the original guest corestore'
    )

    // Cold restart TV worklet and confirm imported catalog + account watch state survive.
    await tv1.close()
    tv1 = null

    tv2 = createWorkletSession({ legacyMigrateDelayMs: 60 })
    await tv2.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: false, bootstrap: [] },
      guest: false,
      storageDir: tvLinkedDir,
      skipAutoMigrate: true
    })
    const tv2Id = await tv2.call('identity')
    assert.equal(tv2Id.channel, phoneIdentity.channel)
    const persistedHits = await tv2.call('search', { id: 'imdb:tt9900010' })
    assert.equal(persistedHits.length, 1)
    assert.equal(persistedHits[0].title, 'Guest Movie To Import')
    const savedWatch = await tv2.call('accountGet', { key: 'watch/imdb:tt9900010' })
    assert.equal(savedWatch?.value?.position, 420)
    assert.equal(savedWatch?.value?.duration, 3600)
  }
)

test(
  '4. Guest starts a new standalone channel via ensureVault and persists across cold restart',
  { timeout: 45_000 },
  async (t) => {
    requireFirstRunHelpers()
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-standalone-'))
    const trackersDir = join(root, 'trackers')
    let tv1 = null
    let tv2 = null
    t.after(async () => {
      await Promise.allSettled([tv1?.close(), tv2?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    tv1 = createWorkletSession()
    const guestStart = await tv1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: true
    })
    assert.equal(guestStart.guest, true)
    await tv1
      .getNode()
      .publish(
        { id: 'imdb:tt9900020', title: 'Guest Before New Channel', file: 'before.mp4' },
        Readable.from([b4a.from('before-new-channel-bytes')])
      )
    assert.equal(existsSync(join(guestStart.storageDir, 'identity.json')), false)

    // User picks "Start a new channel" -> ensureVault + reopen non-guest + zero-copy migrate.
    const ensured = await tv1.call('ensureVault')
    assert.match(ensured.channelKey, /^[0-9a-f]{64}$/)
    assert.equal(ensured.reopenNeeded, true)

    await tv1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: false,
      keepCurrentStorage: true,
      skipAutoMigrate: true
    })
    const mig = await tv1.call('migrateLocalLibrary', { cleanupGhosts: true })
    assert.equal(mig.zeroCopy, 1)

    const id1 = await tv1.call('identity')
    assert.equal(id1.guest, false)
    assert.equal(id1.founded, ensured.channelKey)
    assert.equal(id1.writable, true)
    assert.equal((await tv1.call('search', { id: 'imdb:tt9900020' })).length, 1)

    // Cold restart TV worklet and verify standalone founder channel + adopted library persist.
    await tv1.close()
    tv1 = null

    tv2 = createWorkletSession()
    await tv2.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: false
    })
    const id2 = await tv2.call('identity')
    assert.equal(id2.guest, false)
    assert.equal(id2.channel, ensured.channelKey)
    assert.equal(id2.founded, ensured.channelKey)
    assert.equal(id2.writable, true)
    const rows = await tv2.call('search', { id: 'imdb:tt9900020' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].title, 'Guest Before New Channel')
  }
)

test(
  '5. Negative and recovery flows: tampered pk, 1-offer cap, cancel+restart, and peer-seed upgrade',
  { timeout: 60_000 },
  async (t) => {
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const bootstrap = formatBootstrap(testnet)
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-neg-'))
    const tvTrackersDir = join(root, 'tv-trackers')
    const phone1Dir = join(root, 'phone-1')
    const phone2Dir = join(root, 'phone-2')
    const legacyPeerSeedDir = join(root, 'peer-seed')
    let tv = null
    let phone1 = null
    let phone2 = null
    let upgradeTv = null
    t.after(async () => {
      await Promise.allSettled([
        tv?.close(),
        phone1?.close(),
        phone2?.close(),
        upgradeTv?.close(),
        testnet.destroy()
      ])
      rmSync(root, { recursive: true, force: true })
    })

    tv = createWorkletSession()
    await tv.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: true
    })
    phone1 = createWorkletSession()
    await phone1.call('start', {
      trackersDir: phone1Dir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: false
    })
    phone2 = createWorkletSession()
    await phone2.call('start', {
      trackersDir: phone2Dir,
      defaultFolder: 'channels-v2',
      settings: { join: true, bootstrap },
      guest: false
    })

    // (a) Tampered pk in candidate QR must be rejected by phone1 without linking TV.
    const started1 = await tv.call('pairStart', { mode: 'candidate', deviceName: 'Neg TV' })
    const pkMatch = started1.qrPayload.match(/([?&]pk=)([0-9a-f]{64})/)
    assert.ok(pkMatch, 'expected pk in QR payload')
    const origPk = pkMatch[2]
    const flippedFirst = origPk[0] === 'a' ? 'b' : 'a'
    const tamperedQr = started1.qrPayload.replace(
      `${pkMatch[1]}${origPk}`,
      `${pkMatch[1]}${flippedFirst}${origPk.slice(1)}`
    )
    await assert.rejects(
      phone1.call('pairAccept', { uri: tamperedQr, phoneName: 'Phone 1', timeoutMs: 3_000 }),
      /./,
      'tampered pk QR must fail pairAccept'
    )
    assert.equal((await tv.call('identity')).guest, true)

    // (b) 1-offer cap: phone1 reaches SAS; concurrent second offer from phone2 is rejected.
    const acc1 = await phone1.call('pairAccept', {
      uri: started1.qrPayload,
      phoneName: 'Phone 1',
      timeoutMs: 15_000
    })
    assert.match(acc1.sasCode, /^\d{4}$/)
    await assert.rejects(
      phone2.call('pairAccept', {
        uri: started1.qrPayload,
        phoneName: 'Phone 2',
        timeoutMs: 4_000
      }),
      /offer|busy|already|timeout|rejected|closed|failed/i,
      'second concurrent offer must be rejected by 1-offer cap'
    )

    // (c) TV pairCancel aborts cleanly and subsequent pairStart links cleanly with phone1.
    await tv.call('pairCancel', { reason: 'user_cancelled' })
    const statusAfterCancel = await tv.call('pairStatus')
    assert.equal(statusAfterCancel.active, false)

    // Cleanly clear phone1's stale pending session before scanning the replacement QR.
    await phone1.call('pairCancel', { reason: 'cancelled' }).catch((err) => {
      void err
    })
    tv.events.length = 0
    const { linkedEvent } = await waitForLinked(tv, phone1, { deviceName: 'Recovered TV' })
    const phone1Id = await phone1.call('identity')
    assert.equal(linkedEvent.channelKey, phone1Id.channel)

    // (d) Upgrade from an external-only peer-seed folder preserves existing store without minting a channel.
    mkdirSync(join(legacyPeerSeedDir, 'corestore'), { recursive: true })
    const markerPath = join(legacyPeerSeedDir, 'external-providers.json')
    writeFileSync(markerPath, JSON.stringify({ provider: 'rd-legacy', preserved: true }))
    upgradeTv = createWorkletSession()
    const upStart = await upgradeTv.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, bootstrap: [] },
      guest: true,
      storageDir: legacyPeerSeedDir
    })
    assert.equal(upStart.guest, true)
    assert.equal(upStart.storageDir, legacyPeerSeedDir)
    assert.equal(existsSync(join(legacyPeerSeedDir, 'identity.json')), false)
    assert.deepEqual(JSON.parse(readFileSync(markerPath, 'utf8')), {
      provider: 'rd-legacy',
      preserved: true
    })
  }
)
