// Storage has three tiers: what the user saved (owned, kept, pinned) stays until the user removes it, the
// volunteer cache is bounded and evicted, and channel/system data is never touched. These pin the edges a user
// would feel: a download surviving eviction and Clear cache, cache bytes no ledger named still counting toward the
// budget, and old store folders deleted only once nothing in them would be lost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import hypercoreCrypto from 'hypercore-crypto'
import { createNode } from '../src/index.js'
import { normalizeAppSettings } from '../src/app-settings.js'

const KiB = 1024
const MiB = 1024 * KiB
// Three whole 512 KiB pieces: byte estimates have no tail-block ambiguity.
const VIDEO_BYTES = 1536 * KiB
const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-tiers-${label}-`))

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const blocksOf = async (node, hex) => {
  const core = await node.blobCore(hex)
  await core.ready()
  return core.count(0, core.length)
}

test(
  'a pinned download is fetched whole, survives the ceiling and Clear cache, and returns to the cache when removed',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const pub = await createNode({ storage: tmp('pub'), bootstrap: testnet.bootstrap })
    const viewer = await createNode({ storage: tmp('viewer'), bootstrap: testnet.bootstrap })
    t.after(async () => {
      await viewer.close().catch(() => {})
      await pub.close().catch(() => {})
      await testnet.destroy()
    })
    assert.equal(typeof viewer.pin, 'function', 'the viewer supports saved downloads')
    const saved = await pub.publish(
      { id: 'imdb:tt9200001', title: 'Saved Film' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )
    const streamed = await pub.publish(
      { id: 'imdb:tt9200002', title: 'Streamed Film' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )

    await viewer.addSource(pub.status().channel)
    const entry = await until(
      async () => (await viewer.search('imdb:tt9200001'))[0],
      30_000,
      'viewer syncs the channel'
    )
    await until(
      async () => (await viewer.search('imdb:tt9200002')).length === 1,
      30_000,
      'viewer sees both films'
    )

    assert.deepEqual(await viewer.pin(entry.key, true), { pinned: true })
    await until(
      async () => (await blocksOf(viewer, saved.blobs)) === 3,
      60_000,
      'pin downloads every block'
    )
    const listed = await until(
      async () => {
        const [e] = await viewer.search('imdb:tt9200001')
        return e?.local ? e : null
      },
      10_000,
      'pinned entry reads as on device'
    )
    assert.equal(listed.pinned, true, 'entry carries the pin')
    const [pinRow] = await viewer.pins()
    assert.equal(pinRow.key, entry.key)
    assert.equal(pinRow.localBytes, VIDEO_BYTES, 'pins() reports the whole file held')

    // Stream the other film whole: it is volunteer cache, not a download. A direct store pipe stands in for the
    // content lookup a player would run.
    const upstream = pub.store.replicate(true, { keepAlive: false })
    const downstream = viewer.store.replicate(false, { keepAlive: false })
    upstream.pipe(downstream).pipe(upstream)
    t.after(() => upstream.destroy())
    const core = await viewer.blobCore(streamed.blobs)
    await core.update({ wait: true })
    await core.download({ start: 0, end: core.length }).done()
    const [streamedEntry] = await viewer.search('imdb:tt9200002')
    assert.equal(streamedEntry.local, false, 'a whole cached stream is not on device')
    assert.equal(viewer.status().pinnedBytes, VIDEO_BYTES, 'status counts the download as saved')
    // The block counter seeds asynchronously from storage, so wait for the ledger to settle.
    await until(
      () => viewer.status().cachedBytes === VIDEO_BYTES,
      10_000,
      'the download is outside the cache budget'
    )

    viewer.setCacheMaxBytes(512 * KiB)
    // Without a named film the ceiling spares the freshest stream as "playing"; name the download instead.
    await viewer.enforceCacheCeiling({ keepHex: saved.blobs })
    assert.equal(await blocksOf(viewer, streamed.blobs), 0, 'the ceiling evicts the streamed film')
    assert.equal(await blocksOf(viewer, saved.blobs), 3, 'the ceiling never trims a download')
    await viewer.clearCache()
    assert.equal(await blocksOf(viewer, saved.blobs), 3, 'Clear cache never removes a download')

    assert.deepEqual(await viewer.pin(entry.key, false), { pinned: false })
    const [unpinned] = await viewer.search('imdb:tt9200001')
    assert.equal(unpinned.pinned, false)
    assert.equal(unpinned.local, false, 'a removed download is cache again')
    assert.deepEqual(await viewer.pins(), [])
    await viewer.clearCache()
    assert.equal(await blocksOf(viewer, saved.blobs), 0, 'once removed, Clear cache clears it')
  }
)

test(
  'media cores no ledger names count toward the cache and are evicted; small-block data is not',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const pub = await createNode({ storage: tmp('pub'), bootstrap: testnet.bootstrap })
    const viewerDir = tmp('viewer')
    let viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    t.after(async () => {
      await viewer?.close().catch(() => {})
      await pub.close().catch(() => {})
      await testnet.destroy()
    })
    const film = await pub.put(
      { id: 'imdb:tt9200003', title: 'Forgotten Film' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )
    // A tiny file: one small block, the shape of index/log data, never adopted as media.
    const tiny = await pub.put(
      { id: 'imdb:tt9200004', title: 'Tiny' },
      Readable.from([randomBytes(4 * KiB)])
    )
    const upstream = pub.store.replicate(true, { keepAlive: false })
    const downstream = viewer.store.replicate(false, { keepAlive: false })
    upstream.pipe(downstream).pipe(upstream)
    for (const hex of [film.blobs, tiny.blobs]) {
      const core = await viewer.blobCore(hex)
      await core.update({ wait: true })
      await core.download({ start: 0, end: core.length }).done()
    }
    upstream.destroy()
    await viewer.close()
    // A fresh ledger: nothing on this node names either core any more.
    rmSync(join(viewerDir, 'cache-lru.json'), { force: true })
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    assert.equal(viewer.status().cachedBytes, 0, 'the ledger starts empty')

    viewer.setCacheMaxBytes(100 * MiB)
    await viewer.enforceCacheCeiling()
    assert.equal(
      viewer.status().cachedBytes,
      VIDEO_BYTES,
      'the orphaned film is adopted; the tiny core is not'
    )
    await viewer.clearCache()
    assert.equal(viewer.status().cachedBytes, 0)
    assert.equal(await blocksOf(viewer, film.blobs), 0, 'Clear cache reaches the orphaned film')
    assert.equal(await blocksOf(viewer, tiny.blobs), 1, 'small-block data is left alone')
  }
)

test(
  'Clear Cache preserves writable cores even when the catalog does not list them',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const node = await createNode({ storage: tmp('authored'), bootstrap: testnet.bootstrap })
    t.after(async () => {
      await node.close().catch(() => {})
      await testnet.destroy()
    })
    const writeCore = async (opts) => {
      const core = node.store.get(opts)
      await core.ready()
      for (let i = 0; i < VIDEO_BYTES / (512 * KiB); i++) await core.append(randomBytes(512 * KiB))
      const hex = core.key.toString('hex')
      await core.close()
      return hex
    }
    // The channel may still reference this core even if its announce is not visible locally.
    const leftover = await writeCore({ keyPair: hypercoreCrypto.keyPair() })
    // Today's uploads are named `video:…` and stay writable until the announce lands.
    const upload = await writeCore({ name: 'video:in-progress' })

    node.setCacheMaxBytes(100 * MiB)
    await node.enforceCacheCeiling()
    assert.equal(node.status().cachedBytes, 0, 'neither writable core counts as cache')
    await node.clearCache()
    assert.equal(node.status().cachedBytes, 0)
    assert.equal(await blocksOf(node, leftover), 3, 'Clear Cache preserves the nameless core')
    assert.equal(await blocksOf(node, upload), 3, 'the named upload is untouched')
  }
)

test(
  'reclaimLegacyStorage deletes an old store only after its media moved, never one holding the active store',
  { timeout: 180_000 },
  async (t) => {
    const legacyDir = tmp('legacy')
    const nestingDir = tmp('nesting')
    const activeDir = join(nestingDir, 'node')
    mkdirSync(activeDir)
    // Synthetic account seed. Reclaim deletes only folders of the active account, so the old install linked
    // this account before the upgrade.
    const account = '33'.repeat(32)
    const seed = async (dir, id) => {
      const old = await createNode({ storage: dir, bootstrap: [] })
      const op = await old.put(
        { id, title: `Legacy ${id}` },
        Readable.from([randomBytes(600 * KiB + 7)])
      )
      await old.append(op)
      await old.claimWithSeed(account)
      await old.close()
    }
    await seed(legacyDir, 'imdb:tt9200005')
    await seed(nestingDir, 'imdb:tt9200006')
    const node = await createNode({
      storage: activeDir,
      bootstrap: [],
      masterSeed: account,
      found: true
    })
    t.after(async () => {
      await node.close().catch(() => {})
      rmSync(legacyDir, { recursive: true, force: true })
      rmSync(nestingDir, { recursive: true, force: true })
    })
    assert.equal(typeof node.reclaimLegacyStorage, 'function', 'the node supports legacy reclaim')

    const res = await node.reclaimLegacyStorage({ legacyDirs: [legacyDir, nestingDir, activeDir] })
    assert.equal(res.migrated, 2, `both owned films copied (${JSON.stringify(res)})`)
    assert.equal(res.removed, 1, 'only the standalone legacy folder is removed')
    assert.ok(res.freedBytes > 600 * KiB, 'freed bytes reported')
    assert.equal(existsSync(legacyDir), false, 'legacy folder deleted')
    assert.equal(existsSync(join(activeDir, 'corestore')), true, 'the active store is untouched')
    assert.equal(
      existsSync(join(nestingDir, 'corestore')),
      true,
      'a folder holding the active store is never deleted'
    )
    assert.equal(
      (await node.search('imdb:tt9200005')).length,
      1,
      'the moved film is in the library'
    )
  }
)

test('normalizeAppSettings enforces a 5 GB floor on non-zero volunteer cache caps', () => {
  assert.equal(normalizeAppSettings({ cacheMaxGb: 3 }).cacheMaxGb, 5)
  assert.equal(normalizeAppSettings({ cacheMaxGb: 6 }).cacheMaxGb, 6)
  assert.equal(normalizeAppSettings({ cacheMaxGb: 0 }).cacheMaxGb, 0)
})
