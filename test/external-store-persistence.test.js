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

const torbox = (apiKey, extra = {}) => ({
  id: 'tb-1',
  type: 'torbox',
  name: 'TorBox',
  apiKey,
  ...extra
})

const indexer = (apiKey, extra = {}) => ({
  id: 'ix-1',
  type: 'torznab',
  name: 'Indexer',
  url: 'https://indexer.example/api',
  apiKey,
  ...extra
})

function makeDirs(t, prefix, names, chmodDirs = []) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const dirs = {}
  for (const name of names) {
    dirs[name] = join(root, name)
    mkdirSync(dirs[name], { recursive: true })
  }
  t.after(() => {
    for (const key of chmodDirs) {
      if (existsSync(dirs[key])) chmodSync(dirs[key], 0o700)
    }
    rmSync(root, { recursive: true, force: true })
  })
  return dirs
}

function makeStreaming(storage, configStorage, extra = {}) {
  return createExternalStreaming({
    storage,
    configStorage,
    getNode: () => null,
    getAcquirer: () => null,
    getCinemetaUrl: () => 'https://v3-cinemeta.strem.io',
    ...extra
  })
}

test('createExternalStore migrates external-providers.json from legacy storage dir to stable dir on open', (t) => {
  const { 'peer-seed': legacyPeerDir, cast: stableDir } = makeDirs(t, 'peartube-ext-migrate-', [
    'peer-seed',
    'cast'
  ])

  const legacyStore = createExternalStore(legacyPeerDir)
  legacyStore.update({
    debrid: [torbox('tb-live-secret-999')],
    indexers: [indexer('ix-live-secret-888', { name: 'My Torznab' })]
  })
  const legacyPath = join(legacyPeerDir, 'external-providers.json')
  const legacyBefore = readFileSync(legacyPath, 'utf8')
  assert.equal(existsSync(legacyPath), true)
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), false)

  const migrated = createExternalStore(stableDir, { legacyStorageDirs: [legacyPeerDir] })
  assert.equal(migrated.get().debrid.length, 1)
  assert.equal(migrated.get().debrid[0].type, 'torbox')
  assert.equal(migrated.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(migrated.get().indexers.length, 1)
  assert.equal(migrated.get().indexers[0].apiKey, 'ix-live-secret-888')
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), true)
  assert.equal(readFileSync(legacyPath, 'utf8'), legacyBefore)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(stableDir, 'external-providers.json')).mode & 0o777, 0o600)
  }

  rmSync(legacyPeerDir, { recursive: true, force: true })
  const reopened = createExternalStore(stableDir)
  assert.equal(reopened.get().debrid[0].apiKey, 'tb-live-secret-999')
  assert.equal(reopened.get().indexers[0].apiKey, 'ix-live-secret-888')
})

test('legacy migration ignores 0-byte destination and valid-but-empty earlier candidate', (t) => {
  const {
    cast: stableDir,
    'empty-legacy': emptyLegacy,
    'usb-peer-seed': populatedLegacy
  } = makeDirs(t, 'peartube-ext-precedence-', ['cast', 'empty-legacy', 'usb-peer-seed'])

  writeFileSync(join(stableDir, 'external-providers.json'), '')
  createExternalStore(emptyLegacy).update({ ranking: { maxResolution: '1080p' } })
  createExternalStore(populatedLegacy).update({
    debrid: [torbox('tb-usb-secret-111')],
    indexers: [
      indexer('ix-usb-secret-222', { name: 'Prowlarr', url: 'https://prowlarr.example/api' })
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
  const { cast: stableDir, 'usb-peer-seed': usbPeerDir } = makeDirs(t, 'peartube-ext-late-', [
    'cast',
    'usb-peer-seed'
  ])

  createExternalStore(usbPeerDir).update({
    debrid: [torbox('tb-late-usb-key')],
    indexers: [indexer('ix-late-usb-key')]
  })

  const store = createExternalStore(stableDir)
  store.update({ ranking: { maxResolution: '1080p', preferHdr: false } })
  assert.equal(store.get().debrid.length, 0)
  assert.equal(store.get().debridCleared, false)
  assert.equal(store.get().indexers.length, 0)
  assert.equal(store.get().indexersCleared, false)

  store.update({ indexers: [] })
  assert.equal(store.get().indexersCleared, true)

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
  const { 'readonly-cast': stableDir, legacy: legacyDir } = makeDirs(
    t,
    'peartube-ext-write-err-',
    ['readonly-cast', 'legacy'],
    ['readonly-cast']
  )

  createExternalStore(legacyDir).update({ debrid: [torbox('tb-durable-key')] })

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
  assert.equal(store.get().debrid.length, 0)
  assert.throws(() => store.recoverLegacyStorage([legacyDir]))
  assert.equal(existsSync(join(legacyDir, 'external-providers.json')), true)

  chmodSync(stableDir, 0o700)
  assert.equal(store.recoverLegacyStorage([legacyDir]), true)
  assert.equal(store.getMigrationError(), null)
  assert.equal(store.get().debrid[0].apiKey, 'tb-durable-key')
})

test('switching peer storage dir preserves TorBox and indexer keys in stable configStorage', async (t) => {
  const {
    cast: stableDir,
    'peer-a': peerA,
    'peer-b': peerB
  } = makeDirs(t, 'peartube-ext-switch-', ['cast', 'peer-a', 'peer-b'])

  const extA = makeStreaming(peerA, stableDir, { legacyConfigStorageDirs: [peerA] })
  await extA.updateConfig({
    debrid: [torbox('tb-keep-across-switch')],
    indexers: [
      indexer('ix-keep-across-switch', { name: 'Prowlarr', url: 'https://prowlarr.example/api' })
    ]
  })
  assert.equal(existsSync(join(stableDir, 'external-providers.json')), true)
  assert.equal(existsSync(join(peerA, 'external-providers.json')), false)

  const extB = makeStreaming(peerB, stableDir, { legacyConfigStorageDirs: [peerB, peerA] })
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
  const {
    'device-a': dirA,
    'device-b': dirB,
    'device-fresh': dirFresh
  } = makeDirs(t, 'peartube-ext-sync-roundtrip-', ['device-a', 'device-b', 'device-fresh'])

  const storeA = createExternalStore(dirA)
  storeA.update({
    debrid: [torbox('tb-local-key-123')],
    indexers: [indexer('ix-local-key-456')],
    ranking: { maxResolution: '2160p', preferHdr: true },
    updatedAt: 1_000
  })
  const storeB = createExternalStore(dirB)
  assert.equal(storeB.importFromSync(storeA.exportForSync()), true)
  assert.equal(storeB.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(storeB.get().indexers[0].apiKey, 'ix-local-key-456')

  const storeFresh = createExternalStore(dirFresh)
  storeFresh.update({ ranking: { maxResolution: '1080p', preferHdr: false }, updatedAt: 2_000 })
  const freshExport = storeFresh.exportForSync()
  assert.equal(freshExport.debridCleared, false)
  assert.equal(freshExport.indexersCleared, false)

  assert.equal(storeB.importFromSync(freshExport), true)
  assert.equal(storeB.get().ranking.maxResolution, '1080p')
  assert.equal(storeB.get().debrid[0].apiKey, 'tb-local-key-123')
  assert.equal(storeB.get().indexers[0].apiKey, 'ix-local-key-456')

  storeA.update({ debrid: [], updatedAt: 3_000 })
  storeA.update({ indexers: [], updatedAt: 3_100 })
  storeA.update({ ranking: { excludeCam: false }, updatedAt: 3_200 })

  const storeAReopened = createExternalStore(dirA)
  assert.equal(storeAReopened.get().debridCleared, true)
  assert.equal(storeAReopened.get().indexersCleared, true)

  const clearExport = storeAReopened.exportForSync()
  assert.equal(clearExport.debridCleared, true)
  assert.equal(clearExport.indexersCleared, true)
  assert.equal(storeB.importFromSync(clearExport), true)
  assert.equal(storeB.get().debrid.length, 0)
  assert.equal(storeB.get().debridCleared, true)
  assert.equal(storeB.get().indexers.length, 0)
  assert.equal(storeB.get().indexersCleared, true)

  storeB.update({ ranking: { preferHdr: true }, updatedAt: 4_000 })
  const bReopened = createExternalStore(dirB)
  assert.equal(bReopened.get().debridCleared, true)
  assert.equal(bReopened.get().indexersCleared, true)
  assert.equal(storeAReopened.importFromSync(bReopened.exportForSync()), true)
  assert.equal(storeAReopened.get().debrid.length, 0)
  assert.equal(storeAReopened.get().indexers.length, 0)

  storeAReopened.update({
    debrid: [torbox('tb-restored-789', { id: 'tb-2', name: 'TorBox 2' })],
    updatedAt: 5_000
  })
  assert.equal(storeAReopened.get().debridCleared, false)
  assert.equal(bReopened.importFromSync(storeAReopened.exportForSync()), true)
  assert.equal(bReopened.get().debrid.length, 1)
  assert.equal(bReopened.get().debrid[0].apiKey, 'tb-restored-789')
  assert.equal(bReopened.get().debridCleared, false)
})

test('importing newer never-configured peer preserves local deletion markers against USB resurrection', (t) => {
  const {
    'device-a': dirA,
    'device-fresh': dirFresh,
    'usb-peer-seed': usbDir
  } = makeDirs(t, 'peartube-ext-clear-retain-', ['device-a', 'device-fresh', 'usb-peer-seed'])

  const oldProviders = {
    debrid: [torbox('tb-old-usb-key')],
    indexers: [indexer('ix-old-usb-key')]
  }
  createExternalStore(usbDir).update({ ...oldProviders, updatedAt: 1_000 })

  const storeA = createExternalStore(dirA)
  storeA.update({ ...oldProviders, updatedAt: 2_000 })
  storeA.update({ debrid: [], indexers: [], updatedAt: 3_000 })
  assert.equal(storeA.get().debridCleared, true)
  assert.equal(storeA.get().indexersCleared, true)

  const storeFresh = createExternalStore(dirFresh)
  storeFresh.update({ ranking: { maxResolution: '1080p', preferHdr: false }, updatedAt: 5_000 })
  const freshExport = storeFresh.exportForSync()
  assert.equal(freshExport.debridCleared, false)
  assert.equal(freshExport.indexersCleared, false)

  assert.equal(storeA.importFromSync(freshExport), true)
  assert.equal(storeA.get().ranking.maxResolution, '1080p')
  assert.equal(storeA.get().debridCleared, true)
  assert.equal(storeA.get().indexersCleared, true)

  const reopenedA = createExternalStore(dirA)
  assert.equal(reopenedA.get().debridCleared, true)
  assert.equal(reopenedA.get().indexersCleared, true)
  assert.equal(reopenedA.recoverLegacyStorage([usbDir]), false)
  assert.equal(reopenedA.get().debrid.length, 0)
  assert.equal(reopenedA.get().indexers.length, 0)
})

test('importFromSync rejects missing or zero updatedAt clears while keeping non-destructive legacy imports', (t) => {
  const {
    populated: dirPop,
    empty: dirEmpty,
    'legacy-import': dirLegacy,
    'usb-peer-seed': usbDir
  } = makeDirs(t, 'peartube-ext-ts-clear-', [
    'populated',
    'empty',
    'legacy-import',
    'usb-peer-seed'
  ])

  createExternalStore(usbDir).update({
    debrid: [torbox('tb-usb-recovery-key', { id: 'tb-u' })],
    updatedAt: 500
  })

  const populated = createExternalStore(dirPop)
  populated.update({
    debrid: [torbox('tb-keep-me')],
    indexers: [indexer('ix-keep-me')],
    updatedAt: 1_000
  })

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

  assert.equal(
    populated.importFromSync({
      allowExternalOverClearnet: true,
      debrid: [],
      debridCleared: true,
      updatedAt: 0
    }),
    false
  )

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
  const { cast: stableDir, 'usb-peer-seed': legacyDir } = makeDirs(t, 'peartube-ext-malformed-', [
    'cast',
    'usb-peer-seed'
  ])

  const primaryPath = join(stableDir, 'external-providers.json')
  const corruptBytes = '{"debrid": [{"type": "torbox", "apiKey": "salvage-me"'
  writeFileSync(primaryPath, corruptBytes, 'utf8')

  createExternalStore(legacyDir).update({ debrid: [torbox('tb-older-backup', { id: 'tb-old' })] })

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
  const {
    cast: stableDir,
    'usb-peer-seed': usbDir,
    'linked-peer': peerDir
  } = makeDirs(t, 'peartube-ext-monotonic-', ['cast', 'usb-peer-seed', 'linked-peer'])

  createExternalStore(usbDir).update({
    debrid: [torbox('tb-future-clock-key')],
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
  const {
    cast: castDir,
    'usb-peer-seed': usbDir,
    'readonly-cast': roCastDir
  } = makeDirs(
    t,
    'peartube-ext-live-recover-',
    ['cast', 'usb-peer-seed', 'readonly-cast'],
    ['readonly-cast']
  )

  createExternalStore(usbDir).update({ debrid: [torbox('tb-live-usb-key')] })

  const ext = makeStreaming(castDir, castDir)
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

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const roExt = makeStreaming(roCastDir, roCastDir)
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
