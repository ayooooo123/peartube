import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStreaming } from '../src/external/manager.js'
import { createExternalStore } from '../src/external/store.js'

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
  assert.equal(existsSync(join(legacyPeerDir, 'external-providers.json')), true)
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), false)

  // New build opens on stableDir with legacyPeerDir as migration fallback.
  const migrated = createExternalStore(stableDir, { legacyStorageDirs: [legacyPeerDir] })
  assert.equal(migrated.get().debrid.length, 1)
  assert.equal(migrated.get().debrid[0].type, 'torbox')
  assert.equal(migrated.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(migrated.get().indexers.length, 1)
  assert.equal(migrated.get().indexers[0].apiKey, 'ix-live-secret-888')
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(stableDir, 'external-providers.json')).mode & 0o777, 0o600)
  }

  // Subsequent opens without the legacy dir present still read the migrated keys from stableDir.
  rmSync(legacyPeerDir, { recursive: true, force: true })
  const reopened = createExternalStore(stableDir)
  assert.equal(reopened.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(reopened.get().indexers[0].apiKey, 'ix-live-secret-888')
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

test('importFromSync with newer updatedAt and empty debrid/indexers preserves local keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const store = createExternalStore(dir)
  store.update({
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

  // Another paired device with no configured providers toggles a ranking pref with a newer timestamp.
  const changed = store.importFromSync({
    debrid: [],
    indexers: [],
    ranking: { maxResolution: '1080p', preferHdr: false },
    updatedAt: 2_000
  })
  assert.equal(changed, true)
  assert.equal(store.get().ranking.maxResolution, '1080p')
  assert.equal(store.get().ranking.preferHdr, false)
  assert.equal(store.get().debrid.length, 1)
  assert.equal(store.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(store.get().indexers.length, 1)
  assert.equal(store.get().indexers[0].apiKey, 'ix-local-key-456')

  // Persisted file on disk must also keep both local keys.
  const reopened = createExternalStore(dir)
  assert.equal(reopened.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(reopened.get().indexers[0].apiKey, 'ix-local-key-456')

  // Explicit deletion markers clear providers intentionally when present.
  const cleared = reopened.importFromSync({
    debrid: [],
    indexers: [],
    clearDebrid: true,
    clearIndexers: true,
    updatedAt: 3_000
  })
  assert.equal(cleared, true)
  assert.equal(reopened.get().debrid.length, 0)
  assert.equal(reopened.get().indexers.length, 0)
})
