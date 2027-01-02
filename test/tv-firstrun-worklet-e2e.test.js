import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import * as workletHelpers from '../worklet/helpers.js'
import { spawnProductionWorklet as spawnBaseWorklet, withDeadline } from './worklet-harness.js'

const WORKER_URL = new URL('../worklet/worker.js', import.meta.url)
const CLOSE_TIMEOUT_MS = 5_000
const OFFLINE_SETTINGS = { join: false, lan: false, bootstrap: [] }

function requireFirstRunHelpers() {
  assert.equal(
    typeof workletHelpers.resolveStartStorageDir,
    'function',
    'worklet/helpers.js must export resolveStartStorageDir'
  )
  assert.equal(existsSync(fileURLToPath(WORKER_URL)), true, 'worklet/worker.js must exist')
}

const formatBootstrap = (testnet) => testnet.bootstrap.map((b) => `${b.host}:${b.port}`)

async function spawnProductionWorklet(opts = {}) {
  requireFirstRunHelpers()
  const w = await spawnBaseWorklet(opts)
  const { readyCalled, stopWorker, hostListeners } = w._meta
  assert.equal(readyCalled, true, 'production worklet/worker.js must call ready()')
  assert.equal(typeof stopWorker, 'function', 'production worklet/worker.js must return stop()')
  assert.equal(
    typeof hostListeners.configure,
    'function',
    "production worklet/worker.js must read the host's shutdown grace from `configure`"
  )
  return w
}

const startWorklet = (
  w,
  trackersDir,
  { settings = OFFLINE_SETTINGS, guest = false, ...rest } = {}
) => w.call('start', { trackersDir, defaultFolder: 'channels-v2', settings, guest, ...rest })

async function seedPublishedClip(storageDir, { guest = true, id, title, file, payload }) {
  const n = await createNode({ storage: storageDir, guest, join: false, bootstrap: [] })
  try {
    await n.publish({ id, title, file }, Readable.from([b4a.from(payload)]))
    return await n.identity()
  } finally {
    await Promise.allSettled([
      withDeadline(n.close(), CLOSE_TIMEOUT_MS, 'seedPublishedClip node.close()')
    ])
  }
}

async function waitForLinked(tvWorklet, phoneWorklet, { deviceName = 'Living Room TV' } = {}) {
  const started = await tvWorklet.call('pairStart', { mode: 'candidate', deviceName })
  assert.equal(started.mode, 'candidate')
  assert.ok(started.qrPayload.includes('m=c'), 'QR payload must include m=c')
  assert.match(started.qrPayload, /[?&]pk=[0-9a-f]{64}/, 'QR payload must include 64-hex pk')
  assert.equal(started.shortCode, undefined, 'QR-only candidate invite must omit shortCode')

  const accepted = await phoneWorklet.call('pairAccept', {
    uri: started.qrPayload,
    phoneName: 'Pixel Phone',
    timeoutMs: 15_000
  })
  assert.equal(accepted.mode, 'candidate')
  assert.match(accepted.sasCode, /^\d{4}$/, 'phone SAS must be 4 digits')

  const tvSasEvent = await tvWorklet.waitForEvent(
    (ev) => ev.event === 'pairEvent' && ev.pairEvent?.type === 'sas',
    { timeoutMs: 15_000, label: 'TV sas pairEvent' }
  )
  assert.equal(tvSasEvent.pairEvent.code, accepted.sasCode, 'TV and Phone SAS must match')

  const approved = await phoneWorklet.call('pairApprove', { requestId: accepted.requestId })
  assert.equal(approved.approved, true)
  assert.equal(approved.linked, true)

  const linkedEvent = await tvWorklet.waitForEvent(
    (ev) => ev.event === 'pairEvent' && ev.pairEvent?.type === 'linked',
    { timeoutMs: 15_000, label: 'TV linked pairEvent' }
  )
  assert.equal(linkedEvent.pairEvent.type, 'linked')
  assert.equal(linkedEvent.pairEvent.reopenNeeded, true)
  assert.match(linkedEvent.pairEvent.channelKey, /^[0-9a-f]{64}$/)
  return { started, accepted, approved, linkedEvent: linkedEvent.pairEvent }
}

async function setupLinkedTvEnv(t, prefix, clip) {
  requireFirstRunHelpers()
  const testnet = await createTestnet(3)
  const bootstrap = formatBootstrap(testnet)
  const root = mkdtempSync(join(tmpdir(), prefix))
  const tvTrackersDir = join(root, 'tv-trackers')
  const phoneTrackersDir = join(root, 'phone-trackers')
  const guestDefaultDir = join(tvTrackersDir, 'channels-v2')
  const tvLinkedDir = join(tvTrackersDir, 'linked')
  const closers = []
  t.after(async () => {
    await Promise.allSettled([
      ...closers.map((fn) => fn()),
      withDeadline(testnet.destroy(), CLOSE_TIMEOUT_MS, 'testnet.destroy()')
    ])
    rmSync(root, { recursive: true, force: true })
  })

  await seedPublishedClip(guestDefaultDir, { guest: true, ...clip })

  const netSettings = { join: true, lan: false, bootstrap }
  const phone = await spawnProductionWorklet()
  closers.push(() => phone.close())
  await startWorklet(phone, phoneTrackersDir, { settings: netSettings })
  const phoneIdentity = await phone.call('identity')

  const tv1 = await spawnProductionWorklet()
  let tv1Open = true
  closers.push(() => (tv1Open ? tv1.close() : Promise.resolve()))
  const guestStart = await startWorklet(tv1, tvTrackersDir, {
    settings: netSettings,
    guest: true,
    storageDir: tvLinkedDir
  })

  return {
    bootstrap,
    netSettings,
    tvTrackersDir,
    guestDefaultDir,
    tvLinkedDir,
    phone,
    phoneIdentity,
    tv1,
    guestStart,
    async reopenLinked(linkedEvent) {
      return startWorklet(tv1, tvTrackersDir, {
        settings: { tracker: linkedEvent.channelKey, join: true, lan: false, bootstrap },
        guest: false,
        keepCurrentStorage: true,
        skipAutoMigrate: true
      })
    },
    async coldRestartTv(linkedEvent, storageDir = tvLinkedDir) {
      tv1Open = false
      await tv1.close()
      const tv2 = await spawnProductionWorklet()
      closers.push(() => tv2.close())
      const restartReport = await startWorklet(tv2, tvTrackersDir, {
        settings: { tracker: linkedEvent.channelKey, ...OFFLINE_SETTINGS },
        guest: false,
        storageDir,
        skipAutoMigrate: true
      })
      return { tv2, restartReport }
    }
  }
}

test(
  '1. Production worklet/worker.js fresh TV guest boot and cold restart never mint a founder channel',
  { timeout: 45_000 },
  async (t) => {
    requireFirstRunHelpers()
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-guest-'))
    const trackersDir = join(root, 'trackers')
    let tv1 = null
    let tv2 = null
    t.after(async () => {
      await Promise.allSettled([tv1?.close(), tv2?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    tv1 = await spawnProductionWorklet()
    const boot1 = await startWorklet(tv1, trackersDir, { guest: true })
    assert.equal(boot1.guest, true)
    assert.equal(boot1.channel, '')
    assert.equal(boot1.writable, false)
    assert.ok(boot1.storageDir, 'start report must include storageDir')

    const id1 = await tv1.call('identity')
    assert.equal(id1.guest, true)
    assert.equal(id1.channel, '')
    assert.equal(id1.founded, '')
    assert.equal(id1.writable, false)
    assert.equal(existsSync(join(boot1.storageDir, 'identity.json')), false)
    assert.equal(existsSync(join(boot1.storageDir, 'account-store')), false)

    await tv1.close()
    tv1 = null

    tv2 = await spawnProductionWorklet()
    const boot2 = await startWorklet(tv2, trackersDir, { guest: true })
    assert.equal(boot2.guest, true)
    assert.equal(boot2.channel, '')
    assert.equal(boot2.writable, false)
    assert.equal(boot2.storageDir, boot1.storageDir)

    const id2 = await tv2.call('identity')
    assert.equal(id2.guest, true)
    assert.equal(id2.founded, '')
    assert.equal(existsSync(join(boot2.storageDir, 'identity.json')), false)
    assert.equal(existsSync(join(boot2.storageDir, 'account-store')), false)
  }
)

test(
  '2. Production worklet/worker.js phone-scans-TV QR-only link with S4 skipAutoMigrate, S6 Keep separate, and cold restart',
  { timeout: 60_000 },
  async (t) => {
    const env = await setupLinkedTvEnv(t, 'pt-tv-e2e-keep-sep-', {
      id: 'imdb:tt9900001',
      title: 'Guest Local Film',
      file: 'guest.mp4',
      payload: 'guest-local-bytes'
    })
    const { phone, phoneIdentity, tv1, guestStart, tvLinkedDir, reopenLinked, coldRestartTv } = env
    assert.match(phoneIdentity.channel, /^[0-9a-f]{64}$/)
    await phone.call('accountPut', {
      key: 'watch/imdb:tt9900002',
      value: { position: 120, duration: 1800 }
    })
    assert.equal(guestStart.guest, true)
    assert.equal(guestStart.storageDir, tvLinkedDir)

    const { linkedEvent } = await waitForLinked(tv1, phone)
    assert.equal(linkedEvent.channelKey, phoneIdentity.channel)

    const linkedReport = await reopenLinked(linkedEvent)
    assert.equal(linkedReport.storageDir, tvLinkedDir)

    await new Promise((resolve) => setTimeout(resolve, 1850))
    const tvLinkedId = await tv1.call('identity')
    assert.equal(tvLinkedId.guest, false)
    assert.equal(tvLinkedId.channel, phoneIdentity.channel)
    assert.equal(tvLinkedId.writable, true)
    assert.equal(
      (await tv1.call('search', { id: 'imdb:tt9900001' })).length,
      0,
      'production worklet skipAutoMigrate must keep guest library separate after 1500ms timer'
    )

    const { tv2, restartReport } = await coldRestartTv(linkedEvent, linkedReport.storageDir)
    assert.equal(restartReport.storageDir, tvLinkedDir)
    await new Promise((resolve) => setTimeout(resolve, 1850))

    const tvRestartId = await tv2.call('identity')
    assert.equal(tvRestartId.guest, false)
    assert.equal(tvRestartId.channel, phoneIdentity.channel)
    assert.equal(
      (await tv2.call('search', { id: 'imdb:tt9900001' })).length,
      0,
      'cold restart with pinned storageDir must keep guest data separate'
    )
  }
)

test(
  '3. Production worklet/worker.js phone-scans-TV QR-only link with S6 explicit import survives cold restart',
  { timeout: 60_000 },
  async (t) => {
    const env = await setupLinkedTvEnv(t, 'pt-tv-e2e-import-', {
      id: 'imdb:tt9900010',
      title: 'Guest Movie To Import',
      file: 'import.mp4',
      payload: 'guest-import-video-payload'
    })
    const { phone, phoneIdentity, tv1, guestDefaultDir, reopenLinked, coldRestartTv } = env

    const { linkedEvent } = await waitForLinked(tv1, phone)
    await reopenLinked(linkedEvent)
    assert.equal((await tv1.call('search', { id: 'imdb:tt9900010' })).length, 0)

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
    assert.equal(existsSync(join(guestDefaultDir, 'corestore')), true)

    const { tv2 } = await coldRestartTv(linkedEvent)
    assert.equal((await tv2.call('identity')).channel, phoneIdentity.channel)
    const persistedHits = await tv2.call('search', { id: 'imdb:tt9900010' })
    assert.equal(persistedHits.length, 1)
    assert.equal(persistedHits[0].title, 'Guest Movie To Import')
    const savedWatch = await tv2.call('accountGet', { key: 'watch/imdb:tt9900010' })
    assert.equal(savedWatch?.value?.position, 420)
    assert.equal(savedWatch?.value?.duration, 3600)
  }
)

test(
  '4. Production worklet/worker.js guest starts a new standalone channel via ensureVault and persists across cold restart',
  { timeout: 45_000 },
  async (t) => {
    requireFirstRunHelpers()
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-standalone-'))
    const trackersDir = join(root, 'trackers')
    const guestDir = join(trackersDir, 'channels-v2')
    let tv1 = null
    let tv2 = null
    t.after(async () => {
      await Promise.allSettled([tv1?.close(), tv2?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    await seedPublishedClip(guestDir, {
      guest: true,
      id: 'imdb:tt9900020',
      title: 'Guest Before New Channel',
      file: 'before.mp4',
      payload: 'before-new-channel-bytes'
    })

    tv1 = await spawnProductionWorklet()
    const guestStart = await startWorklet(tv1, trackersDir, { guest: true })
    assert.equal(guestStart.guest, true)
    assert.equal(existsSync(join(guestStart.storageDir, 'identity.json')), false)

    const ensured = await tv1.call('ensureVault')
    assert.match(ensured.channelKey, /^[0-9a-f]{64}$/)
    assert.equal(ensured.reopenNeeded, true)

    await startWorklet(tv1, trackersDir, { keepCurrentStorage: true, skipAutoMigrate: true })
    const mig = await tv1.call('migrateLocalLibrary', { cleanupGhosts: true })
    assert.equal(mig.zeroCopy, 1)

    const id1 = await tv1.call('identity')
    assert.equal(id1.guest, false)
    assert.equal(id1.founded, ensured.channelKey)
    assert.equal(id1.writable, true)
    assert.equal((await tv1.call('search', { id: 'imdb:tt9900020' })).length, 1)

    await tv1.close()
    tv1 = null

    tv2 = await spawnProductionWorklet()
    await startWorklet(tv2, trackersDir)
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
  '5. Production worklet/worker.js negative flows (tampered pk, host 1-offer cap, cancel+restart) and real legacy upgrade selector',
  { timeout: 60_000 },
  async (t) => {
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const netSettings = { join: true, lan: false, bootstrap: formatBootstrap(testnet) }
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-neg-'))
    const legacyUpgradeTrackers = join(root, 'legacy-upgrade-trackers')
    const legacyCastDir = join(root, 'legacy-cast')
    const legacyPeerSeedDir = join(root, 'legacy-peer-seed')
    const worklets = []
    const spawnTracked = async () => {
      const w = await spawnProductionWorklet()
      worklets.push(w)
      return w
    }
    t.after(async () => {
      await Promise.allSettled([
        ...worklets.map((w) => w.close()),
        withDeadline(testnet.destroy(), CLOSE_TIMEOUT_MS, 'testnet.destroy()')
      ])
      rmSync(root, { recursive: true, force: true })
    })

    const tv = await spawnTracked()
    await startWorklet(tv, join(root, 'tv-trackers'), { settings: netSettings, guest: true })
    const phone1 = await spawnTracked()
    await startWorklet(phone1, join(root, 'phone-1'), { settings: netSettings })
    const phone2 = await spawnTracked()
    await startWorklet(phone2, join(root, 'phone-2'), { settings: netSettings })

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
        timeoutMs: 8_000
      }),
      /offer_limit_exceeded|already|refused|rejected|not currently accepting/i,
      'second concurrent offer must be rejected by the candidate host cap (not timeout)'
    )
    const capFailEv = await tv.waitForEvent(
      (ev) =>
        ev.event === 'pairEvent' &&
        ev.pairEvent?.type === 'failed' &&
        ev.pairEvent?.reason === 'offer_limit_exceeded',
      { timeoutMs: 5_000, label: 'TV offer_limit_exceeded event' }
    )
    assert.equal(capFailEv.pairEvent.reason, 'offer_limit_exceeded')

    await tv.call('pairCancel', { reason: 'user_cancelled' })
    assert.equal((await tv.call('pairStatus')).active, false)
    await Promise.allSettled([phone1.call('pairCancel', { reason: 'cancelled' })])
    tv.events.length = 0
    const { linkedEvent } = await waitForLinked(tv, phone1, { deviceName: 'Recovered TV' })
    assert.equal(linkedEvent.channelKey, (await phone1.call('identity')).channel)

    const seededLegacyId = await seedPublishedClip(join(legacyUpgradeTrackers, 'channels-v2'), {
      guest: false,
      id: 'imdb:tt9900031',
      title: 'Legacy Channel Clip',
      file: 'legacy.mp4',
      payload: 'legacy-channel-bytes'
    })
    assert.match(seededLegacyId.channel, /^[0-9a-f]{64}$/)
    const legacyChannelTv = await spawnTracked()
    const upgradedChannel = await startWorklet(legacyChannelTv, legacyUpgradeTrackers, {
      settings: { tracker: seededLegacyId.channel, ...OFFLINE_SETTINGS }
    })
    assert.equal(upgradedChannel.storageDir, join(legacyUpgradeTrackers, 'channels-v2'))
    const upgradedId = await legacyChannelTv.call('identity')
    assert.equal(upgradedId.channel, seededLegacyId.channel)
    assert.equal(upgradedId.founded, seededLegacyId.founded)
    const legacyHits = await legacyChannelTv.call('search', { id: 'imdb:tt9900031' })
    assert.equal(legacyHits.length, 1)
    assert.equal(legacyHits[0].title, 'Legacy Channel Clip')

    const seedNode = await createNode({
      storage: legacyPeerSeedDir,
      guest: true,
      join: false,
      bootstrap: []
    })
    const seedPeerApi = await openPeerApi({
      node: seedNode,
      storage: legacyPeerSeedDir,
      preferredPort: 0,
      listen: false
    })
    try {
      await seedPeerApi.state.external.updateConfig({
        debrid: [{ type: 'realdebrid', name: 'LegacyRD', apiKey: 'rd-tok', enabled: true }]
      })
    } finally {
      await Promise.allSettled([
        withDeadline(seedPeerApi.close(), CLOSE_TIMEOUT_MS, 'seedPeerApi.close()'),
        withDeadline(seedNode.close(), CLOSE_TIMEOUT_MS, 'seedNode.close()')
      ])
    }

    const peerSeedTv = await spawnTracked()
    await peerSeedTv.call('init', { castStorage: legacyCastDir, peerStorage: legacyPeerSeedDir })
    await peerSeedTv.call('receiverStart', {
      peerStorage: legacyPeerSeedDir,
      name: 'Legacy Box TV',
      settings: OFFLINE_SETTINGS,
      guest: true
    })
    const peerSeedId = await peerSeedTv.call('identity')
    assert.equal(peerSeedId.guest, true)
    assert.equal(peerSeedId.founded, '')
    assert.equal(existsSync(join(legacyPeerSeedDir, 'identity.json')), false)
    const extCfg = await peerSeedTv.call('external.config.get')
    assert.equal(extCfg.debrid?.[0]?.name, 'LegacyRD')
  }
)

function blobGcCutoff(storageDir) {
  const log = readFileSync(join(storageDir, 'corestore', 'db', 'LOG'), 'utf8')
  return log.match(/blob_garbage_collection_age_cutoff: ([0-9.]+)/)?.[1]
}

test(
  '6. Production worklet/worker.js started as the TV receiver opens its guest and linked nodes as never suspended',
  { timeout: 45_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-unsuspended-'))
    let tv = null
    let phone = null
    t.after(async () => {
      await Promise.allSettled([tv?.close(), phone?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    tv = await spawnProductionWorklet({ argv: ['--receiver'] })
    const guest = await startWorklet(tv, join(root, 'tv'), { guest: true })
    assert.equal(blobGcCutoff(guest.storageDir), '0.000000', 'the guest TV node')
    const linked = await startWorklet(tv, join(root, 'tv'), {
      storageDir: join(root, 'tv', 'linked')
    })
    assert.equal(blobGcCutoff(linked.storageDir), '0.000000', 'the linked TV node')

    phone = await spawnProductionWorklet()
    const own = await startWorklet(phone, join(root, 'phone'))
    assert.equal(blobGcCutoff(own.storageDir), '0.250000', 'the phone node')
  }
)

test('A switchable TV receiver opens suspend-safe guest and linked stores', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pt-tv-switchable-'))
  const tv = await spawnProductionWorklet()
  t.after(async () => {
    await tv.close()
    rmSync(root, { recursive: true, force: true })
  })

  const guest = await startWorklet(tv, root, { useReceiverKey: true, guest: true })
  assert.equal(blobGcCutoff(guest.storageDir), '0.250000', 'suspendable guest')
  const linked = await startWorklet(tv, root, {
    useReceiverKey: true,
    storageDir: join(root, 'linked')
  })
  assert.equal(blobGcCutoff(linked.storageDir), '0.250000', 'suspendable linked account')
})
