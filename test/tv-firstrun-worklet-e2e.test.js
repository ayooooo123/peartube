import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { Duplex } from 'streamx'
import HRPC from '../spec/ipc-hrpc/index.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import * as workletHelpers from '../worklet/helpers.js'

const WORKER_URL = new URL('../worklet/worker.js', import.meta.url)
const ADDONS_URL = new URL('../worklet/addons.js', import.meta.url).href
const CALL_TIMEOUT_MS = 20_000
const CLOSE_TIMEOUT_MS = 5_000

function requireFirstRunHelpers() {
  assert.equal(
    typeof workletHelpers.resolveStartStorageDir,
    'function',
    'worklet/helpers.js must export resolveStartStorageDir'
  )
  assert.equal(existsSync(fileURLToPath(WORKER_URL)), true, 'worklet/worker.js must exist')
}

// Register a minimal Bare-host shim loader once so Node can import and execute the
// literal production `worklet/worker.js` endpoint directly over in-process HRPC pipes.
let loaderRegistered = false
function ensureWorkerLoader() {
  if (loaderRegistered) return
  loaderRegistered = true
  const hooksSource = `
    const ADDONS_URL = ${JSON.stringify(ADDONS_URL)}
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'bare-process/global') return { url: 'peartube-shim:bare-process-global', shortCircuit: true }
      if (specifier === 'bare-os') return { url: 'node:os', shortCircuit: true }
      if (specifier === 'bare-stow-runtime') return { url: 'peartube-shim:bare-stow-runtime', shortCircuit: true }
      if (specifier === 'suspendify') return { url: 'peartube-shim:suspendify', shortCircuit: true }
      const resolved = await nextResolve(specifier, context)
      if (resolved.url.split('?')[0] === ADDONS_URL) {
        return { url: 'peartube-shim:addons', shortCircuit: true }
      }
      return resolved
    }
    export async function load(url, context, nextLoad) {
      if (url === 'peartube-shim:bare-process-global' || url === 'peartube-shim:addons') {
        return { format: 'module', source: 'export {}', shortCircuit: true }
      }
      if (url === 'peartube-shim:bare-stow-runtime') {
        return {
          format: 'module',
          source: 'export default { attach(ipc) { return globalThis.__peartubeStowAttach(ipc) } }',
          shortCircuit: true
        }
      }
      if (url === 'peartube-shim:suspendify') {
        return {
          format: 'module',
          source: 'export default class Suspendify { constructor(h) { this._h = h } suspend() { return Promise.resolve(this._h.suspend()) } resume() { return Promise.resolve(this._h.resume()) } }',
          shortCircuit: true
        }
      }
      return nextLoad(url, context)
    }
  `
  register(`data:text/javascript;base64,${Buffer.from(hooksSource).toString('base64')}`)
}

function createPipePair() {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      if (!b.destroyed) b.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!b.destroyed) b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      if (!a.destroyed) a.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!a.destroyed) a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

function formatBootstrap(testnet) {
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

function withDeadline(promise, ms, label) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline exceeded (${ms}ms) for ${label}`)), ms)
      timer.unref?.()
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function waitFor(
  fn,
  { timeoutMs = 15_000, probeTimeoutMs = 3_000, intervalMs = 25, label = 'condition' } = {}
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now())
    const val = await withDeadline(
      Promise.resolve().then(fn),
      Math.min(probeTimeoutMs, remaining),
      `probe ${label}`
    )
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

let workerInstanceSeq = 0
let spawnQueue = Promise.resolve()

/**
 * Loads a fresh isolated instance of the REAL production `worklet/worker.js` module
 * over an in-process binary HRPC Duplex pipe pair.
 */
function spawnProductionWorklet({ argv = [] } = {}) {
  const next = spawnQueue.then(async () => {
    requireFirstRunHelpers()
    ensureWorkerLoader()
    const [clientStream, serverStream] = createPipePair()
    const events = []
    let stopWorker = null
    let readyCalled = false

    const prevBare = globalThis.Bare
    const prevAttach = globalThis.__peartubeStowAttach
    globalThis.Bare = {
      IPC: serverStream,
      argv,
      on() {
        return this
      },
      off() {
        return this
      },
      listeners() {
        return []
      },
      emit() {}
    }
    const hostListeners = {}
    globalThis.__peartubeStowAttach = (ipc) => ({
      // The real runtime is an event emitter that relays host control frames such as `configure`.
      on(name, fn) {
        hostListeners[name] = fn
        return this
      },
      run(getFactory) {
        const factory = getFactory()
        stopWorker = factory({ ipc }, () => {
          readyCalled = true
        })
      }
    })
    try {
      const url = `${pathToFileURL(fileURLToPath(WORKER_URL)).href}?session=${++workerInstanceSeq}`
      await import(url)
    } finally {
      if (prevBare === undefined) delete globalThis.Bare
      else globalThis.Bare = prevBare
      if (prevAttach === undefined) delete globalThis.__peartubeStowAttach
      else globalThis.__peartubeStowAttach = prevAttach
    }
    assert.equal(readyCalled, true, 'production worklet/worker.js must call ready()')
    assert.equal(typeof stopWorker, 'function', 'production worklet/worker.js must return stop()')
    // bare-stow-runtime exits the worker once the host's grace passes, so teardown must be sized from it.
    assert.equal(
      typeof hostListeners.configure,
      'function',
      "production worklet/worker.js must read the host's shutdown grace from `configure`"
    )
    hostListeners.configure({ grace: 5000 })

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

    let closed = false
    async function call(method, params = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
      const res = await withDeadline(
        hrpc.controlCall({ method, paramsJson: JSON.stringify(params) }),
        timeoutMs,
        `HRPC ${method}`
      )
      if (res.error) throw new Error(res.error)
      return res.resultJson ? JSON.parse(res.resultJson) : {}
    }

    async function close() {
      if (closed) return
      closed = true
      try {
        await withDeadline(Promise.resolve(stopWorker?.()), CLOSE_TIMEOUT_MS, 'worklet stop()')
      } catch (err) {
        void err
      } finally {
        clientStream.destroy()
        serverStream.destroy()
      }
    }

    return {
      call,
      events,
      waitForEvent: (predicate, opts) => waitFor(() => events.find(predicate), opts),
      close
    }
  })
  spawnQueue = next.catch((err) => {
    void err
  })
  return next
}

async function seedPublishedClip(storageDir, { guest = true, id, title, file, payload }) {
  const n = await createNode({ storage: storageDir, guest, join: false, bootstrap: [] })
  try {
    await n.publish({ id, title, file }, Readable.from([b4a.from(payload)]))
    const identity = await n.identity()
    return identity
  } finally {
    await withDeadline(n.close(), CLOSE_TIMEOUT_MS, 'seedPublishedClip node.close()').catch(
      (err) => {
        void err
      }
    )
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
    const boot1 = await tv1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, lan: false, bootstrap: [] },
      guest: true
    })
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
    const boot2 = await tv2.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, lan: false, bootstrap: [] },
      guest: true
    })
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
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const bootstrap = formatBootstrap(testnet)
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-keep-sep-'))
    const tvTrackersDir = join(root, 'tv-trackers')
    const phoneTrackersDir = join(root, 'phone-trackers')
    const guestDefaultDir = join(tvTrackersDir, 'channels-v2')
    const tvLinkedDir = join(tvTrackersDir, 'linked')
    let tv1 = null
    let tv2 = null
    let phone = null
    t.after(async () => {
      await Promise.allSettled([
        tv1?.close(),
        tv2?.close(),
        phone?.close(),
        withDeadline(testnet.destroy(), CLOSE_TIMEOUT_MS, 'testnet.destroy()')
      ])
      rmSync(root, { recursive: true, force: true })
    })

    // Seed a real local guest store in defaultFolder (channels-v2) so production worklet/worker.js
    // scheduleLegacyMigrate WOULD auto-migrate it after 1500ms if skipAutoMigrate forwarding broke.
    await seedPublishedClip(guestDefaultDir, {
      guest: true,
      id: 'imdb:tt9900001',
      title: 'Guest Local Film',
      file: 'guest.mp4',
      payload: 'guest-local-bytes'
    })

    phone = await spawnProductionWorklet()
    await phone.call('start', {
      trackersDir: phoneTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: false
    })
    const phoneIdentity = await phone.call('identity')
    assert.match(phoneIdentity.channel, /^[0-9a-f]{64}$/)
    await phone.call('accountPut', {
      key: 'watch/imdb:tt9900002',
      value: { position: 120, duration: 1800 }
    })

    tv1 = await spawnProductionWorklet()
    const guestStart = await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: true,
      storageDir: tvLinkedDir
    })
    assert.equal(guestStart.guest, true)
    assert.equal(guestStart.storageDir, tvLinkedDir)

    const { linkedEvent } = await waitForLinked(tv1, phone)
    assert.equal(linkedEvent.channelKey, phoneIdentity.channel)

    // S4 reopen through REAL worklet/worker.js start() with keepCurrentStorage=true + skipAutoMigrate=true.
    const linkedReport = await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: true, lan: false, bootstrap },
      guest: false,
      keepCurrentStorage: true,
      skipAutoMigrate: true
    })
    assert.equal(linkedReport.storageDir, tvLinkedDir)

    // Wait past production worklet/worker.js's real 1500ms scheduleLegacyMigrate timer.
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

    // Cold restart a brand-new production worklet/worker.js instance with pinned linkedStorageDir.
    await tv1.close()
    tv1 = null

    tv2 = await spawnProductionWorklet()
    const restartReport = await tv2.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: false, lan: false, bootstrap: [] },
      guest: false,
      storageDir: linkedReport.storageDir,
      skipAutoMigrate: true
    })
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
      await Promise.allSettled([
        tv1?.close(),
        tv2?.close(),
        phone?.close(),
        withDeadline(testnet.destroy(), CLOSE_TIMEOUT_MS, 'testnet.destroy()')
      ])
      rmSync(root, { recursive: true, force: true })
    })

    await seedPublishedClip(guestDefaultDir, {
      guest: true,
      id: 'imdb:tt9900010',
      title: 'Guest Movie To Import',
      file: 'import.mp4',
      payload: 'guest-import-video-payload'
    })

    phone = await spawnProductionWorklet()
    await phone.call('start', {
      trackersDir: phoneTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: false
    })
    const phoneIdentity = await phone.call('identity')

    tv1 = await spawnProductionWorklet()
    await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: true,
      storageDir: tvLinkedDir
    })
    const { linkedEvent } = await waitForLinked(tv1, phone)
    await tv1.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: true, lan: false, bootstrap },
      guest: false,
      keepCurrentStorage: true,
      skipAutoMigrate: true
    })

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

    await tv1.close()
    tv1 = null

    tv2 = await spawnProductionWorklet()
    await tv2.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { tracker: linkedEvent.channelKey, join: false, lan: false, bootstrap: [] },
      guest: false,
      storageDir: tvLinkedDir,
      skipAutoMigrate: true
    })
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
    const guestStart = await tv1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, lan: false, bootstrap: [] },
      guest: true
    })
    assert.equal(guestStart.guest, true)
    assert.equal(existsSync(join(guestStart.storageDir, 'identity.json')), false)

    const ensured = await tv1.call('ensureVault')
    assert.match(ensured.channelKey, /^[0-9a-f]{64}$/)
    assert.equal(ensured.reopenNeeded, true)

    await tv1.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, lan: false, bootstrap: [] },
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

    await tv1.close()
    tv1 = null

    tv2 = await spawnProductionWorklet()
    await tv2.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: false, lan: false, bootstrap: [] },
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
  '5. Production worklet/worker.js negative flows (tampered pk, host 1-offer cap, cancel+restart) and real legacy upgrade selector',
  { timeout: 60_000 },
  async (t) => {
    requireFirstRunHelpers()
    const testnet = await createTestnet(3)
    const bootstrap = formatBootstrap(testnet)
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-neg-'))
    const tvTrackersDir = join(root, 'tv-trackers')
    const phone1Dir = join(root, 'phone-1')
    const phone2Dir = join(root, 'phone-2')
    const legacyUpgradeTrackers = join(root, 'legacy-upgrade-trackers')
    const legacyCastDir = join(root, 'legacy-cast')
    const legacyPeerSeedDir = join(root, 'legacy-peer-seed')
    let tv = null
    let phone1 = null
    let phone2 = null
    let legacyChannelTv = null
    let peerSeedTv = null
    t.after(async () => {
      await Promise.allSettled([
        tv?.close(),
        phone1?.close(),
        phone2?.close(),
        legacyChannelTv?.close(),
        peerSeedTv?.close(),
        withDeadline(testnet.destroy(), CLOSE_TIMEOUT_MS, 'testnet.destroy()')
      ])
      rmSync(root, { recursive: true, force: true })
    })

    tv = await spawnProductionWorklet()
    await tv.call('start', {
      trackersDir: tvTrackersDir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: true
    })
    phone1 = await spawnProductionWorklet()
    await phone1.call('start', {
      trackersDir: phone1Dir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
      guest: false
    })
    phone2 = await spawnProductionWorklet()
    await phone2.call('start', {
      trackersDir: phone2Dir,
      defaultFolder: 'channels-v2',
      settings: { join: true, lan: false, bootstrap },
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

    // (b) 1-offer cap: phone1 reaches SAS; concurrent phone2 offer must trigger host offer_limit_exceeded.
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

    // (c) TV pairCancel + clean re-pairStart succeeds and links with phone1.
    await tv.call('pairCancel', { reason: 'user_cancelled' })
    assert.equal((await tv.call('pairStatus')).active, false)
    await phone1.call('pairCancel', { reason: 'cancelled' }).catch((err) => {
      void err
    })
    tv.events.length = 0
    const { linkedEvent } = await waitForLinked(tv, phone1, { deviceName: 'Recovered TV' })
    assert.equal(linkedEvent.channelKey, (await phone1.call('identity')).channel)

    // (d1) Upgrade from a seeded pre-existing TV channel store (no explicit storageDir override!):
    // production worklet/worker.js -> resolveStartStorageDir -> resolveSingleStore must select the
    // existing channels-v2 store and preserve both the legacy channel identity and published film.
    const seededLegacyId = await seedPublishedClip(join(legacyUpgradeTrackers, 'channels-v2'), {
      guest: false,
      id: 'imdb:tt9900031',
      title: 'Legacy Channel Clip',
      file: 'legacy.mp4',
      payload: 'legacy-channel-bytes'
    })
    assert.match(seededLegacyId.channel, /^[0-9a-f]{64}$/)
    legacyChannelTv = await spawnProductionWorklet()
    const upgradedChannel = await legacyChannelTv.call('start', {
      trackersDir: legacyUpgradeTrackers,
      defaultFolder: 'channels-v2',
      settings: { tracker: seededLegacyId.channel, join: false, lan: false, bootstrap: [] },
      guest: false
    })
    assert.equal(upgradedChannel.storageDir, join(legacyUpgradeTrackers, 'channels-v2'))
    const upgradedId = await legacyChannelTv.call('identity')
    assert.equal(upgradedId.channel, seededLegacyId.channel)
    assert.equal(upgradedId.founded, seededLegacyId.founded)
    const legacyHits = await legacyChannelTv.call('search', { id: 'imdb:tt9900031' })
    assert.equal(legacyHits.length, 1)
    assert.equal(legacyHits[0].title, 'Legacy Channel Clip')

    // (d2) Upgrade from an external-only peer-seed receiver store via real production init + receiverStart:
    // preserves saved external provider config & Corestore without minting a founder channel.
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

    peerSeedTv = await spawnProductionWorklet()
    await peerSeedTv.call('init', {
      castStorage: legacyCastDir,
      peerStorage: legacyPeerSeedDir
    })
    await peerSeedTv.call('receiverStart', {
      peerStorage: legacyPeerSeedDir,
      name: 'Legacy Box TV',
      settings: { join: false, lan: false, bootstrap: [] },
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

// The cutoff RocksDB logged when it opened the node's store: 0 copies no live blobs in automatic compactions.
function blobGcCutoff(storageDir) {
  const log = readFileSync(join(storageDir, 'corestore', 'db', 'LOG'), 'utf8')
  return log.match(/blob_garbage_collection_age_cutoff: ([0-9.]+)/)?.[1]
}

test(
  '6. Production worklet/worker.js started as the TV receiver opens its guest and linked nodes as never suspended',
  { timeout: 45_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pt-tv-e2e-unsuspended-'))
    const settings = { join: false, lan: false, bootstrap: [] }
    let tv = null
    let phone = null
    t.after(async () => {
      await Promise.allSettled([tv?.close(), phone?.close()])
      rmSync(root, { recursive: true, force: true })
    })

    // A permanent receiver can still opt out of suspension. Android TV no longer does.
    tv = await spawnProductionWorklet({ argv: ['--receiver'] })
    const guest = await tv.call('start', {
      trackersDir: join(root, 'tv'),
      defaultFolder: 'channels-v2',
      settings,
      guest: true
    })
    assert.equal(blobGcCutoff(guest.storageDir), '0.000000', 'the guest TV node')
    const linked = await tv.call('start', {
      trackersDir: join(root, 'tv'),
      defaultFolder: 'channels-v2',
      settings,
      guest: false,
      storageDir: join(root, 'tv', 'linked')
    })
    assert.equal(blobGcCutoff(linked.storageDir), '0.000000', 'the linked TV node')

    // A phone suspends its worklet, so its node keeps hypercore-storage's default.
    phone = await spawnProductionWorklet()
    const own = await phone.call('start', {
      trackersDir: join(root, 'phone'),
      defaultFolder: 'channels-v2',
      settings,
      guest: false
    })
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

  const options = {
    trackersDir: root,
    defaultFolder: 'channels-v2',
    settings: { join: false, lan: false, bootstrap: [] },
    useReceiverKey: true
  }
  const guest = await tv.call('start', { ...options, guest: true })
  assert.equal(blobGcCutoff(guest.storageDir), '0.250000', 'suspendable guest')
  const linked = await tv.call('start', {
    ...options,
    guest: false,
    storageDir: join(root, 'linked')
  })
  assert.equal(blobGcCutoff(linked.storageDir), '0.250000', 'suspendable linked account')
})
