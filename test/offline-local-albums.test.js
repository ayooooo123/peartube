import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import b4a from 'b4a'
import CoreStorage from 'hypercore-storage'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-offline-albums-test-'))

async function until(fn, ms = 30_000, label = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

async function readFullTrackViaHrpc(node, entryKey, expectedBytes) {
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    findEntry: (k) => node.findEntry(k),
    resolveBlob: node.resolveBlob,
    windowBytes: node.blobWindowBytes
  })
  const opened = await media.open({ kind: 'p2p', key: entryKey, purpose: 'play' })
  assert.equal(opened.size, expectedBytes, 'mediaOpen reports exact audio byte length')
  const chunks = []
  await media.readStream({ handle: opened.handle, offset: 0, length: expectedBytes }, (chunk) => {
    chunks.push(Buffer.from(chunk))
  })
  await media.close(opened.handle)
  return Buffer.concat(chunks)
}

test('vault-configured client keeps followed downloaded album visible and playable offline via encrypted catalog-cache.enc', async (t) => {
  const testnet = await createTestnet(3)
  const relayDir = tmp()
  const phoneDir = tmp()
  let relay = null
  let phone = null
  let phoneOffline = null

  t.after(async () => {
    await phoneOffline?.close()
    await phone?.close()
    await relay?.close()
    await testnet.destroy()
  })

  relay = await createNode({ storage: relayDir, bootstrap: testnet.bootstrap })
  const audioPayload = randomBytes(96 * 1024)
  const published = await relay.publish(
    {
      id: 'mb:soadtoxicity01:s01e01',
      title: 'System of a Down - Toxicity - 01 Prison Song.flac',
      season: 1,
      episode: 1,
      music: {
        artist: 'System of a Down',
        album: 'Toxicity',
        title: 'Prison Song'
      }
    },
    Readable.from([audioPayload])
  )
  const relayChannel = relay.status().channel

  phone = await createNode({
    storage: phoneDir,
    bootstrap: testnet.bootstrap,
    worklet: true,
    sources: [{ key: relayChannel, kind: 'channel', alias: 'Home Relay' }]
  })

  // Configure a Recovery Vault (matching real Android devices).
  const vaultRes = await phone.setupVault({
    kind: 'passphrase',
    passphrase: 'offline-albums-test-passphrase',
    label: 'Test Device'
  })
  assert.equal(vaultRes.status.configured, true)

  // Wait for phone to see the album track and read it once while online so Corestore caches all blocks.
  const syncedEntry = await until(
    async () => {
      const list = await phone.search()
      return list.find((e) => e.id === 'mb:soadtoxicity01:s01e01') || null
    },
    30_000,
    'phone syncs album track from relay'
  )
  const onlineBytes = await readFullTrackViaHrpc(phone, syncedEntry.key, audioPayload.byteLength)
  assert.deepEqual(
    onlineBytes,
    audioPayload,
    'online HRPC playback reads full audio track into Corestore'
  )

  // Shut down both phone and relay completely.
  await phone.close()
  phone = null
  await relay.close()
  relay = null

  // Verify privacy invariant: no plaintext catalog-cache.json exists, and catalog-cache.enc is ciphertext.
  assert.equal(
    existsSync(join(phoneDir, 'catalog-cache.json')),
    false,
    'plaintext catalog-cache.json must not exist when vault is configured'
  )
  const encPath = join(phoneDir, 'catalog-cache.enc')
  assert.equal(
    existsSync(encPath),
    true,
    'encrypted catalog-cache.enc must be persisted when vault is configured'
  )
  const encRaw = readFileSync(encPath, 'utf8')
  assert.equal(
    encRaw.includes('System of a Down'),
    false,
    'catalog-cache.enc must not contain plaintext artist names'
  )
  assert.equal(
    encRaw.includes('Toxicity'),
    false,
    'catalog-cache.enc must not contain plaintext album names'
  )

  const LOCAL_DB_CF = 'peartube/local-db'
  const inspectCs = new CoreStorage(join(phoneDir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  await inspectCs.ready()
  let cfRaw = ''
  try {
    const cf = inspectCs.rocks.columnFamily(LOCAL_DB_CF)
    const buf = await cf.get(b4a.from(`catalog/ch/${relayChannel}`))
    assert.ok(
      buf,
      'encrypted catalog/ch/<key> must be persisted in local-db when vault is configured'
    )
    cfRaw = b4a.toString(buf)
    const env = JSON.parse(cfRaw)
    assert.equal(env.version, 1)
    assert.equal(typeof env.nonce, 'string')
    assert.equal(typeof env.ct, 'string')
    await cf.close()
  } finally {
    await inspectCs.close()
  }
  assert.equal(
    cfRaw.includes('System of a Down'),
    false,
    'local-db catalog entry must not contain plaintext artist names'
  )
  assert.equal(
    cfRaw.includes('Toxicity'),
    false,
    'local-db catalog entry must not contain plaintext album names'
  )

  // Cold-restart phone completely OFFLINE (relay is dead, no bootstrap peers) with vault locked first, then unlock.
  phoneOffline = await createNode({
    storage: phoneDir,
    bootstrap: [],
    worklet: true,
    sources: [{ key: relayChannel, kind: 'channel', alias: 'Home Relay' }]
  })

  // Unlock vault (simulating Android Keychain auto-unlock after boot).
  await phoneOffline.unlockVault({ passphrase: 'offline-albums-test-passphrase' })

  const offlineList = await phoneOffline.search()
  const offlineTrack = offlineList.find((e) => e.id === 'mb:soadtoxicity01:s01e01')
  assert.ok(
    offlineTrack,
    'downloaded album track from followed channel must appear offline after vault unlock'
  )
  assert.equal(
    offlineTrack.cachedBytes,
    audioPayload.byteLength,
    'offline track reports full local cachedBytes'
  )

  const found = await phoneOffline.findEntry(offlineTrack.key)
  assert.ok(found, 'findEntry resolves offline album track immediately without hanging')
  assert.equal(found.blobs, published.blobs, 'findEntry returns exact blob core key')

  // Prove end-to-end HRPC media session playback reads every byte offline from local Corestore.
  const offlineBytes = await readFullTrackViaHrpc(
    phoneOffline,
    offlineTrack.key,
    audioPayload.byteLength
  )
  assert.deepEqual(
    offlineBytes,
    audioPayload,
    'offline HRPC playback yields byte-exact local audio'
  )
})

test('closing rejects vault unlock and account writes without losing queued progress', async (t) => {
  const opts = { storage: tmp(), bootstrap: [], worklet: true }
  const creds = { passphrase: 'offline-shutdown-test-passphrase' }
  const key = 'imdb:tt0133093'
  const progress = { key, id: key, positionMs: 42_000, durationMs: 120_000, updatedAt: Date.now() }
  let phone = await createNode(opts)
  t.after(() => phone.close())
  await phone.setupVault({ kind: 'passphrase', ...creds, iterations: 10_000, label: 'Phone' })
  phone.lockVault()
  const queued = await phone.accountPut(`watch:${key}`, progress)
  assert.equal(queued.queued, true)
  assert.equal(phone.vaultStatus().pendingCount, 1)

  const closing = phone.close()
  assert.equal(phone.close(), closing)
  assert.throws(() => phone.unlockVault(creds), /Node closing/, 'reject unlock during shutdown')
  await assert.rejects(phone.accountPut(`watch:${key}`, progress), /Node closing/)
  await assert.rejects(phone.accountDelete(`watch:${key}`), /Node closing/)
  await closing

  phone = await createNode(opts)
  assert.equal(phone.vaultStatus().locked, true)
  assert.equal(phone.vaultStatus().pendingCount, 1)
  await phone.unlockVault(creds)
  await until(() => phone.vaultStatus().pendingCount === 0, 15_000, 'pending progress drain')
  const state = await phone.accountState()
  assert.equal(state.watchHistory[key].positionMs, progress.positionMs)
  const removed = await phone.accountDelete(`watch:${key}`)
  assert.equal(removed.deleted, true)
  assert.equal((await phone.accountState()).watchHistory[key], undefined)
})

test('sealed pending updates drain to zero on unlock even when tracker is set to a home relay channel', async (t) => {
  const phoneDir = tmp()
  const homeRelayTracker = '115932df5e3b460bc057ec916881c56404f8ccbff854e096c0899b154e6852ea'
  let phone = null

  t.after(async () => {
    await phone?.close()
  })

  phone = await createNode({
    storage: phoneDir,
    tracker: homeRelayTracker,
    bootstrap: [],
    worklet: true
  })

  await phone.setupVault({
    kind: 'passphrase',
    passphrase: 'sealed-drain-test-passphrase',
    iterations: 10_000,
    label: 'Phone'
  })
  phone.lockVault()
  assert.equal(phone.vaultStatus().locked, true)

  // Queue sealed updates while locked plus one corrupt/stale foreign-key line.
  const q1 = await phone.accountPut('watch:imdb:tt0133093', {
    key: 'imdb:tt0133093',
    id: 'imdb:tt0133093',
    positionMs: 42_000,
    durationMs: 120_000,
    updatedAt: Date.now()
  })
  assert.equal(q1.queued, true)
  const q2 = phone.sealPending({
    type: 'watchProgress',
    key: 'imdb:tt0234215',
    id: 'imdb:tt0234215',
    positionMs: 15_000,
    durationMs: 90_000
  })
  assert.equal(q2.queued, true)
  appendFileSync(
    join(phoneDir, 'sealed-pending.ndjson'),
    'deadbeef-corrupt-foreign-sealed-line\n',
    { mode: 0o600 }
  )
  assert.equal(phone.vaultStatus().pendingCount, 3, 'three pending lines exist while locked')

  // Unlocking must found the personal Account Autobee (despite tracker != channelKey),
  // drain all valid sealed updates, and prune unreadable lines so pendingCount drops to 0.
  phone.unlockVault({ passphrase: 'sealed-drain-test-passphrase' })

  const drainDeadline = Date.now() + 15_000
  while (phone.vaultStatus().pendingCount !== 0 && Date.now() < drainDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  assert.equal(
    phone.vaultStatus().pendingCount,
    0,
    'sealed pending updates must drain to 0 after vault unlock'
  )

  const st = await phone.accountSyncStatus()
  assert.equal(st.open, true, 'account sync Autobee is open')
  assert.equal(
    st.writable,
    true,
    'personal account Autobee is writable even with home relay tracker set'
  )
  const state = await phone.accountState()
  assert.ok(
    state.watchHistory?.['imdb:tt0133093'],
    'first sealed update persisted into account state'
  )
  assert.ok(
    state.watchHistory?.['imdb:tt0234215'],
    'second sealed update persisted into account state'
  )
})
