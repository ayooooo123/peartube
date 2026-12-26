import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createCatalog } from '../src/node/catalog.js'
import { entryOwnedBytes, entryOwnedWhole } from '../src/node/blobs.js'
import { createCatalogCache } from '../src/node/catalog-cache.js'
import { createNode } from '../src/index.js'

const HEX_A = 'a'.repeat(64)
const HEX_B = 'b'.repeat(64)
const HEX_C = 'c'.repeat(64)
const HEX_D = 'd'.repeat(64)
const SOURCE_KEY = '1'.repeat(64)

function makeMockCatalogCtx(rawEntries) {
  const primaryCache = {
    entries: rawEntries,
    byId: new Map(),
    discovered: []
  }
  const extraSources = new Map()
  return {
    channel: {
      primaryKey: SOURCE_KEY,
      primaryCache,
      usePrimary: () => true,
      hasEntries: () => rawEntries.length > 0,
      refreshPrimaryCache: async () => {},
      viewEpoch: () => 1,
      bumpView: () => {}
    },
    sources: {
      extraSources,
      listSources: () => [],
      refreshSourceCache: async () => {},
      wakeSource: async () => null
    },
    storage: {
      coreStorage: {
        getInfos: async (discs) => discs.map(() => null)
      },
      store: {
        get: () => {
          throw new Error('unexpected core open in unit test')
        }
      }
    },
    blobs: {
      ownedBlobs: new Map(),
      slotSet: new Set(),
      blobCores: new Map(),
      cachedBlobs: new Map(),
      absentDisc: new Set(),
      blobDisc: (hex) => ({ hex, buf: Buffer.from(hex, 'hex') }),
      resolveVideoKey: () => null,
      entryCachedBytes: async () => 0,
      isWholeOwned: (entry) => entryOwnedWhole(entry, undefined),
      ownedHeldBytes: (entry) => entryOwnedBytes(entry, undefined),
      isHeldBlob: () => false,
      isPinnedKey: () => false,
      setAlternates: () => {},
      entryHealth: () => ({ open: false, wholePeers: 0 }),
      streamUrl: (entry) => `http://127.0.0.1:8175/?key=${entry.blobs}&len=${entry.blob.byteLength}`
    },
    net: {
      offerCopy: () => {},
      isDiscoverySettled: () => false
    },
    replication: {
      registerKey: () => {}
    },
    life: { closing: false },
    update: () => {}
  }
}

test('catalog excludes unstreamable announces while keeping genuine remote uncached P2P albums and movies', async () => {
  const validRemoteTrack = {
    type: 'announce',
    id: 'mb:soadsteal0001:s01e01',
    title: 'System of a Down · Steal This Album!',
    size: 28_500_000,
    sha256: HEX_A,
    blobs: HEX_B,
    blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: 28_500_000 },
    music: { artist: 'System of a Down', title: 'Chic N Stu' }
  }
  const validRemoteMovie = {
    type: 'announce',
    id: 'imdb:tt0133093',
    title: 'The Matrix (1999)',
    size: 4_200_000_000,
    sha256: HEX_C,
    blobs: HEX_D,
    blob: { blockOffset: 0, blockLength: 8011, byteOffset: 0, byteLength: 4_200_000_000 }
  }
  const zeroSizeTrack = {
    type: 'announce',
    id: 'mb:soadtox000001:s01e01',
    title: 'System of a Down · Toxicity',
    size: 0,
    sha256: HEX_A,
    blobs: HEX_B,
    blob: { blockOffset: 0, blockLength: 0, byteOffset: 0, byteLength: 0 },
    music: { artist: 'System of a Down', title: 'Prison Song' }
  }
  const zeroBlockTrack = {
    type: 'announce',
    id: 'mb:soadmez000001:s01e01',
    title: 'System of a Down · Mezmerize',
    size: 12_000_000,
    sha256: HEX_C,
    blobs: HEX_D,
    blob: { blockOffset: 0, blockLength: 0, byteOffset: 0, byteLength: 12_000_000 },
    music: { artist: 'System of a Down', title: 'B.Y.O.B.' }
  }
  const missingBlobsTrack = {
    type: 'announce',
    id: 'mb:soadhyp000001:s01e01',
    title: 'System of a Down · Hypnotize',
    size: 9_000_000,
    sha256: HEX_A,
    blobs: '',
    blob: { blockOffset: 0, blockLength: 18, byteOffset: 0, byteLength: 9_000_000 },
    music: { artist: 'System of a Down', title: 'Attack' }
  }

  const ctx = makeMockCatalogCtx([
    { sub: 'mb:soadsteal0001:s01e01/w/b:0', entry: validRemoteTrack },
    { sub: 'imdb:tt0133093/w/d:0', entry: validRemoteMovie },
    { sub: 'mb:soadtox000001:s01e01/w/z:0', entry: zeroSizeTrack },
    { sub: 'mb:soadmez000001:s01e01/w/m:0', entry: zeroBlockTrack },
    { sub: 'mb:soadhyp000001:s01e01/w/h:0', entry: missingBlobsTrack }
  ])
  const catalog = createCatalog(ctx)
  const results = await catalog.search()
  const ids = results.map((r) => r.id)

  assert.deepEqual(ids, ['mb:soadsteal0001:s01e01', 'imdb:tt0133093'])
  // Genuine remote uncached P2P entries stay visible with local=false and cachedBytes=0.
  const remoteAlbumTrack = results.find((r) => r.id === 'mb:soadsteal0001:s01e01')
  assert.equal(remoteAlbumTrack.local, false)
  assert.equal(remoteAlbumTrack.cachedBytes, 0)
  assert.equal(remoteAlbumTrack.size, 28_500_000)
  assert.ok(remoteAlbumTrack.streamUrl.includes(HEX_B))
})

test('catalog-cache hydration drops zero-byte and missing-blob announces while preserving remote P2P entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-catcache-streamable-'))
  try {
    const validTrack = {
      type: 'announce',
      id: 'mb:soadsteal0001:s01e02',
      title: 'System of a Down · Steal This Album!',
      size: 24_000_000,
      sha256: HEX_A,
      blobs: HEX_B,
      blob: { blockOffset: 0, blockLength: 46, byteOffset: 0, byteLength: 24_000_000 },
      music: { artist: 'System of a Down', title: 'Innervision' }
    }
    const zeroTrack = {
      type: 'announce',
      id: 'mb:soadtox000001:s01e02',
      title: 'System of a Down · Toxicity',
      size: 0,
      sha256: HEX_C,
      blobs: HEX_D,
      blob: { blockOffset: 0, blockLength: 0, byteOffset: 0, byteLength: 0 },
      music: { artist: 'System of a Down', title: 'Needles' }
    }
    const missingBlobs = {
      type: 'announce',
      id: 'mb:soadhyp000001:s01e02',
      title: 'System of a Down · Hypnotize',
      size: 10_000_000,
      sha256: HEX_A,
      blobs: null,
      blob: { blockOffset: 0, blockLength: 20, byteOffset: 0, byteLength: 10_000_000 }
    }

    writeFileSync(
      join(dir, 'catalog-cache.json'),
      JSON.stringify({
        version: 1,
        primary: {
          key: SOURCE_KEY,
          syncedAt: Date.now(),
          entries: [
            ['sub-valid', validTrack],
            ['sub-zero', zeroTrack],
            ['sub-missing', missingBlobs]
          ],
          discovered: []
        },
        channels: {
          [HEX_C]: {
            syncedAt: Date.now(),
            entries: [
              ['sub-valid', validTrack],
              ['sub-zero', zeroTrack],
              ['sub-missing', missingBlobs]
            ],
            discovered: []
          }
        }
      })
    )

    const registered = []
    const primaryCache = { entries: [], byId: new Map(), bySub: new Map(), discovered: [] }
    const ctx = {
      identity: {
        isVaultConfigured: () => false,
        isVaultLocked: () => false,
        onVaultLock: () => () => {},
        onVaultUnlock: () => () => {}
      },
      channel: {
        primaryKey: SOURCE_KEY,
        primaryCache,
        markHasEntries: () => {},
        bumpView: () => {}
      },
      replication: {
        registerKey: (blobs, scope) => registered.push({ blobs, scope })
      },
      life: { closing: false },
      update: () => {}
    }

    const cache = createCatalogCache(ctx, {
      storage: dir,
      extraSources: new Map(),
      registerCachedKeys: () => {}
    })
    assert.deepEqual(
      primaryCache.entries.map((it) => it.entry.id),
      ['mb:soadsteal0001:s01e02']
    )
    assert.equal(registered.length, 1)

    const src = {
      key: HEX_C,
      entries: [],
      byId: new Map(),
      bySub: new Map(),
      discovered: [],
      hydrated: false
    }
    assert.equal(cache.hydrateSource(src), true)
    assert.deepEqual(
      src.entries.map((it) => it.entry.id),
      ['mb:soadsteal0001:s01e02']
    )
    cache.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('node.publish and node.publishChannel reject zero-byte / zero-block announces', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-empty-publish-'))
  const node = await createNode({ storage: dir, bootstrap: [], worklet: true, streamServer: false })
  t.after(async () => {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await assert.rejects(
    () =>
      node.publish(
        {
          id: 'mb:soadempty0001:s01e01',
          title: 'System of a Down · Empty',
          music: { artist: 'System of a Down', title: 'Empty' }
        },
        Readable.from([])
      ),
    /Empty media stream/
  )

  await assert.rejects(
    () =>
      node.publishChannel({
        id: 'mb:soadempty0001:s01e02',
        title: 'System of a Down · Empty',
        size: 0,
        sha256: HEX_A,
        blobs: HEX_B,
        blob: { blockOffset: 0, blockLength: 0, byteOffset: 0, byteLength: 0 }
      }),
    /Invalid channel announce payload/
  )

  const entries = await node.search()
  assert.equal(entries.length, 0)
})
