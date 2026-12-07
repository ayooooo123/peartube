import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStreaming } from '../src/external/manager.js'
import { createExternalStore } from '../src/external/store.js'
import * as workletHelpers from '../worklet/helpers.js'

test('createExternalStore migrates external-providers.json from legacy storage dir to stable dir on open', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-migrate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const legacyPeerDir = join(root, 'peer-seed')
  const stableDir = join(root, 'cast')
  mkdirSync(legacyPeerDir, { recursive: true })
  mkdirSync(stableDir, { recursive: true })

  // Old build saved TorBox & indexer keys in volatile peer-seed storage.
  const legacyStore = createExternalStore(legacyPeerDir)
  legacyStore.update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-live-secret-999' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'My Torznab',
        url: 'https://indexer.example/api',
        apiKey: 'ix-live-secret-888'
      }
    ]
  })
  const legacyPath = join(legacyPeerDir, 'external-providers.json')
  const legacyBefore = readFileSync(legacyPath, 'utf8')
  assert.equal(existsSync(legacyPath), true)
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), false)

  // New build opens on stableDir with legacyPeerDir as migration fallback.
  const migrated = createExternalStore(stableDir, { legacyStorageDirs: [legacyPeerDir] })
  assert.equal(migrated.get().debrid.length, 1)
  assert.equal(migrated.get().debrid[0].type, 'torbox')
  assert.equal(migrated.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(migrated.get().indexers.length, 1)
  assert.equal(migrated.get().indexers[0].apiKey, 'ix-live-secret-888')
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), true)
  // Legacy source remains intact after migration.
  assert.equal(readFileSync(legacyPath, 'utf8'), legacyBefore)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(stableDir, 'external-providers.json')).mode & 0o777, 0o600)
  }

  // Subsequent opens without the legacy dir present still read the migrated keys from stableDir.
  rmSync(legacyPeerDir, { recursive: true, force: true })
  const reopened = createExternalStore(stableDir)
  assert.equal(reopened.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(reopened.get().indexers[0].apiKey, 'ix-live-secret-888')
})

test('legacy migration ignores 0-byte destination and valid-but-empty earlier candidate', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-precedence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'cast')
  const emptyLegacy = join(root, 'empty-legacy')
  const populatedLegacy = join(root, 'usb-peer-seed')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(emptyLegacy, { recursive: true })
  mkdirSync(populatedLegacy, { recursive: true })

  // 0-byte corrupt/truncated destination file must not block migration.
  writeFileSync(join(stableDir, 'external-providers.json'), '')

  // First legacy candidate is valid JSON (e.g., ranking edit only) with empty provider lists.
  createExternalStore(emptyLegacy).update({ ranking: { maxResolution: '1080p' } })

  // Second legacy candidate holds the real TorBox & indexer API keys.
  createExternalStore(populatedLegacy).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-usb-secret-111' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Prowlarr',
        url: 'https://prowlarr.example/api',
        apiKey: 'ix-usb-secret-222'
      }
    ]
  })

  const store = createExternalStore(stableDir, {
    legacyStorageDirs: [emptyLegacy, populatedLegacy]
  })
  assert.equal(store.get().debrid.length, 1)
  assert.equal(store.get().debrid[0].apiKey, 'tb-usb-secret-111')
  assert.equal(store.get().indexers.length, 1)
  assert.equal(store.get().indexers[0].apiKey, 'ix-usb-secret-222')
})

test('late legacy recovery recovers un-cleared lists after ranking save but respects explicit clear', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-late-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'cast')
  const usbPeerDir = join(root, 'usb-peer-seed')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(usbPeerDir, { recursive: true })

  // USB drive holds previously saved TorBox + indexer keys, unplugged at initial boot.
  createExternalStore(usbPeerDir).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-late-usb-key' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Indexer',
        url: 'https://indexer.example/api',
        apiKey: 'ix-late-usb-key'
      }
    ]
  })

  // Boot without USB mounted: ranking save writes stable/external-providers.json with empty lists.
  const store = createExternalStore(stableDir)
  store.update({ ranking: { maxResolution: '1080p', preferHdr: false } })
  assert.equal(store.get().debrid.length, 0)
  assert.equal(store.get().debridCleared, false)
  assert.equal(store.get().indexers.length, 0)
  assert.equal(store.get().indexersCleared, false)

  // User explicitly clears indexers while USB is unplugged.
  store.update({ indexers: [] })
  assert.equal(store.get().indexersCleared, true)

  // USB remounts later: late recovery restores un-cleared debrid, keeps ranking, and does NOT resurrect cleared indexers.
  const recovered = store.recoverLegacyStorage([usbPeerDir])
  assert.equal(recovered, true)
  assert.equal(store.get().ranking.maxResolution, '1080p')
  assert.equal(store.get().debrid.length, 1)
  assert.equal(store.get().debrid[0].apiKey, 'tb-late-usb-key')
  assert.equal(store.get().indexers.length, 0)
  assert.equal(store.get().indexersCleared, true)
})

test('failed destination write during legacy recovery surfaces error and keeps legacy source intact', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-write-err-'))
  const stableDir = join(root, 'readonly-cast')
  const legacyDir = join(root, 'legacy')
  t.after(() => {
    try {
      chmodSync(stableDir, 0o700)
    } catch (err) {
      void err
    }
    rmSync(root, { recursive: true, force: true })
  })

  mkdirSync(stableDir, { recursive: true })
  mkdirSync(legacyDir, { recursive: true })
  createExternalStore(legacyDir).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-durable-key' }]
  })

  // Make destination directory read-only so persisting migration fails.
  chmodSync(stableDir, 0o500)
  let reportedError = null
  const store = createExternalStore(stableDir, {
    legacyStorageDirs: [legacyDir],
    onError: (err) => {
      reportedError = err
    }
  })
  assert.ok(reportedError)
  assert.ok(store.getMigrationError())
  // Failed migration must not treat keys as durably persisted; direct retry throws too.
  assert.equal(store.get().debrid.length, 0)
  assert.throws(() => store.recoverLegacyStorage([legacyDir]))
  assert.equal(existsSync(join(legacyDir, 'external-providers.json')), true)

  // Once destination is writable again, pending migration succeeds.
  chmodSync(stableDir, 0o700)
  assert.equal(store.recoverLegacyStorage([legacyDir]), true)
  assert.equal(store.getMigrationError(), null)
  assert.equal(store.get().debrid[0].apiKey, 'tb-durable-key')
})

test('switching peer storage dir preserves TorBox and indexer keys in stable configStorage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-switch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'cast')
  const peerA = join(root, 'peer-a')
  const peerB = join(root, 'peer-b')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(peerA, { recursive: true })
  mkdirSync(peerB, { recursive: true })

  const extA = createExternalStreaming({
    storage: peerA,
    configStorage: stableDir,
    legacyConfigStorageDirs: [peerA],
    getNode: () => null,
    getAcquirer: () => null,
    getCinemetaUrl: () => 'https://v3-cinemeta.strem.io'
  })
  await extA.updateConfig({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-keep-across-switch' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Prowlarr',
        url: 'https://prowlarr.example/api',
        apiKey: 'ix-keep-across-switch'
      }
    ]
  })
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), true)
  assert.equal(existsSync(join(peerA, 'external-providers.json')), false)

  // Node storage switches to peerB (e.g., USB SSD mounted late or standalone->account transition).
  const extB = createExternalStreaming({
    storage: peerB,
    configStorage: stableDir,
    legacyConfigStorageDirs: [peerB, peerA],
    getNode: () => null,
    getAcquirer: () => null,
    getCinemetaUrl: () => 'https://v3-cinemeta.strem.io'
  })
  const cfg = extB.getConfig()
  assert.equal(cfg.debrid.length, 1)
  assert.equal(cfg.debrid[0].type, 'torbox')
  assert.equal(cfg.debrid[0].hasApiKey, true)
  assert.equal(cfg.indexers.length, 1)
  assert.equal(cfg.indexers[0].hasApiKey, true)
  const raw = createExternalStore(stableDir).get()
  assert.equal(raw.debrid[0].apiKey, 'tb-keep-across-switch')
  assert.equal(raw.indexers[0].apiKey, 'ix-keep-across-switch')
})

test('real save/export/import round-trip syncs explicit last-provider removal and resists unconfigured peer clobber', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-sync-roundtrip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const dirA = join(root, 'device-a')
  const dirB = join(root, 'device-b')
  const dirFresh = join(root, 'device-fresh')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  mkdirSync(dirFresh, { recursive: true })

  // Device A configures TorBox + Indexer and syncs to Device B.
  const storeA = createExternalStore(dirA)
  storeA.update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-local-key-123' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Indexer',
        url: 'https://indexer.example/api',
        apiKey: 'ix-local-key-456'
      }
    ],
    ranking: { maxResolution: '2160p', preferHdr: true },
    updatedAt: 1_000
  })
  const storeB = createExternalStore(dirB)
  assert.equal(storeB.importFromSync(storeA.exportForSync()), true)
  assert.equal(storeB.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(storeB.get().indexers[0].apiKey, 'ix-local-key-456')

  // Unconfigured Device Fresh toggles ranking with a newer timestamp and exports via real exportForSync().
  const storeFresh = createExternalStore(dirFresh)
  storeFresh.update({ ranking: { maxResolution: '1080p', preferHdr: false }, updatedAt: 2_000 })
  const freshExport = storeFresh.exportForSync()
  assert.equal(freshExport.debridCleared, false)
  assert.equal(freshExport.indexersCleared, false)

  // Device B imports Fresh's export: ranking updates, local TorBox & Indexer keys are preserved!
  assert.equal(storeB.importFromSync(freshExport), true)
  assert.equal(storeB.get().ranking.maxResolution, '1080p')
  assert.equal(storeB.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(storeB.get().indexers[0].apiKey, 'ix-local-key-456')

  // Device A explicitly removes its last debrid and indexer providers (UI sends `[]`), then saves an unrelated ranking edit.
  storeA.update({ debrid: [], updatedAt: 3_000 })
  storeA.update({ indexers: [], updatedAt: 3_100 })
  storeA.update({ ranking: { excludeCam: false }, updatedAt: 3_200 })

  // Persisted disk reload retains debridCleared & indexersCleared across restarts and unrelated saves.
  const storeAReopened = createExternalStore(dirA)
  assert.equal(storeAReopened.get().debridCleared, true)
  assert.equal(storeAReopened.get().indexersCleared, true)

  // Real exportForSync() carries deletion intent to Device B, which clears both lists and persists clear intent.
  const clearExport = storeAReopened.exportForSync()
  assert.equal(clearExport.debridCleared, true)
  assert.equal(clearExport.indexersCleared, true)
  assert.equal(storeB.importFromSync(clearExport), true)
  assert.equal(storeB.get().debrid.length, 0)
  assert.equal(storeB.get().debridCleared, true)
  assert.equal(storeB.get().indexers.length, 0)
  assert.equal(storeB.get().indexersCleared, true)

  // Device B then makes an unrelated save and exports: providers stay cleared and never resurrect.
  storeB.update({ ranking: { preferHdr: true }, updatedAt: 4_000 })
  const bReopened = createExternalStore(dirB)
  assert.equal(bReopened.get().debridCleared, true)
  assert.equal(bReopened.get().indexersCleared, true)
  assert.equal(storeAReopened.importFromSync(bReopened.exportForSync()), true)
  assert.equal(storeAReopened.get().debrid.length, 0)
  assert.equal(storeAReopened.get().indexers.length, 0)

  // Adding a provider back resets the clear flag to false.
  storeAReopened.update({
    debrid: [{ id: 'tb-2', type: 'torbox', name: 'TorBox 2', apiKey: 'tb-restored-789' }],
    updatedAt: 5_000
  })
  assert.equal(storeAReopened.get().debridCleared, false)
  assert.equal(bReopened.importFromSync(storeAReopened.exportForSync()), true)
  assert.equal(bReopened.get().debrid.length, 1)
  assert.equal(bReopened.get().debrid[0].apiKey, 'tb-restored-789')
  assert.equal(bReopened.get().debridCleared, false)
})

test('importing newer never-configured peer preserves local deletion markers against USB resurrection', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-clear-retain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const dirA = join(root, 'device-a')
  const dirFresh = join(root, 'device-fresh')
  const usbDir = join(root, 'usb-peer-seed')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirFresh, { recursive: true })
  mkdirSync(usbDir, { recursive: true })

  // Old USB drive still holds the deleted TorBox + indexer keys.
  createExternalStore(usbDir).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-old-usb-key' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Indexer',
        url: 'https://indexer.example/api',
        apiKey: 'ix-old-usb-key'
      }
    ],
    updatedAt: 1_000
  })

  // Device A had providers, then explicitly deleted both lists.
  const storeA = createExternalStore(dirA)
  storeA.update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-old-usb-key' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Indexer',
        url: 'https://indexer.example/api',
        apiKey: 'ix-old-usb-key'
      }
    ],
    updatedAt: 2_000
  })
  storeA.update({ debrid: [], indexers: [], updatedAt: 3_000 })
  assert.equal(storeA.get().debridCleared, true)
  assert.equal(storeA.get().indexersCleared, true)

  // Never-configured Device Fresh saves a newer ranking preference and exports normally (clear flags false).
  const storeFresh = createExternalStore(dirFresh)
  storeFresh.update({ ranking: { maxResolution: '1080p', preferHdr: false }, updatedAt: 5_000 })
  const freshExport = storeFresh.exportForSync()
  assert.equal(freshExport.debridCleared, false)
  assert.equal(freshExport.indexersCleared, false)

  // Device A imports Fresh's newer export: ranking updates, but local deletion markers MUST be retained.
  assert.equal(storeA.importFromSync(freshExport), true)
  assert.equal(storeA.get().ranking.maxResolution, '1080p')
  assert.equal(storeA.get().debridCleared, true)
  assert.equal(storeA.get().indexersCleared, true)

  // Reopen from disk and attempt legacy USB recovery: deleted keys MUST stay deleted.
  const reopenedA = createExternalStore(dirA)
  assert.equal(reopenedA.get().debridCleared, true)
  assert.equal(reopenedA.get().indexersCleared, true)
  assert.equal(reopenedA.recoverLegacyStorage([usbDir]), false)
  assert.equal(reopenedA.get().debrid.length, 0)
  assert.equal(reopenedA.get().indexers.length, 0)
})

test('importFromSync rejects missing or zero updatedAt clears while keeping non-destructive legacy imports', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-ts-clear-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const dirPop = join(root, 'populated')
  const dirEmpty = join(root, 'empty')
  const dirLegacy = join(root, 'legacy-import')
  const usbDir = join(root, 'usb-peer-seed')
  mkdirSync(dirPop, { recursive: true })
  mkdirSync(dirEmpty, { recursive: true })
  mkdirSync(dirLegacy, { recursive: true })
  mkdirSync(usbDir, { recursive: true })

  createExternalStore(usbDir).update({
    debrid: [{ id: 'tb-u', type: 'torbox', name: 'TorBox', apiKey: 'tb-usb-recovery-key' }],
    updatedAt: 500
  })

  const populated = createExternalStore(dirPop)
  populated.update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-keep-me' }],
    indexers: [
      {
        id: 'ix-1',
        type: 'torznab',
        name: 'Indexer',
        url: 'https://indexer.example/api',
        apiKey: 'ix-keep-me'
      }
    ],
    updatedAt: 1_000
  })

  // Missing or zero updatedAt MUST NOT delete populated providers.
  assert.equal(
    populated.importFromSync({
      debrid: [],
      debridCleared: true,
      indexers: [],
      indexersCleared: true
    }),
    false
  )
  assert.equal(
    populated.importFromSync({
      debrid: [],
      debridCleared: true,
      indexers: [],
      indexersCleared: true,
      updatedAt: 0
    }),
    false
  )
  assert.equal(populated.get().debrid[0].apiKey, 'tb-keep-me')
  assert.equal(populated.get().debridCleared, false)
  assert.equal(populated.get().indexers[0].apiKey, 'ix-keep-me')
  assert.equal(populated.get().indexersCleared, false)
  assert.equal(populated.get().updatedAt, 1_000)

  // Mixed timestamp-less payload: ignore ONLY the unauthorized clear while reconciling unrelated settings.
  assert.equal(
    populated.importFromSync({
      allowExternalOverClearnet: true,
      debrid: [],
      debridCleared: true,
      updatedAt: 0
    }),
    true
  )
  assert.equal(populated.get().allowExternalOverClearnet, true)
  assert.equal(populated.get().debrid[0].apiKey, 'tb-keep-me')
  assert.equal(populated.get().debridCleared, false)
  assert.equal(populated.get().indexers[0].apiKey, 'ix-keep-me')
  assert.equal(populated.get().indexersCleared, false)
  assert.equal(populated.get().updatedAt, 1_000)

  // Re-importing the exact same mixed payload is a no-op and returns false.
  assert.equal(
    populated.importFromSync({
      allowExternalOverClearnet: true,
      debrid: [],
      debridCleared: true,
      updatedAt: 0
    }),
    false
  )

  // Missing or zero updatedAt MUST NOT persist clear markers on an empty store.
  const empty = createExternalStore(dirEmpty)
  assert.equal(
    empty.importFromSync({ debrid: [], debridCleared: true, indexers: [], indexersCleared: true }),
    false
  )
  assert.equal(
    empty.importFromSync({
      debrid: [],
      debridCleared: true,
      indexers: [],
      indexersCleared: true,
      updatedAt: 0
    }),
    false
  )
  assert.equal(empty.get().debridCleared, false)
  assert.equal(empty.get().indexersCleared, false)
  assert.equal(empty.recoverLegacyStorage([usbDir]), true)
  assert.equal(empty.get().debrid[0].apiKey, 'tb-usb-recovery-key')

  // Non-destructive legacy import without updatedAt still works and never sets clear markers.
  const legacyTarget = createExternalStore(dirLegacy)
  assert.equal(
    legacyTarget.importFromSync({
      debrid: [{ id: 'tb-leg', type: 'torbox', name: 'TorBox', apiKey: 'tb-legacy-ok' }],
      indexers: [],
      indexersCleared: true
    }),
    true
  )
  assert.equal(legacyTarget.get().debrid[0].apiKey, 'tb-legacy-ok')
  assert.equal(legacyTarget.get().indexersCleared, false)
})

test('malformed nonempty primary config is kept intact and surfaces error instead of being overwritten', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-malformed-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'cast')
  const legacyDir = join(root, 'usb-peer-seed')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(legacyDir, { recursive: true })

  const primaryPath = join(stableDir, 'external-providers.json')
  const corruptBytes = '{"debrid": [{"type": "torbox", "apiKey": "salvage-me"'
  writeFileSync(primaryPath, corruptBytes, 'utf8')

  createExternalStore(legacyDir).update({
    debrid: [{ id: 'tb-old', type: 'torbox', name: 'TorBox', apiKey: 'tb-older-backup' }]
  })

  let surfaced = null
  const store = createExternalStore(stableDir, {
    legacyStorageDirs: [legacyDir],
    onError: (err) => {
      surfaced = err
    }
  })
  assert.ok(surfaced)
  assert.ok(store.getMigrationError())
  assert.equal(store.get().debrid.length, 0)
  assert.equal(readFileSync(primaryPath, 'utf8'), corruptBytes)
  assert.throws(() => store.recoverLegacyStorage([legacyDir]))
  assert.equal(readFileSync(primaryPath, 'utf8'), corruptBytes)
})

test('late legacy recovery produces strictly newer updatedAt even when primary timestamp is ahead of local clock', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-monotonic-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const stableDir = join(root, 'cast')
  const usbDir = join(root, 'usb-peer-seed')
  const peerDir = join(root, 'linked-peer')
  mkdirSync(stableDir, { recursive: true })
  mkdirSync(usbDir, { recursive: true })
  mkdirSync(peerDir, { recursive: true })

  createExternalStore(usbDir).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-future-clock-key' }],
    updatedAt: 1_000
  })

  const futureAt = Date.now() + 60_000
  const store = createExternalStore(stableDir)
  store.update({ ranking: { maxResolution: '1080p' }, updatedAt: futureAt })

  const peerStore = createExternalStore(peerDir)
  assert.equal(peerStore.importFromSync(store.exportForSync()), true)
  assert.equal(peerStore.get().updatedAt, futureAt)

  assert.equal(typeof store.recoverLegacyStorage, 'function')
  assert.equal(store.recoverLegacyStorage([usbDir]), true)
  assert.equal(store.get().debrid[0].apiKey, 'tb-future-clock-key')
  assert.ok(store.get().updatedAt > futureAt)

  assert.equal(peerStore.importFromSync(store.exportForSync()), true)
  assert.equal(peerStore.get().debrid[0].apiKey, 'tb-future-clock-key')
})

test('recoverExternalLegacyDirs recovers late USB keys without closing peerApi and survives write errors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-ext-live-recover-'))
  const castDir = join(root, 'cast')
  const usbDir = join(root, 'usb-peer-seed')
  const roCastDir = join(root, 'readonly-cast')
  t.after(() => {
    try {
      chmodSync(roCastDir, 0o700)
    } catch (err) {
      void err
    }
    rmSync(root, { recursive: true, force: true })
  })

  mkdirSync(castDir, { recursive: true })
  mkdirSync(usbDir, { recursive: true })
  mkdirSync(roCastDir, { recursive: true })

  createExternalStore(usbDir).update({
    debrid: [{ id: 'tb-1', type: 'torbox', name: 'TorBox', apiKey: 'tb-live-usb-key' }]
  })

  const ext = createExternalStreaming({
    storage: castDir,
    configStorage: castDir,
    getNode: () => null,
    getAcquirer: () => null,
    getCinemetaUrl: () => 'https://v3-cinemeta.strem.io'
  })
  assert.equal(ext.getConfig().debrid.length, 0)

  let closed = false
  const fakePeerApi = {
    state: { external: ext },
    close: async () => {
      closed = true
    }
  }
  assert.equal(typeof workletHelpers.rememberLegacyDirs, 'function')
  assert.equal(typeof workletHelpers.recoverExternalLegacyDirs, 'function')
  const extraLegacyDirs = workletHelpers.rememberLegacyDirs([], usbDir, [usbDir])
  const recovered = await workletHelpers.recoverExternalLegacyDirs({
    peerApi: fakePeerApi,
    castStorage: castDir,
    castPeerStorage: usbDir,
    lastTrackersDir: null,
    lastDefaultFolder: null,
    extraLegacyDirs
  })
  assert.equal(recovered, true)
  assert.equal(closed, false)
  assert.equal(ext.getConfig().debrid.length, 1)
  assert.equal(ext.getConfig().debrid[0].hasApiKey, true)

  // Read-only destination failure must surface without throwing or closing the running API.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const roExt = createExternalStreaming({
      storage: roCastDir,
      configStorage: roCastDir,
      getNode: () => null,
      getAcquirer: () => null,
      getCinemetaUrl: () => 'https://v3-cinemeta.strem.io'
    })
    chmodSync(roCastDir, 0o500)
    let roClosed = false
    const roApi = {
      state: { external: roExt },
      close: async () => {
        roClosed = true
      }
    }
    const roRecovered = await workletHelpers.recoverExternalLegacyDirs({
      peerApi: roApi,
      castStorage: roCastDir,
      castPeerStorage: usbDir,
      lastTrackersDir: null,
      lastDefaultFolder: null,
      extraLegacyDirs: [usbDir]
    })
    assert.equal(roRecovered, false)
    assert.equal(roClosed, false)
  }
})
