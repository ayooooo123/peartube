import test from 'node:test'
import assert from 'node:assert/strict'
import { createCatalog } from '../src/node/catalog.js'
import { entryOwnedBytes, entryOwnedWhole } from '../src/node/blobs.js'

const SIZE = 28_000_000
const SOURCE_KEY = '1'.repeat(64)

// A 64-hex string unique to `i` (all lowercase, so it satisfies HEX64).
function hexFor(i) {
  return i.toString(16).padStart(64, '0')
}

// Builds a catalog ctx whose in-memory swarm state is fixed per entry, so every
// (owned/cache, open, wholePeers, settled, rangesKnown) combination is deterministic and the listing can
// be proven to read only in-memory state: `entryHealth` reports all of them for the core that serves. The
// listed copy's own topic (`isDiscoverySettled`) can differ from it after a failover (`ownTopicSettled`). Any DHT lookup/announce/bucket join or core open during the listing is recorded
// (or throws), so the test fails if the availability fields ever provoke network traffic.
export function makeAvailabilityCtx(specs) {
  const rawEntries = specs.map((s, i) => ({ sub: `${s.id}/w/${i}:0`, entry: s.entry }))
  const primaryCache = { entries: rawEntries, byId: new Map(), discovered: [] }
  const ownedBlobs = new Map()
  const cachedBlobs = new Map()
  const health = new Map()
  const ownTopic = new Map()
  const cachedByHex = new Map()
  for (const s of specs) {
    const hex = s.entry.blobs
    const { blockOffset, blockLength, byteOffset, byteLength } = s.entry.blob
    if (s.owned)
      ownedBlobs.set(hex, {
        length: blockOffset + blockLength,
        byteLength: byteOffset + byteLength
      })
    if (!s.owned && s.cached > 0) cachedBlobs.set(hex, { blocks: 1, length: 1 })
    health.set(hex, {
      open: s.open,
      wholePeers: s.wholePeers,
      discoverySettled: s.settled,
      discovering: s.discovering,
      rangesKnown: s.rangesKnown
    })
    ownTopic.set(hex, s.ownTopicSettled ?? s.settled)
    cachedByHex.set(hex, s.cached)
  }
  const calls = { entryHealth: 0, lookups: [] }
  const ctx = {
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
      extraSources: new Map(),
      listSources: () => [],
      refreshSourceCache: async () => {},
      wakeSource: async () => null
    },
    storage: {
      coreStorage: { getInfos: async (discs) => discs.map(() => null) },
      store: {
        get: () => {
          throw new Error('unexpected core open in unit test')
        }
      }
    },
    blobs: {
      ownedBlobs,
      slotSet: new Set(),
      blobCores: new Map(),
      cachedBlobs,
      absentDisc: new Set(),
      blobDisc: (hex) => ({ hex, buf: Buffer.from(hex, 'hex') }),
      resolveVideoKey: () => null,
      entryCachedBytes: async (core, entry) => cachedByHex.get(entry.blobs) || 0,
      isWholeOwned: (entry) => entryOwnedWhole(entry, ownedBlobs.get(entry.blobs)),
      ownedHeldBytes: (entry) => entryOwnedBytes(entry, ownedBlobs.get(entry.blobs)),
      isHeldBlob: () => false,
      isPinnedKey: () => false,
      setAlternates: () => {},
      entryHealth: (entry) => {
        calls.entryHealth++
        return health.get(entry.blobs) || { open: false, wholePeers: 0 }
      },
      blobCore: () => {
        throw new Error('catalog listing must not open a core')
      },
      streamUrl: (entry) => `http://127.0.0.1:8175/?key=${entry.blobs}&len=${entry.blob.byteLength}`
    },
    net: {
      offerCopy: () => {},
      isDiscoverySettled: (hex) => ownTopic.get(hex) === true,
      lookupContent: () => {
        calls.lookups.push('lookupContent')
      },
      wantContent: () => {
        calls.lookups.push('wantContent')
      },
      announceContent: () => {
        calls.lookups.push('announceContent')
      },
      joinContentBucket: () => {
        calls.lookups.push('joinContentBucket')
      },
      refreshOverlayTopic: () => {
        calls.lookups.push('refreshOverlayTopic')
      }
    },
    replication: { registerKey: () => {} },
    life: { closing: false },
    update: () => {}
  }
  return { ctx, calls }
}

test('catalog availability: exact open/seeders/swarmState/playable across every local/cache/swarm combination', async () => {
  const specs = []
  const states = [
    { name: 'owned', owned: true, cached: SIZE },
    { name: 'cached-full', owned: false, cached: SIZE },
    { name: 'cached-partial', owned: false, cached: Math.floor(SIZE / 2) },
    { name: 'uncached', owned: false, cached: 0 }
  ]
  // What this node has open: a closed core, or an open one with 0 or 2 whole peers whose ranges are known or not.
  const swarms = [{ open: false, wholePeers: 0, rangesKnown: false }]
  for (const wholePeers of [0, 2]) {
    for (const rangesKnown of [false, true]) swarms.push({ open: true, wholePeers, rangesKnown })
  }
  let n = 0
  for (const s of states) {
    for (const swarm of swarms) {
      for (const [settled, discovering] of [
        [false, false],
        [false, true],
        [true, false]
      ]) {
        const id = `mb:avail${n.toString(16)}:s01e01`
        specs.push({
          id,
          owned: s.owned,
          cached: s.cached,
          ...swarm,
          settled,
          discovering,
          entry: {
            type: 'announce',
            id,
            title: `Availability ${n}`,
            size: SIZE,
            sha256: hexFor(0x100000 + n + 1),
            blobs: hexFor(n + 1),
            blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE },
            music: { artist: 'System of a Down', title: `Track ${n}` }
          }
        })
        n++
      }
    }
  }

  const { ctx, calls } = makeAvailabilityCtx(specs)
  const catalog = createCatalog(ctx)
  const results = await catalog.search()
  assert.equal(results.length, specs.length)

  // Availability is derived purely from in-memory reads: once per deduped entry for `entryHealth`, and
  // zero DHT lookups/announces/bucket joins or core opens while listing.
  assert.equal(
    calls.entryHealth,
    specs.length,
    'open/seeders must come from in-memory entryHealth, once per deduped entry'
  )
  assert.deepEqual(
    calls.lookups,
    [],
    'catalog listing must not trigger any DHT lookup/announce/bucket join'
  )

  const byId = new Map(results.map((r) => [r.id, r]))
  for (const s of specs) {
    const r = byId.get(s.id)
    assert.ok(r, `missing result for ${s.id}`)
    const fullCache = s.cached >= SIZE && SIZE > 0
    const seeders = s.open ? s.wholePeers : 0
    // A seeder whose ranges have not arrived reads as 0 whole peers, so only known ranges settle the entry.
    // Without a verdict, only an open core whose lookup runs is discovering.
    let swarmState = 'idle'
    if (s.open && s.settled && s.rangesKnown) swarmState = 'settled'
    else if (s.open && s.discovering) swarmState = 'discovering'
    const playable = Boolean(s.owned || fullCache || (s.open && seeders > 0))
    assert.equal(r.open, s.open, `open for ${s.id}`)
    assert.equal(r.seeders, seeders, `seeders for ${s.id}`)
    assert.equal(r.swarmState, swarmState, `swarmState for ${s.id}`)
    assert.equal(r.playable, playable, `playable for ${s.id}`)
    // Backwards-compatible fields are preserved.
    assert.equal(r.local, s.owned, `local for ${s.id}`)
    assert.equal(r.cachedBytes, s.owned ? SIZE : s.cached, `cachedBytes for ${s.id}`)
    assert.equal(r.size, SIZE)
  }
})

test('an opened core with 0 whole peers after discovery settles reports settled/seeders:0/playable:false', async () => {
  // The report's exact failing shape: a mirrored core that is already open, discovery completed, but no
  // peer holds the whole file, and nothing is cached here.
  const id = 'mb:soadtox:s01e01'
  const spec = {
    id,
    owned: false,
    cached: 0,
    open: true,
    wholePeers: 0,
    settled: true,
    rangesKnown: true,
    entry: {
      type: 'announce',
      id,
      title: 'System of a Down · Toxicity',
      size: SIZE,
      sha256: hexFor(0x200001),
      blobs: hexFor(0x200002),
      blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE },
      music: { artist: 'System of a Down', title: 'Prison Song' }
    }
  }
  const { ctx } = makeAvailabilityCtx([spec])
  const results = await createCatalog(ctx).search()
  assert.equal(results.length, 1)
  const r = results[0]
  assert.equal(r.open, true)
  assert.equal(r.seeders, 0)
  assert.equal(r.swarmState, 'settled')
  assert.equal(r.playable, false)
})

test('a complete local copy plays offline regardless of open/seeders/discovery', async () => {
  const id = 'mb:soadsteal:s01e01'
  const spec = {
    id,
    owned: true,
    cached: SIZE,
    open: false,
    wholePeers: 0,
    settled: false,
    rangesKnown: false,
    entry: {
      type: 'announce',
      id,
      title: 'System of a Down · Steal This Album!',
      size: SIZE,
      sha256: hexFor(0x300001),
      blobs: hexFor(0x300002),
      blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE },
      music: { artist: 'System of a Down', title: 'Chic N Stu' }
    }
  }
  const { ctx } = makeAvailabilityCtx([spec])
  const results = await createCatalog(ctx).search()
  assert.equal(results.length, 1)
  const r = results[0]
  assert.equal(r.open, false)
  assert.equal(r.seeders, 0)
  assert.equal(r.swarmState, 'idle')
  assert.equal(r.playable, true)
})

test('after a failover, the swarm state follows the copy that serves, not the listed copy topic', async () => {
  const spec = (n, ownTopicSettled, settled) => {
    const id = `mb:failover:s01e0${n}`
    return {
      id,
      owned: false,
      cached: 0,
      open: true,
      wholePeers: 0,
      settled,
      discovering: !settled,
      ownTopicSettled,
      rangesKnown: true,
      entry: {
        type: 'announce',
        id,
        title: `Failover ${n}`,
        size: SIZE,
        sha256: hexFor(0x400000 + n),
        blobs: hexFor(0x410000 + n),
        blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE }
      }
    }
  }
  // 1: the listed copy's lookup never settles, the serving copy's lookup did. 2: the reverse.
  const { ctx } = makeAvailabilityCtx([spec(1, false, true), spec(2, true, false)])
  const byId = new Map((await createCatalog(ctx).search()).map((r) => [r.id, r]))
  assert.equal(byId.get('mb:failover:s01e01').swarmState, 'settled', 'the serving copy settled')
  assert.equal(
    byId.get('mb:failover:s01e02').swarmState,
    'discovering',
    'a settled listed copy does not settle a serving copy that is still discovering'
  )
})

test('shared slots use the core estimate for storage and file sizes for playback', async () => {
  const key = hexFor(0x440000)
  const sizes = [400 * 1024 + 11, 1050 * 1024 + 7]
  const byteLength = sizes[0] + sizes[1]
  const specs = sizes.map((size, i) => ({
    entry: {
      type: 'announce',
      id: `clip:shared${i}`,
      title: 'Shared ' + i,
      size,
      sha256: hexFor(0x450000 + i),
      blobs: key,
      blob: {
        blockOffset: i ? 7 : 0,
        blockLength: i ? 3 : 7,
        byteOffset: i ? sizes[0] : 0,
        byteLength: size
      }
    }
  }))
  for (const [first, second, orphan] of [
    [7, 0, 0],
    [0, 3, 524288],
    [4, 1, 524288],
    [7, 3, 0]
  ]) {
    const { ctx } = makeAvailabilityCtx(specs)
    ctx.blobs.cachedBlobs.set(key, { blocks: first + second, byteLength, length: 10 })
    ctx.blobs.entryCachedBytes = async (_, entry, usage) => {
      const blocks = entry.blob.blockOffset ? second : first
      if (usage) usage.blocks = blocks
      return Math.round((blocks / entry.blob.blockLength) * entry.size)
    }
    const rows = await createCatalog(ctx).search()
    assert.deepEqual(
      rows.map((r) => r.cachedBytes),
      [Math.round((first / 7) * sizes[0]), Math.round((second / 3) * sizes[1])]
    )
    const total = Math.round(((first + second) / 10) * byteLength) + orphan
    assert.equal(total - rows.reduce((n, r) => n + (r.listedBytes ?? r.cachedBytes), 0), orphan)
  }
})

test('a film that failed over between two copies owns the bytes held of both', async () => {
  const copy = (n, cached) => ({
    cached,
    open: true,
    wholePeers: 1,
    settled: true,
    rangesKnown: true,
    entry: {
      type: 'announce',
      id: 'imdb:tt0133093',
      title: 'The Matrix',
      size: SIZE,
      sha256: hexFor(0x420000),
      blobs: hexFor(0x430000 + n),
      blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE }
    }
  })
  const first = copy(1, SIZE)
  const alias = copy(1, SIZE)
  alias.entry.id = 'imdb:tt0133094'
  const other = copy(1, SIZE)
  other.entry.id = 'imdb:tt0133095'
  other.entry.blob.blockOffset = 55
  for (const [specs, titles, bytes] of [
    [[first], 1, SIZE],
    [[first, first], 1, SIZE],
    [[first, alias], 2, SIZE],
    [[first, alias, other], 3, 2 * SIZE]
  ]) {
    const rows = await createCatalog(makeAvailabilityCtx(specs).ctx).search()
    assert.equal(rows.length, titles)
    assert.ok(rows.every((r) => r.cachedBytes === SIZE))
    assert.equal(
      rows.reduce((n, r) => n + (r.listedBytes ?? r.cachedBytes), 0),
      bytes
    )
  }
  // It played the first publisher's copy for 1 MB, then failed over to the second.
  const { ctx } = makeAvailabilityCtx([copy(1, 1_000_000), copy(2, 3_000_000)])
  const results = await createCatalog(ctx).search()
  assert.equal(results.length, 1, 'one film, listed once')
  assert.deepEqual(
    [results[0].cachedBytes, results[0].copyBytes],
    [3_000_000, 1_000_000],
    'the listed copy and the copy it failed over from'
  )
})

test('catalog availability: an owned copy cut short of the file is not local', async () => {
  const id = 'imdb:tt0068646'
  const { ctx } = makeAvailabilityCtx([
    {
      id,
      owned: true,
      cached: 0,
      open: false,
      wholePeers: 0,
      entry: {
        type: 'announce',
        id,
        title: 'Cut short',
        size: SIZE,
        sha256: hexFor(0x300001),
        blobs: hexFor(0x300002),
        blob: { blockOffset: 0, blockLength: 55, byteOffset: 0, byteLength: SIZE }
      }
    }
  ])
  ctx.blobs.ownedBlobs.set(hexFor(0x300002), { length: 54, byteLength: SIZE - 1 })
  const [cut] = await createCatalog(ctx).search()
  assert.equal(cut.local, false)
  assert.ok(cut.cachedBytes < SIZE)
})
