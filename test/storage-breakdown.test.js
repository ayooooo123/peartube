import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import Hyperswarm from 'hyperswarm'
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import { createRequire } from 'node:module'
import { createNode } from '../src/index.js'

const MiB = 1024 * 1024
const VIDEO_BYTES = 1536 * 1024

async function loadSafeDirScan() {
  try {
    return await import('../src/node/safe-dir-scan.js')
  } catch (err) {
    assert.fail(`safe-dir-scan module missing: ${err?.message || err}`)
  }
}
test(
  'hydrateCachedLru accounts non-catalog LRU cores on boot and storageBreakdown inspects read-only',
  { timeout: 90_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-storage-breakdown-'))
    const pubDir = join(temp, 'publisher')
    const trackersDir = join(temp, 'trackers')
    const viewerDir = join(temp, 'node')
    const staleDir = join(trackersDir, 'legacy-stale')
    const hexTrackerKey = 'a'.repeat(64)
    const hexTrackerDir = join(trackersDir, hexTrackerKey)
    const castDir = join(temp, 'cast')
    mkdirSync(staleDir, { recursive: true })
    mkdirSync(hexTrackerDir, { recursive: true })
    mkdirSync(castDir, { recursive: true })
    writeFileSync(join(staleDir, 'orphan.blob'), randomBytes(128 * 1024))
    writeFileSync(join(hexTrackerDir, 'tracker.bin'), randomBytes(64 * 1024))
    writeFileSync(join(castDir, 'pairings.json'), '{}')
    const testnet = await createTestnet(3)
    let pub = null
    let viewer = null
    t.after(async () => {
      await viewer?.close().catch(() => {})
      await pub?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    pub = await createNode({ storage: pubDir, bootstrap: testnet.bootstrap })
    const ownedAnnounced = await pub.put(
      { id: 'imdb:tt9900001', title: 'Owned One' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )
    const lruAnnounced = await pub.put(
      { id: 'imdb:tt9900002', title: 'LRU Unindexed' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )

    assert.equal(typeof pub.storageBreakdown, 'function', 'node exposes storageBreakdown()')
    const pubReport = await pub.storageBreakdown()
    assert.equal(pubReport.cores.owned.nonEmptyCount, 2, 'publisher counts both owned video cores')
    assert.ok(
      pubReport.cores.owned.localBytes >= 2 * VIDEO_BYTES - MiB,
      `owned bytes accounted (${pubReport.cores.owned.localBytes})`
    )
    assert.ok(
      pubReport.summary.corestoreDiskBytes > 0 ||
        (pubReport.rocksdb && pubReport.rocksdb.memtableMemoryBytes > 0),
      'summary reports RocksDB disk or memtable bytes'
    )
    if (pubReport.db.available) {
      assert.ok(
        pubReport.db.totalBytes > 0 &&
          (pubReport.db.blobFileBytes > 0 || pubReport.db.walBytes > 0),
        'db file scan reports RocksDB bytes when kernel-fd scan is available'
      )
    }
    assert.ok(
      pubReport.rocksdb &&
        (pubReport.rocksdb.liveDataBytes > 0 || pubReport.rocksdb.memtableMemoryBytes > 0),
      'rocksdb usage summary populated'
    )

    // Seed viewer with a cached core from pub via direct store replication,
    // record it in cache-lru.json, then restart viewer WITHOUT following pub.
    viewer = await createNode({
      storage: viewerDir,
      bootstrap: testnet.bootstrap,
      sources: [{ key: pub.status().channel, kind: 'channel' }]
    })
    const pubStore = pub.openStoreSession()
    const viewerStore = viewer.openStoreSession()
    const s1 = pubStore.replicate(true)
    const s2 = viewerStore.replicate(false)
    s1.pipe(s2).pipe(s1)
    const core = viewerStore.get({ key: Buffer.from(lruAnnounced.blobs, 'hex') })
    await core.ready()
    await core.update({ wait: true })
    await core.download({ start: 0, end: core.length }).done()
    await core.close()
    s1.destroy()
    s2.destroy()
    await pubStore.close()
    await viewerStore.close()
    await viewer.close()
    viewer = null

    const missingStaleHex = 'f'.repeat(64)
    writeFileSync(
      join(viewerDir, 'cache-lru.json'),
      JSON.stringify({
        [lruAnnounced.blobs]: Date.now() - 60_000,
        [missingStaleHex]: Date.now() - 120_000
      })
    )

    // Reopen viewer without following publisher: lruAnnounced is in cache-lru.json and Corestore, NOT in catalog.
    // Boot hydration must pick it up into cachedBytes, expose it in storageBreakdown, and let clearCache() reclaim it.
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const beforeCached = viewer.status().cachedBytes
    assert.ok(
      beforeCached >= VIDEO_BYTES,
      `LRU core hydrated into status().cachedBytes (${beforeCached})`
    )
    writeFileSync(join(viewerDir, 'my-personal-note.txt'), 'private')
    const report = await viewer.storageBreakdown({ trackersDir, castDir })

    assert.equal(report.activeStorageFolder, 'custom', 'non-allowlisted folder redacted to custom')
    const serialized = JSON.stringify(report)
    assert.equal(
      /[0-9a-f]{32,}/i.test(serialized),
      false,
      'storageBreakdown redacts all 32+ hex keys from copied diagnostics'
    )
    assert.equal(
      serialized.includes('legacy-stale'),
      false,
      'arbitrary tracker directory name never leaks into report'
    )
    assert.equal(
      serialized.includes('my-personal-note'),
      false,
      'arbitrary storage file name never leaks into report'
    )
    const coresBeforeClear = report.cores.total
    assert.ok(
      report.summary.blobFileBytes > 0,
      'flushed viewer reports .blob file bytes via db scan or rocksdb summary'
    )
    if (report.db.available) {
      assert.ok(report.db.blobFileBytes > 0, 'flushed viewer db scan reports .blob file bytes')
    }
    assert.ok(
      report.rocksdb && report.rocksdb.liveDataBytes > 0,
      'reopened viewer reports RocksDB liveDataBytes'
    )
    assert.equal(
      report.cores.cachedCatalog.localBytes,
      0,
      'non-catalog LRU core is not misclassified as cachedCatalog'
    )
    assert.ok(
      report.cores.cachedLruUnindexed.localBytes >= VIDEO_BYTES,
      `non-catalog LRU core stays classified as cachedLruUnindexed (${report.cores.cachedLruUnindexed.localBytes})`
    )
    assert.ok(
      report.summary.accountedLogicalBytes >= VIDEO_BYTES,
      `hydrated LRU core is included in accountedLogicalBytes (${report.summary.accountedLogicalBytes})`
    )
    assert.ok(report.cores.channelOrSystem.count >= 1, 'viewer system/channel cores classified')

    if (report.trackersDirsAvailable) {
      assert.ok(
        report.trackersDirs.some((d) => d.name === hexTrackerKey.slice(0, 12)),
        '64-hex tracker folder name redacted to 12-char prefix'
      )
      const staleEntry = report.trackersDirs.find((d) => d.name === 'tracker#1')
      assert.ok(
        staleEntry && staleEntry.bytes === 128 * 1024 && staleEntry.active === false,
        'non-allowlisted tracker folder reported under opaque label tracker#1'
      )
    }
    if (report.storageSubdirsAvailable) {
      assert.ok(
        report.storageSubdirs.some((d) => d.name === 'corestore'),
        'allowlisted corestore folder stays verbatim'
      )
      assert.ok(
        report.storageSubdirs.some((d) => d.name === 'entry#1'),
        'non-allowlisted storage file reported under opaque label entry#1'
      )
    }
    if (report.castDir?.available) {
      assert.ok(report.castDir.bytes >= 2, 'castDir measured')
    }
    // Read-only invariant: calling storageBreakdown does not mutate cachedBytes or delete the core.
    assert.equal(viewer.status().cachedBytes, beforeCached)
    const report2 = await viewer.storageBreakdown({ trackersDir, castDir })
    assert.equal(
      report2.cores.cachedLruUnindexed.localBytes,
      report.cores.cachedLruUnindexed.localBytes
    )
    // Explicit clearCache() clears the hydrated non-catalog LRU core and compacts RocksDB.
    const cleared = await viewer.clearCache()
    assert.ok(
      cleared.clearedBytes >= VIDEO_BYTES,
      `clearCache() cleared hydrated LRU core (${cleared.clearedBytes})`
    )
    assert.equal(viewer.status().cachedBytes, 0)
    const afterClearReport = await viewer.storageBreakdown({ trackersDir, castDir })
    assert.ok(
      afterClearReport.cores.total <= coresBeforeClear,
      `stale LRU key did not create ghost core (${afterClearReport.cores.total} <= ${coresBeforeClear})`
    )

    // Zero-cache clearCache() still runs cleanly when cachedBytes is already 0.
    const zeroCleared = await viewer.clearCache()
    assert.equal(zeroCleared.clearedBytes, 0, 'zero-cache clearCache reports 0 clearedBytes')
    assert.ok(
      zeroCleared.reclaimedBytes >= 0,
      'zero-cache clearCache reports non-negative reclaimedBytes'
    )
    await viewer.close()
    viewer = null
    const persistedLru = JSON.parse(readFileSync(join(viewerDir, 'cache-lru.json'), 'utf8'))
    assert.equal(
      Object.hasOwn(persistedLru, missingStaleHex),
      false,
      'missing stale LRU key pruned from cache-lru.json'
    )
    assert.equal(ownedAnnounced.blobs.length, 64)
  }
)

test(
  'cold-boot cache ceiling evicts recent idle LRU cores, kept copies survive empty clearCache, and storageBreakdown never replicates unclassified cores',
  { timeout: 90_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-storage-guards-'))
    const pubDir = join(temp, 'publisher')
    const viewerDir = join(temp, 'viewer')
    const testnet = await createTestnet(3)
    let pub = null
    let viewer = null
    let observer = null
    t.after(async () => {
      await observer?.destroy().catch(() => {})
      await viewer?.close().catch(() => {})
      await pub?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    pub = await createNode({ storage: pubDir, bootstrap: testnet.bootstrap })
    const idleAnnounced = await pub.put(
      { id: 'imdb:tt9900010', title: 'Recent Idle LRU' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )
    const keptAnnounced = await pub.put(
      { id: 'imdb:tt9900011', title: 'Kept Copy' },
      Readable.from([randomBytes(VIDEO_BYTES)])
    )

    // Seed viewer with both cores + an unclassified local core, then close viewer.
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const pubStore = pub.openStoreSession()
    const viewerStore = viewer.openStoreSession()
    const s1 = pubStore.replicate(true)
    const s2 = viewerStore.replicate(false)
    s1.pipe(s2).pipe(s1)
    for (const hex of [idleAnnounced.blobs, keptAnnounced.blobs]) {
      const c = viewerStore.get({ key: Buffer.from(hex, 'hex') })
      await c.ready()
      await c.update({ wait: true })
      await c.download({ start: 0, end: c.length }).done()
      await c.close()
    }
    s1.destroy()
    s2.destroy()
    await pubStore.close()

    const secretCore = viewerStore.get({ name: 'video:unclassified-secret' })
    await secretCore.ready()
    await secretCore.append(Buffer.from('do-not-leak-during-inspection'))
    const secretKey = secretCore.key
    const secretDiscHex = secretCore.discoveryKey.toString('hex')
    await secretCore.close()
    await viewerStore.close()
    await viewer.close()
    viewer = null

    // Mark idleAnnounced as touched 30 s ago (within 10 min) and keptAnnounced as kept.
    writeFileSync(
      join(viewerDir, 'cache-lru.json'),
      JSON.stringify({ [idleAnnounced.blobs]: Date.now() - 30_000 })
    )
    writeFileSync(join(viewerDir, 'kept-copies.json'), JSON.stringify([keptAnnounced.blobs]))

    // Reopen viewer with a tight cache ceiling: idleAnnounced is recent but NOT open, so ceiling must evict it.
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    assert.ok(viewer.status().cachedBytes >= VIDEO_BYTES, 'recent idle LRU core hydrated on boot')
    viewer.setCacheMaxBytes(512 * 1024)
    const ceiling = await viewer.enforceCacheCeiling()
    assert.ok(
      ceiling.evicted >= VIDEO_BYTES,
      `cold-boot ceiling evicted recent idle core (${ceiling.evicted})`
    )
    assert.equal(viewer.status().cachedBytes, 0, 'idle core evicted down to 0')

    // Empty-cache clearCache() must preserve the kept copy and avoid exclusive ageCutoff=1.0 blob rewrite.
    const spySession = viewer.openStoreSession()
    const compactCalls = []
    const origCompact = spySession.storage.compact.bind(spySession.storage)
    spySession.storage.compact = (opts) => {
      compactCalls.push(opts)
      return origCompact(opts)
    }
    try {
      const emptyClear = await viewer.clearCache()
      assert.equal(emptyClear.clearedBytes, 0)
      assert.equal(compactCalls.length, 1, 'empty-cache clearCache runs compaction once')
      assert.equal(
        compactCalls[0]?.blobGarbageCollectionPolicy,
        2,
        'gcStorage keeps active blob relocation disabled (policy=2)'
      )
      assert.equal(
        compactCalls[0]?.bottommostLevelCompaction,
        2,
        'full clear forces bottommost compaction to unlink dead .blob files'
      )
      assert.equal(compactCalls[0]?.exclusive, false)
      const keptCore = await viewer.blobCore(keptAnnounced.blobs)
      await keptCore.ready()
      assert.equal(
        await keptCore.count(0, keptCore.length),
        keptCore.length,
        'kept copy blocks remain intact after zero-cache clearCache()'
      )
      assert.ok(keptCore.length > 0)

      // Race guard: if keepCopy(hex, true) runs while clearCache()/clearBlobHex() is mid-eviction,
      // eviction must abort before clearing blocks so the newly kept copy stays intact.
      viewer.keepCopy(keptAnnounced.blobs, false)
      const origKeptClose = keptCore.close.bind(keptCore)
      let rekeptDuringEviction = false
      keptCore.close = async (...args) => {
        if (!rekeptDuringEviction) {
          rekeptDuringEviction = true
          viewer.keepCopy(keptAnnounced.blobs, true)
        }
        return origKeptClose(...args)
      }
      await viewer.clearCache()
      assert.equal(rekeptDuringEviction, true, 'mid-eviction keepCopy hook executed')
      const survivedCore = await viewer.blobCore(keptAnnounced.blobs)
      await survivedCore.ready()
      assert.equal(
        await survivedCore.count(0, survivedCore.length),
        survivedCore.length,
        'newly kept copy survived concurrent clearCache() eviction'
      )

      // Pending-clear race guard: while core.clear() is in-flight, keepCopy(hex, true) must NOT
      // claim isKept() early, and both keepCopy() and blobCore() must wait for core.clear().
      viewer.keepCopy(keptAnnounced.blobs, false)
      const origProtoClear = Hypercore.prototype.clear
      let releaseClear = null
      let clearEntered = null
      const clearInFlight = new Promise((resolve) => {
        clearEntered = resolve
      })
      Hypercore.prototype.clear = function guardedClear(...args) {
        if (!releaseClear && this.key?.toString('hex') === keptAnnounced.blobs) {
          clearEntered()
          return new Promise((resolve, reject) => {
            releaseClear = () => origProtoClear.apply(this, args).then(resolve, reject)
          })
        }
        return origProtoClear.apply(this, args)
      }
      let keepResolved = false
      let blobResolved = false
      let clearP = null
      let keepP = null
      let blobP = null
      try {
        clearP = viewer.clearCache()
        await clearInFlight
        keepP = viewer.keepCopy(keptAnnounced.blobs, true).then(() => {
          keepResolved = true
        })
        blobP = viewer.blobCore(keptAnnounced.blobs).then((core) => {
          blobResolved = true
          return core
        })
        await new Promise((r) => setTimeout(r, 50))
        assert.equal(
          JSON.parse(readFileSync(join(viewerDir, 'kept-copies.json'), 'utf8')).includes(
            keptAnnounced.blobs
          ),
          false,
          'kept-copies.json stays false while core.clear() is actively clearing blocks'
        )
        assert.equal(keepResolved, false, 'keepCopy(hex, true) waits for active core.clear()')
        assert.equal(blobResolved, false, 'blobCore(hex) waits for active core.clear()')
        releaseClear()
        releaseClear = null
        await Promise.all([clearP, keepP, blobP])
        assert.equal(keepResolved, true, 'keepCopy(hex, true) resolved after clear completed')
        assert.equal(
          JSON.parse(readFileSync(join(viewerDir, 'kept-copies.json'), 'utf8')).includes(
            keptAnnounced.blobs
          ),
          true,
          'kept-copies.json flips true only after clear completes'
        )
        assert.equal(blobResolved, true, 'blobCore(hex) resolved after clear completed')
      } finally {
        releaseClear?.()
        Hypercore.prototype.clear = origProtoClear
        await Promise.allSettled([clearP, keepP, blobP].filter(Boolean))
      }

      // Rejected core.clear() guard: a failed eviction must NEVER emit an unhandledRejection
      // and must cleanly unblock subsequent blobCore(hex) calls.
      viewer.keepCopy(keptAnnounced.blobs, false)
      const refillCore = await viewer.blobCore(keptAnnounced.blobs)
      const pubRefill = pub.openStoreSession()
      const vwRefill = viewer.openStoreSession()
      const rs1 = pubRefill.replicate(true)
      const rs2 = vwRefill.replicate(false)
      rs1.pipe(rs2).pipe(rs1)
      await refillCore.download({ start: 0, end: refillCore.length }).done()
      rs1.destroy()
      rs2.destroy()
      await pubRefill.close()
      await vwRefill.close()

      const unhandled = []
      const onUnhandled = (err) => unhandled.push(err)
      process.on('unhandledRejection', onUnhandled)
      let injectedFail = false
      Hypercore.prototype.clear = function failingClear(...args) {
        if (!injectedFail && this.key?.toString('hex') === keptAnnounced.blobs) {
          injectedFail = true
          return Promise.reject(new Error('injected-clear-failure'))
        }
        return origProtoClear.apply(this, args)
      }
      try {
        await viewer.clearCache()
        assert.equal(injectedFail, true, 'injected clear failure ran')
        const reopened = await viewer.blobCore(keptAnnounced.blobs)
        assert.ok(reopened.opened, 'blobCore succeeded cleanly after rejected clear')
        await new Promise((r) => setTimeout(r, 30))
        assert.equal(unhandled.length, 0, 'rejected clear emitted zero unhandled rejections')
      } finally {
        Hypercore.prototype.clear = origProtoClear
        process.off('unhandledRejection', onUnhandled)
      }

      // Cache-ceiling vs concurrent warm() guard: warming victim 2 while ceiling is evicting
      // victim 1 must serialize per-hex and spare victim 2 when ceiling reaches it.
      const v1Announced = await pub.put(
        { id: 'imdb:tt9900012', title: 'Ceiling Victim 1' },
        Readable.from([randomBytes(VIDEO_BYTES)])
      )
      const v2Announced = await pub.put(
        { id: 'imdb:tt9900013', title: 'Ceiling Victim 2 Warmed' },
        Readable.from([randomBytes(VIDEO_BYTES)])
      )
      const pStore2 = pub.openStoreSession()
      const vStore2 = viewer.openStoreSession()
      const cs1 = pStore2.replicate(true)
      const cs2 = vStore2.replicate(false)
      cs1.pipe(cs2).pipe(cs1)
      for (const hex of [v1Announced.blobs, v2Announced.blobs]) {
        const c = await viewer.blobCore(hex)
        await c.update({ wait: true })
        await c.download({ start: 0, end: c.length }).done()
      }
      cs1.destroy()
      cs2.destroy()
      await pStore2.close()
      await vStore2.close()
      // Close open handles on v1/v2 so neither is treated as the recent open playing core.
      const v1Handle = viewer.blobCore(v1Announced.blobs)
      const v2Handle = viewer.blobCore(v2Announced.blobs)
      const [c1, c2] = await Promise.all([v1Handle, v2Handle])
      const v2BlocksBefore = await c2.count(0, c2.length)
      assert.ok(v2BlocksBefore > 0)
      // Keep a tiny unrelated playing core so v1 & v2 are both ceiling victims.
      const keepPlaying = keptAnnounced.blobs
      let releaseV1Clear = null
      let v1Entered = null
      const v1ClearEntered = new Promise((resolve) => {
        v1Entered = resolve
      })
      Hypercore.prototype.clear = function pauseV1Clear(...args) {
        if (!releaseV1Clear && this.key?.toString('hex') === v1Announced.blobs) {
          v1Entered()
          return new Promise((resolve, reject) => {
            releaseV1Clear = () => origProtoClear.apply(this, args).then(resolve, reject)
          })
        }
        return origProtoClear.apply(this, args)
      }
      let ceilP = null
      try {
        viewer.setCacheMaxBytes(512 * 1024)
        ceilP = viewer.enforceCacheCeiling({ keepHex: keepPlaying })
        await v1ClearEntered
        // While ceiling is mid-eviction of v1, start warming v2 (with partial block range so warmRanges stays active).
        const v2Entry = {
          blobs: v2Announced.blobs,
          blob: { blockOffset: 0, blockLength: c2.length + 4, byteLength: VIDEO_BYTES }
        }
        // Clear one tail block so wholeHere(c2) is false and warm() registers active warmRanges.
        await origProtoClear.call(c2, c2.length - 1, c2.length)
        await viewer.warm(v2Entry)
        releaseV1Clear()
        releaseV1Clear = null
        await ceilP
        const v1After = await (await viewer.blobCore(v1Announced.blobs)).count(0, c1.length)
        assert.equal(v1After, 0, 'victim 1 was evicted by ceiling')
        const v2After = await (await viewer.blobCore(v2Announced.blobs)).count(0, c2.length)
        assert.equal(
          v2After,
          v2BlocksBefore - 1,
          'victim 2 was spared by ceiling because warm() activated it before its turn'
        )
      } finally {
        releaseV1Clear?.()
        Hypercore.prototype.clear = origProtoClear
        await ceilP?.catch(() => {})
        viewer.setCacheMaxBytes(0)
      }

      // Full clear always keeps policy=2 + bottommostLevelCompaction=2 so live cores are never rewritten.
      await viewer.clearCache()
      assert.equal(compactCalls.at(-1)?.blobGarbageCollectionPolicy, 2)
      assert.equal(compactCalls.at(-1)?.bottommostLevelCompaction, 2)
      assert.equal(compactCalls.at(-1)?.exclusive, false)
      // Connect a passive unscoped direct peer + watch Corestore wakes deterministically:
      // storageBreakdown() must NOT trigger store.watch or replicate secretCore.
      observer = new Hyperswarm({ bootstrap: testnet.bootstrap })
      const announcedDiscs = new Set()
      let resolveControl = null
      const observerConnected = new Promise((resolve) => {
        observer.on('connection', (conn) => {
          Hypercore.createProtocolStream(conn, {
            ondiscoverykey: (dk) => {
              const hex = dk.toString('hex')
              announcedDiscs.add(hex)
              if (hex === secretDiscHex) resolveControl?.()
            }
          })
          resolve()
        })
      })
      const viewerAccepted = new Promise((resolve) => {
        const onConn = (conn) => {
          if (conn.remotePublicKey && conn.remotePublicKey.equals(observer.keyPair.publicKey)) {
            viewer.swarm.off('connection', onConn)
            resolve()
          }
        }
        viewer.swarm.on('connection', onConn)
      })
      observer.joinPeer(viewer.swarm.keyPair.publicKey)
      await Promise.all([observerConnected, viewerAccepted])

      let watchEvents = 0
      const onWatch = (core) => {
        if (core?.discoveryKey?.toString('hex') === secretDiscHex) watchEvents++
      }
      spySession.watch(onWatch)
      try {
        const breakdown = await viewer.storageBreakdown()
        assert.ok(
          breakdown.cores.unclassified.nonEmptyCount >= 1,
          'storageBreakdown counted the unclassified core locally'
        )
        assert.equal(watchEvents, 0, 'storageBreakdown triggered zero Corestore wakes')
        assert.equal(
          announcedDiscs.has(secretDiscHex),
          false,
          'storageBreakdown did not announce or replicate unclassified core to unscoped peer'
        )

        // Positive control: opening the unclassified core directly on viewer triggers store.watch AND replicates.
        const controlOpened = new Promise((resolve, reject) => {
          if (announcedDiscs.has(secretDiscHex)) return resolve()
          const timer = setTimeout(
            () => reject(new Error('positive control did not replicate')),
            5000
          )
          resolveControl = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        const directCore = spySession.get({ key: secretKey, active: false })
        await directCore.ready()
        await controlOpened
        assert.ok(watchEvents >= 1, 'positive control fired Corestore watch')

        // Even after purging the unclassified core, full clear keeps policy=2 + bottommost=2
        // (never active blob relocation policy=1) AND reclaims dead .blob files on disk while
        // preserving live > 4 KiB metadata/blob data untouched.
        await directCore.purge()
        const metaCore = spySession.get({ name: 'meta:live-16k-snapshot' })
        await metaCore.ready()
        const livePayload = randomBytes(16 * 1024)
        await metaCore.append(livePayload)
        await metaCore.close()

        await viewer.clearCache()
        assert.equal(compactCalls.at(-1)?.exclusive, false)
        assert.equal(compactCalls.at(-1)?.blobGarbageCollectionPolicy, 2)
        assert.equal(compactCalls.at(-1)?.bottommostLevelCompaction, 2)

        const verifyMeta = spySession.get({ name: 'meta:live-16k-snapshot' })
        await verifyMeta.ready()
        assert.deepEqual(
          await verifyMeta.get(0),
          livePayload,
          'live > 4 KiB core data stayed completely intact after full bottommost compaction'
        )
        await verifyMeta.close()

        // Close draining guard: node.close() waits for active per-hex clear gates and queued
        // blobCore() calls reject cleanly once closing begins.
        const closeViewer = await createNode({
          storage: join(temp, 'close-during-evict-viewer'),
          bootstrap: testnet.bootstrap
        })
        const pCloseStore = pub.openStoreSession()
        const vCloseStore = closeViewer.openStoreSession()
        const ps1 = pCloseStore.replicate(true)
        const ps2 = vCloseStore.replicate(false)
        ps1.pipe(ps2).pipe(ps1)
        const cvCore = await closeViewer.blobCore(idleAnnounced.blobs)
        await cvCore.update({ wait: true })
        await cvCore.download({ start: 0, end: cvCore.length }).done()
        ps1.destroy()
        ps2.destroy()
        await pCloseStore.close()
        await vCloseStore.close()

        let releaseCloseClear = null
        let closeClearEntered = null
        const closeClearStarted = new Promise((resolve) => {
          closeClearEntered = resolve
        })
        Hypercore.prototype.clear = function pauseCloseClear(...args) {
          if (!releaseCloseClear && this.key?.toString('hex') === idleAnnounced.blobs) {
            closeClearEntered()
            return new Promise((resolve, reject) => {
              releaseCloseClear = () => origProtoClear.apply(this, args).then(resolve, reject)
            })
          }
          return origProtoClear.apply(this, args)
        }
        let clearDuringCloseP = null
        let queuedOpenP = null
        let closeP = null
        let closeResolved = false
        try {
          clearDuringCloseP = closeViewer.clearCache()
          await closeClearStarted
          queuedOpenP = closeViewer.blobCore(idleAnnounced.blobs).then(
            () => ({ ok: true }),
            (err) => ({ ok: false, message: err?.message || String(err) })
          )
          closeP = closeViewer.close().then(() => {
            closeResolved = true
          })
          await new Promise((r) => setTimeout(r, 50))
          assert.equal(closeResolved, false, 'node.close() waits for active per-hex eviction gate')
          releaseCloseClear()
          releaseCloseClear = null
          const openOutcome = await queuedOpenP
          await Promise.all([clearDuringCloseP, closeP])
          assert.equal(closeResolved, true, 'node.close() completed after active gate finished')
          assert.equal(openOutcome.ok, false, 'queued blobCore rejected cleanly while node closing')
        } finally {
          releaseCloseClear?.()
          Hypercore.prototype.clear = origProtoClear
          await Promise.allSettled([clearDuringCloseP, queuedOpenP, closeP].filter(Boolean))
        }
      } finally {
        spySession.unwatch(onWatch)
      }
    } finally {
      spySession.storage.compact = origCompact
      await spySession.close()
    }
  }
)

test(
  'storageBreakdown counts sparse multi-page bitfields accurately, classifies followed sources, and skips symlinked scan roots',
  { timeout: 90_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-storage-edge-'))
    const pubDir = join(temp, 'publisher')
    const viewerDir = join(temp, 'viewer')
    const outsideDir = join(temp, 'outside')
    const outsideNestedTrackers = join(outsideDir, 'nested-trackers')
    const outsideNestedCast = join(outsideDir, 'nested-cast')
    const trackersLink = join(temp, 'trackers-link')
    const castLink = join(temp, 'cast-link')
    const ancestorLink = join(temp, 'ancestor-link')
    mkdirSync(join(outsideNestedTrackers, 'sub'), { recursive: true })
    mkdirSync(outsideNestedCast, { recursive: true })
    writeFileSync(join(outsideDir, 'secret.bin'), randomBytes(64 * 1024))
    writeFileSync(join(outsideNestedTrackers, 'sub', 'nested.bin'), randomBytes(32 * 1024))
    writeFileSync(join(outsideNestedCast, 'nested.bin'), randomBytes(32 * 1024))
    symlinkSync(outsideDir, trackersLink)
    symlinkSync(outsideDir, castLink)
    symlinkSync(outsideDir, ancestorLink)
    const testnet = await createTestnet(3)
    let pub = null
    let viewer = null
    t.after(async () => {
      await viewer?.close().catch(() => {})
      await pub?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    pub = await createNode({ storage: pubDir, bootstrap: testnet.bootstrap })
    await pub.put(
      { id: 'imdb:tt9900099', title: 'Followed Catalog Item' },
      Readable.from([randomBytes(512 * 1024)])
    )

    viewer = await createNode({
      storage: viewerDir,
      bootstrap: testnet.bootstrap,
      sources: [{ key: pub.status().channel, kind: 'channel' }]
    })

    // Create a core spanning two bitfield pages (> 32768 blocks) with sparse holes across both pages.
    const totalBlocks = 32768 + 12
    const blockPayload = Buffer.alloc(16, 0x5a)
    const session = viewer.openStoreSession()
    const sparseCore = session.get({ name: 'video:sparse-multipage' })
    await sparseCore.ready()
    const batch = Array.from({ length: 1024 }, () => blockPayload)
    for (let written = 0; written < totalBlocks; written += batch.length) {
      const count = Math.min(batch.length, totalBlocks - written)
      await sparseCore.append(count === batch.length ? batch : batch.slice(0, count))
    }
    // Clear 500 blocks on page 0 and 4 blocks on page 1 (spanning the 32768 boundary).
    await sparseCore.clear(100, 600)
    await sparseCore.clear(32768, 32772)
    const expectedBlocks = totalBlocks - 504
    const expectedBytes = expectedBlocks * blockPayload.length
    const expectedSigned = totalBlocks * blockPayload.length
    const sparseDisc = sparseCore.discoveryKey
    await sparseCore.close()

    // Also seed a version-1 legacy core to prove inspection NEVER migrates v1 cores to v2.
    const v1Core = session.get({ name: 'video:legacy-v1-unmigrated' })
    await v1Core.ready()
    await v1Core.append(Buffer.from('keep-version-1'))
    const v1Disc = v1Core.discoveryKey
    await v1Core.close()
    const req = createRequire(import.meta.url)
    const StorageView = req('hypercore-storage/lib/view.js')
    const { CorestoreRX, CorestoreTX } = req('hypercore-storage/lib/tx.js')
    const v1View = new StorageView()
    const v1Rx = new CorestoreRX(session.storage.db, v1View)
    const v1RecP = v1Rx.getCore(v1Disc)
    v1Rx.tryFlush()
    const v1Rec = await v1RecP
    v1Rec.version = 1
    const v1Tx = new CorestoreTX(v1View)
    v1Tx.putCore(v1Disc, v1Rec)
    v1Tx.apply()
    await StorageView.flush(v1View.changes, session.storage.db)
    await session.close()

    // Real castDir containing both real data and symlinked child file/dir pointing outside.
    const realCastDir = join(temp, 'real-cast')
    mkdirSync(realCastDir, { recursive: true })
    writeFileSync(join(realCastDir, 'kept.bin'), randomBytes(4096))
    symlinkSync(outsideDir, join(realCastDir, 'escape-dir'))
    symlinkSync(join(outsideDir, 'secret.bin'), join(realCastDir, 'escape-file.bin'))

    const { createDirScanner, isDirScanSupported } = await loadSafeDirScan()
    assert.equal(typeof viewer.storageBreakdown, 'function', 'node exposes storageBreakdown()')
    const report = await viewer.storageBreakdown({ trackersDir: trackersLink, castDir: castLink })
    const serializedEdge = JSON.stringify(report)
    assert.equal(
      serializedEdge.includes('sparse-multipage'),
      false,
      'custom non-hex core alias never leaks verbatim into report'
    )
    assert.equal(
      serializedEdge.includes('legacy-v1-unmigrated'),
      false,
      'legacy custom core alias never leaks verbatim into report'
    )

    // Symlinked scan roots, symlinked ancestors, and symlinked children must not escape.
    assert.deepEqual(report.trackersDirs, [], 'symlinked trackersDir root skipped')
    assert.equal(report.castDir?.bytes, 0, 'symlinked castDir root reports 0 bytes')
    assert.equal(report.castDir?.files, 0, 'symlinked castDir root reports 0 files')
    const childSymlinkReport = await viewer.storageBreakdown({ castDir: realCastDir })
    if (isDirScanSupported()) {
      assert.deepEqual(
        childSymlinkReport.castDir,
        { available: true, bytes: 4096, files: 1 },
        'symlinked child file and directory inside real castDir are skipped'
      )
    } else {
      assert.deepEqual(
        childSymlinkReport.castDir,
        { available: false, bytes: 0, files: 0 },
        'platforms without kernel /proc/self/fd fail closed with available=false'
      )
    }
    const ancestorReport = await viewer.storageBreakdown({
      trackersDir: join(ancestorLink, 'nested-trackers'),
      castDir: join(ancestorLink, 'nested-cast')
    })
    assert.deepEqual(ancestorReport.trackersDirs, [], 'symlinked trackersDir ancestor skipped')
    assert.equal(ancestorReport.castDir?.bytes, 0, 'symlinked castDir ancestor skipped')

    // Missing O_NOFOLLOW / O_DIRECTORY flags must fail closed with available=false (never OR with 0).
    const noFlagsScanner = createDirScanner({ constants: { O_RDONLY: 0 } })
    assert.equal(
      noFlagsScanner.isSupported(),
      false,
      'missing O_NOFOLLOW/O_DIRECTORY disables scan'
    )
    assert.deepEqual(
      noFlagsScanner.safeDirStats(realCastDir),
      { available: false, bytes: 0, files: 0 },
      'safeDirStats fails closed when strict open flags are unavailable'
    )
    assert.equal(
      noFlagsScanner.scanDbDir(viewerDir).available,
      false,
      'scanDbDir fails closed when strict open flags are unavailable'
    )

    // Kernel-fd /proc/self/fd traversal test: real OS on Linux, plus deterministic transient
    // symlink swap and allowlisted /data/user/0 -> /data/data hop via mock kernel fd table.
    if (isDirScanSupported()) {
      const swapTarget = join(temp, 'swap-target')
      const swapMoved = join(temp, 'swap-moved')
      mkdirSync(join(swapTarget, 'sub'), { recursive: true })
      writeFileSync(join(swapTarget, 'sub', 'local.bin'), randomBytes(2048))
      let swappedOnce = false
      const fsMod = req('node:fs')
      const swapScanner = createDirScanner({
        readdirSync: (p, opts) => {
          const entries = fsMod.readdirSync(p, opts)
          if (!swappedOnce && entries.some((e) => e.name === 'sub')) {
            swappedOnce = true
            renameSync(join(swapTarget, 'sub'), swapMoved)
            symlinkSync(outsideDir, join(swapTarget, 'sub'))
          }
          return entries
        }
      })
      assert.deepEqual(
        swapScanner.safeDirStats(swapTarget),
        { available: true, bytes: 0, files: 0 },
        'real Linux kernel O_NOFOLLOW rejects transient mid-scan symlink swap'
      )
      assert.equal(swappedOnce, true, 'real Linux mid-scan swap hook executed')
    }

    // Simulated /proc/self/fd kernel fd table proves allowlisted /data/user/0 -> /data/data hop
    // works and any transient child symlink swap triggers ELOOP and contributes 0 bytes.
    {
      const tree = {
        '/': { type: 'dir', ino: 1, children: ['data', 'outside'] },
        '/outside': { type: 'dir', ino: 2, children: ['secret.bin'] },
        '/outside/secret.bin': { type: 'file', ino: 3, size: 9999 },
        '/data': { type: 'dir', ino: 4, children: ['data', 'user'] },
        '/data/user': { type: 'dir', ino: 5, children: ['0'] },
        '/data/user/0': { type: 'symlink', ino: 6, target: '/data/data' },
        '/data/data': { type: 'dir', ino: 7, children: ['app'] },
        '/data/data/app': { type: 'dir', ino: 8, children: ['ok.bin', 'swapdir'] },
        '/data/data/app/ok.bin': { type: 'file', ino: 9, size: 777 },
        '/data/data/app/swapdir': { type: 'dir', ino: 10, children: ['inner.bin'] },
        '/data/data/app/swapdir/inner.bin': { type: 'file', ino: 11, size: 123 }
      }
      let nextFd = 100
      const openFds = new Map()
      let swappedCount = 0
      const resolveProcPath = (p) => {
        if (p === '/') return '/'
        const m = /^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/.exec(p)
        assert.ok(m, `unexpected unbound pathname access: ${p}`)
        const base = openFds.get(Number(m[1]))
        assert.ok(base, `invalid fd in ${p}`)
        const rest = m[2]
        if (!rest || rest === '.') return base
        return base === '/' ? `/${rest}` : `${base}/${rest}`
      }
      const mkStat = (node) => ({
        dev: 1,
        ino: node.ino,
        size: node.size || 0,
        isDirectory: () => node.type === 'dir',
        isFile: () => node.type === 'file',
        isSymbolicLink: () => node.type === 'symlink'
      })
      const makeSimScanner = (symlinkErrCode) => {
        let swapped = false
        return createDirScanner({
          platform: 'linux',
          constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_DIRECTORY: 0x10000 },
          openSync: (p, flags) => {
            assert.ok((flags & 0x20000) !== 0 && (flags & 0x10000) !== 0, 'strict flags passed')
            const target = resolveProcPath(p)
            const node = tree[target]
            if (!node) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            if (node.type === 'symlink') {
              throw Object.assign(new Error(symlinkErrCode), { code: symlinkErrCode })
            }
            if (node.type !== 'dir') throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' })
            const fd = nextFd++
            openFds.set(fd, target)
            return fd
          },
          closeSync: (fd) => {
            openFds.delete(fd)
          },
          fstatSync: (fd) => mkStat(tree[openFds.get(fd)]),
          lstatSync: (p) => {
            const target = resolveProcPath(p)
            const node = tree[target]
            if (!node) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
            return mkStat(node)
          },
          readlinkSync: (p) => {
            const target = resolveProcPath(p)
            const node = tree[target]
            if (!node || node.type !== 'symlink') {
              throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' })
            }
            return node.target
          },
          readdirSync: (p) => {
            const target = resolveProcPath(p)
            const node = tree[target]
            const names = [...node.children]
            const out = names.map((name) => {
              const child = tree[target === '/' ? `/${name}` : `${target}/${name}`]
              return {
                name,
                isDirectory: () => child.type === 'dir',
                isFile: () => child.type === 'file',
                isSymbolicLink: () => child.type === 'symlink'
              }
            })
            // Simulate transient swap right after readdir returns swapdir as a directory.
            if (!swapped && target === '/data/data/app') {
              swapped = true
              swappedCount++
              tree['/data/data/app/swapdir'] = { type: 'symlink', ino: 99, target: '/outside' }
            }
            return out
          }
        })
      }
      // Linux returns ENOTDIR (or ELOOP depending on kernel/libc) for O_DIRECTORY|O_NOFOLLOW on symlinks.
      for (const symlinkErrCode of ['ENOTDIR', 'ELOOP']) {
        tree['/data/data/app/swapdir'] = { type: 'dir', ino: 10, children: ['inner.bin'] }
        const simScanner = makeSimScanner(symlinkErrCode)
        assert.deepEqual(
          simScanner.safeDirStats('/data/user/0/app'),
          { available: true, bytes: 777, files: 1 },
          `AOSP /data/user/0 hop succeeds under ${symlinkErrCode} while transient symlink swap contributes 0 bytes`
        )
        assert.deepEqual(
          simScanner.safeDirStats('/data/data/app/ok.bin'),
          { available: true, bytes: 0, files: 0 },
          `non-symlink regular file still returns 0 under ${symlinkErrCode}`
        )
      }
      assert.equal(swappedCount, 2, 'transient swap exercised under both ENOTDIR and ELOOP')
      assert.equal(openFds.size, 0, 'all opened directory fds were closed cleanly')
    }

    const sparseTop = report.cores.unclassified.top.find((c) => c.length === totalBlocks)
    assert.ok(sparseTop, 'sparse multi-page core reported in unclassified.top')
    assert.ok(
      /^alias#\d+$/.test(sparseTop.alias || ''),
      `custom sparse alias redacted to opaque label (${sparseTop.alias})`
    )
    assert.equal(sparseTop.length, totalBlocks)
    assert.equal(sparseTop.signedBytes, expectedSigned)
    assert.equal(sparseTop.localBytes, expectedBytes)
    assert.equal(report.cores.unavailableCount, 1, 'version-1 unmigrated core reported unavailable')
    const v1Top = report.cores.unclassified.top.find((c) => c.unavailable === true)
    assert.ok(v1Top && v1Top.unavailable === true, 'version-1 core marked unavailable in top list')

    // Verify stored version of v1Core remained 1 (inspection did NOT migrate it to v2).
    const checkSession = viewer.openStoreSession()
    let storedV1Version = null
    for await (const { discoveryKey, core } of checkSession.storage.createCoreStream()) {
      if (discoveryKey.equals(v1Disc)) storedV1Version = core.version
    }
    await checkSession.close()
    assert.equal(storedV1Version, 1, 'storageBreakdown did not migrate version-1 core')
    assert.ok(sparseDisc.length === 32)

    // Followed publisher source core must be classified in channelOrSystem, not unclassified.
    const pubKeyHex = pub.status().channel
    const pubDiscPrefix = hypercoreCrypto
      .discoveryKey(Buffer.from(pubKeyHex, 'hex'))
      .toString('hex')
      .slice(0, 12)
    const pubKeyPrefix = pubKeyHex.slice(0, 12)
    const leakedSource = report.cores.unclassified.top.find(
      (c) => c.key === pubDiscPrefix || c.key === pubKeyPrefix
    )
    assert.equal(leakedSource, undefined, 'followed source core not misclassified as unclassified')

    // If getInfos rejects for a batch, cores must stay counted and marked unavailable (never dropped).
    const errSession = viewer.openStoreSession()
    const origGetInfos = errSession.storage.getInfos.bind(errSession.storage)
    errSession.storage.getInfos = async () => {
      throw new Error('injected-getInfos-failure')
    }
    try {
      const degraded = await viewer.storageBreakdown()
      assert.equal(
        degraded.cores.total,
        report.cores.total,
        'getInfos failure preserves total core count'
      )
      assert.equal(
        degraded.cores.unavailableCount,
        degraded.cores.total,
        'getInfos failure marks all unreadable cores unavailable'
      )
    } finally {
      errSession.storage.getInfos = origGetInfos
      await errSession.close()
    }

    // Legacy v1 remote cached LRU core: hydrateCachedLru() must still account for and clear it
    // without leaving it unindexed or bypassing clearCache().
    const pubV1 = await pub.put(
      { id: 'imdb:tt9900098', title: 'Legacy V1 Remote Cached Video' },
      Readable.from([randomBytes(512 * 1024)])
    )
    const viewerRes = await fetch(viewer.streamUrl({ blobs: pubV1.blobs, blob: pubV1.blob }))
    assert.equal(viewerRes.status, 200)
    assert.equal((await viewerRes.arrayBuffer()).byteLength, 512 * 1024)
    await viewer.close()
    viewer = null

    // Downgrade that remote cached blob core record to version=1 and ensure cache-lru.json tracks it.
    const Corestore = req('corestore')
    const rawStore = new Corestore(join(viewerDir, 'corestore'))
    await rawStore.ready()
    try {
      const v1RemoteDisc = hypercoreCrypto.discoveryKey(Buffer.from(pubV1.blobs, 'hex'))
      const rv = new StorageView()
      const rrx = new CorestoreRX(rawStore.storage.db, rv)
      const recP = rrx.getCore(v1RemoteDisc)
      rrx.tryFlush()
      const rec = await recP
      assert.ok(rec, 'remote cached blob core exists in corestore')
      rec.version = 1
      const rtx = new CorestoreTX(rv)
      rtx.putCore(v1RemoteDisc, rec)
      rtx.apply()
      await StorageView.flush(rv.changes, rawStore.storage.db)
    } finally {
      await rawStore.close()
    }
    writeFileSync(join(viewerDir, 'cache-lru.json'), JSON.stringify({ [pubV1.blobs]: Date.now() }))
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const deadline = Date.now() + 10_000
    while (viewer.status().cachedBytes < 512 * 1024 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(
      viewer.status().cachedBytes >= 512 * 1024,
      `hydrateCachedLru accounted legacy v1 remote core (cachedBytes=${viewer.status().cachedBytes})`
    )
    const cleared = await viewer.clearCache()
    assert.ok(cleared.clearedBytes >= 512 * 1024, 'clearCache cleared legacy v1 remote LRU core')
    assert.equal(
      viewer.status().cachedBytes,
      0,
      'legacy v1 remote LRU core cachedBytes dropped to 0'
    )
    // Verify the cleared legacy v1 core actually has 0 blocks on disk after restart.
    await viewer.close()
    viewer = null
    const verifyV1Store = new Corestore(join(viewerDir, 'corestore'))
    await verifyV1Store.ready()
    try {
      const verifyV1Core = verifyV1Store.get({
        key: Buffer.from(pubV1.blobs, 'hex'),
        active: false
      })
      await verifyV1Core.ready()
      assert.equal(
        await verifyV1Core.count(0, verifyV1Core.length),
        0,
        'legacy v1 remote LRU core has 0 blocks persisted on disk after restart'
      )
      await verifyV1Core.close()
    } finally {
      await verifyV1Store.close()
    }
  }
)

test(
  'owned core GC serializes with re-announce, defers physical purge on multi-writer channels, evictBehind honors keepCopy, keepCopy rolls back on write error, and full clear unlinks dead .blob files without relocating live .blob files',
  { timeout: 90_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-storage-hardening-'))
    const pubDir = join(temp, 'pub')
    const pub2Dir = join(temp, 'pub2')
    const viewerDir = join(temp, 'viewer')
    const testnet = await createTestnet(3)
    let pub = null
    let pub2 = null
    let viewer = null
    t.after(async () => {
      await viewer?.close().catch(() => {})
      await pub2?.close().catch(() => {})
      await pub?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    // 1. Single-writer concurrent remove + re-announce: retiredOwned blocks dangling re-announce.
    pub = await createNode({ storage: pubDir, bootstrap: testnet.bootstrap })
    const owned1 = await pub.publish(
      { id: 'imdb:tt9910001', title: 'Owned Single Writer' },
      Readable.from([randomBytes(512 * 1024)])
    )
    const [entry1] = await pub.search('imdb:tt9910001')
    assert.ok(entry1, 'published owned1 entry')
    await pub.remove(entry1.key)
    await assert.rejects(
      () =>
        pub.publishChannel({
          type: 'announce',
          id: 'imdb:tt9910001',
          title: 'Stale Re-Announce',
          size: owned1.size,
          sha256: owned1.sha256,
          blobs: owned1.blobs,
          blob: owned1.blob
        }),
      /retired before announcement/i,
      'retired owned blob core cannot be re-announced after purge'
    )

    // 2. Multi-writer channel: removing an owned per-video entry defers physical core purge so
    // concurrent remote writers cannot end up with dangling references.
    pub2 = await createNode({ storage: pub2Dir, bootstrap: testnet.bootstrap })
    await pub.grantWriter(pub2.status().writer, { role: 'writer', alias: 'co-writer' })
    const ownedMulti = await pub.publish(
      { id: 'imdb:tt9910002', title: 'Owned Multi Writer' },
      Readable.from([randomBytes(512 * 1024)])
    )
    const [entryMulti] = await pub.search('imdb:tt9910002')
    assert.ok(entryMulti, 'published multi-writer entry')
    await pub.remove(entryMulti.key)
    const multiSession = pub.openStoreSession()
    try {
      const multiCore = multiSession.get({
        key: Buffer.from(ownedMulti.blobs, 'hex'),
        active: false,
        createIfMissing: false
      })
      await multiCore.ready()
      assert.ok(
        (await multiCore.count(0, multiCore.length)) > 0,
        'multi-writer channel remove deferred physical purge of owned core'
      )
      await multiCore.close()
    } finally {
      await multiSession.close()
    }

    // 3. evictBehind vs keepCopy(hex, true) + keepCopy disk persistence failure rollback +
    // keepCopy(true)->keepCopy(false) during active clear + dead .blob file unlink & live .blob inode preservation.
    const liveOwned = await pub.put(
      { id: 'imdb:tt9910003', title: 'Live Kept Blob' },
      Readable.from([randomBytes(2 * MiB)])
    )
    const victimCached = await pub.put(
      { id: 'imdb:tt9910004', title: 'Dead Cached Blob' },
      Readable.from([randomBytes(3 * MiB)])
    )

    // Create a 140-block core on pub so evictBehind spans multiple 64-block chunks quickly.
    const ps = pub.openStoreSession()
    const ebSource = ps.get({ name: 'video:evict-behind-multichunk' })
    await ebSource.ready()
    const smallBlock = randomBytes(4096)
    await ebSource.append(Array.from({ length: 140 }, () => smallBlock))
    const ebHex = ebSource.key.toString('hex')

    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const vs = viewer.openStoreSession()
    const s1 = ps.replicate(true)
    const s2 = vs.replicate(false)
    s1.pipe(s2).pipe(s1)
    for (const hex of [liveOwned.blobs, victimCached.blobs, ebHex]) {
      const c = await viewer.blobCore(hex)
      await c.update({ wait: true })
      await c.download({ start: 0, end: c.length }).done()
    }
    s1.destroy()
    s2.destroy()
    await ebSource.close()
    await ps.close()
    await vs.close()

    const readKeptList = () => {
      try {
        return JSON.parse(readFileSync(join(viewerDir, 'kept-copies.json'), 'utf8'))
      } catch {
        return []
      }
    }

    // Pin liveOwned so its .blob file stays live while victimCached is cleared.
    await viewer.keepCopy(liveOwned.blobs, true)

    // keepCopy persistence error MUST reject asynchronously, leave in-memory kept state unchanged,
    // and abort createAcquirer copyExisting before warming or announcing an unpinned copy.
    const keptFile = join(viewerDir, 'kept-copies.json')
    rmSync(keptFile, { force: true })
    mkdirSync(keptFile) // make target path a directory so writeFileSync fails with EISDIR
    try {
      let syncThrew = false
      let p = null
      try {
        p = viewer.keepCopy(ebHex, true)
      } catch {
        syncThrew = true
      }
      assert.equal(syncThrew, false, 'keepCopy returns a rejected Promise instead of throwing sync')
      await assert.rejects(
        () => p,
        /EISDIR|illegal operation/i,
        'failed keepCopy persistence rejects'
      )
      const reportAfterFail = await viewer.storageBreakdown()
      assert.equal(
        reportAfterFail.cores.kept.count,
        1,
        'failed keepCopy persistence kept in-memory kept state unchanged (only liveOwned stays kept)'
      )

      // Verify acquire.js awaits keepCopy and refuses to warm or announce when pinning fails.
      const { createAcquirer } = await import('../src/acquire.js')
      let warmCalls = 0
      let putCalls = 0
      let appendCalls = 0
      const acquirerNode = {
        closing: false,
        keepCopy: (hex, on) => viewer.keepCopy(hex, on),
        warm: async () => {
          warmCalls++
        },
        blobCore: (hex) => viewer.blobCore(hex),
        clearCache: (k) => viewer.clearCache(k),
        put: async () => {
          putCalls++
          throw new Error('put must not run after keepCopy failure')
        },
        append: async () => {
          appendCalls++
        }
      }
      const acq = createAcquirer(acquirerNode, join(viewerDir, 'acq-jobs.json'), {
        retryDelay: 0,
        maxAttempts: 1
      })
      try {
        const added = acq.add({
          id: 'imdb:tt9990005',
          title: 'Pin Failure Must Abort',
          source: { url: 'https://example.invalid/pin-failure.mp4' },
          existing: {
            key: `imdb:tt9990005/pub/${ebHex}:0`,
            size: 140 * 512 * 1024,
            sha256: '0'.repeat(64),
            blobs: ebHex,
            blob: { blockOffset: 0, blockLength: 140, byteLength: 140 * 512 * 1024 }
          }
        })
        const deadline = Date.now() + 5_000
        let finalJob = null
        while (Date.now() < deadline) {
          finalJob = acq.list().find((j) => j.jobId === added.jobId)
          if (finalJob && (finalJob.status === 'failed' || finalJob.status === 'done')) break
          await new Promise((r) => setTimeout(r, 25))
        }
        assert.equal(
          finalJob?.status,
          'failed',
          'acquire job failed instead of announcing on keepCopy error'
        )
        assert.equal(warmCalls, 0, 'acquire never warmed blob after keepCopy persistence failure')
        assert.equal(
          putCalls,
          0,
          'acquire aborted instead of falling back after keepCopy persistence failure'
        )
        assert.equal(
          appendCalls,
          0,
          'acquire never announced blob after keepCopy persistence failure'
        )
      } finally {
        acq.close()
      }
    } finally {
      rmSync(keptFile, { recursive: true, force: true })
      await viewer.keepCopy(liveOwned.blobs, true)
    }

    // evictBehind vs concurrent keepCopy(hex, true): evictBehind must abort before chunk 2,
    // and keepCopy must only resolve/persist once chunk 1 finishes.
    const origClear = Hypercore.prototype.clear
    let releaseChunk = null
    let chunkEntered = null
    const chunkStarted = new Promise((resolve) => {
      chunkEntered = resolve
    })
    let evictClearCalls = 0
    Hypercore.prototype.clear = function hookEvictBehind(...args) {
      if (this.key?.toString('hex') === ebHex) {
        evictClearCalls++
        if (evictClearCalls === 1) {
          chunkEntered()
          return new Promise((resolve, reject) => {
            releaseChunk = () => origClear.apply(this, args).then(resolve, reject)
          })
        }
      }
      return origClear.apply(this, args)
    }
    let evictP = null
    let pinP = null
    try {
      const ebCore = await viewer.blobCore(ebHex)
      evictP = viewer.evictBehind(
        ebHex,
        { blockOffset: 0, blockLength: 140, byteLength: 140 * 512 * 1024 },
        { playheadByte: 140 * 512 * 1024, keepBehindBytes: 0 }
      )
      await chunkStarted
      let pinDone = false
      pinP = viewer.keepCopy(ebHex, true).then(() => {
        pinDone = true
      })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(pinDone, false, 'keepCopy waits for active evictBehind clear')
      assert.equal(readKeptList().includes(ebHex), false, 'not persisted as kept while clearing')
      releaseChunk()
      releaseChunk = null
      await Promise.all([evictP, pinP])
      assert.equal(pinDone, true, 'keepCopy resolved after evictBehind finished')
      assert.equal(evictClearCalls, 1, 'evictBehind aborted before chunk 2 after pendingKeep')
      assert.equal(readKeptList().includes(ebHex), true, 'ebHex persisted as kept after chunk 1')
      assert.equal(
        await ebCore.count(72, 124),
        52,
        'chunk 2 blocks remained intact after evictBehind aborted on pendingKeep'
      )
    } finally {
      releaseChunk?.()
      Hypercore.prototype.clear = origClear
      await Promise.allSettled([evictP, pinP].filter(Boolean))
    }

    // Unpin ebHex, then test keepCopy(true) followed immediately by keepCopy(false) during active clear:
    // the cancelled pin must stay unkept after the clear completes.
    await viewer.keepCopy(ebHex, false)
    {
      let releaseCancelClear = null
      let cancelEntered = null
      const cancelStarted = new Promise((resolve) => {
        cancelEntered = resolve
      })
      Hypercore.prototype.clear = function hookCancelPin(...args) {
        if (!releaseCancelClear && this.key?.toString('hex') === ebHex) {
          cancelEntered()
          return new Promise((resolve, reject) => {
            releaseCancelClear = () => origClear.apply(this, args).then(resolve, reject)
          })
        }
        return origClear.apply(this, args)
      }
      let cP = null
      let p1 = null
      let p2 = null
      try {
        cP = viewer.clearCache()
        await cancelStarted
        p1 = viewer.keepCopy(ebHex, true)
        p2 = viewer.keepCopy(ebHex, false)
        releaseCancelClear()
        releaseCancelClear = null
        await Promise.all([cP, p1, p2])
        assert.equal(
          readKeptList().includes(ebHex),
          false,
          'unpinning while keepCopy(true) was queued leaves ebHex unkept'
        )
      } finally {
        releaseCancelClear?.()
        Hypercore.prototype.clear = origClear
        await Promise.allSettled([cP, p1, p2].filter(Boolean))
      }
    }
    const dbDir = join(viewerDir, 'corestore', 'db')
    const blobSnapshot = () => {
      const entries = readdirSync(dbDir).filter((f) => f.endsWith('.blob'))
      let bytes = 0
      const inodes = new Map()
      for (const f of entries) {
        const st = statSync(join(dbDir, f))
        bytes += st.size
        inodes.set(f, st.ino)
      }
      return { count: entries.length, bytes, inodes }
    }

    // Flush liveOwned into its own .blob file first, then seed victimCached in a separate flush
    // so liveOwned and victimCached reside in distinct .blob files (matching multi-session use).
    const liveFlush = viewer.openStoreSession()
    await liveFlush.storage.db.flush()
    await liveFlush.close()
    await viewer.close()
    viewer = null
    const liveBlobs = blobSnapshot()
    assert.ok(liveBlobs.count > 0, 'liveOwned materialized its own .blob file(s)')

    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const ps2 = pub.openStoreSession()
    const vs2 = viewer.openStoreSession()
    const r1 = ps2.replicate(true)
    const r2 = vs2.replicate(false)
    r1.pipe(r2).pipe(r1)
    const vcCore = await viewer.blobCore(victimCached.blobs)
    await vcCore.update({ wait: true })
    await vcCore.download({ start: 0, end: vcCore.length }).done()
    r1.destroy()
    r2.destroy()
    await vs2.storage.db.flush()
    await ps2.close()
    await vs2.close()
    await viewer.close()
    viewer = null

    const beforeBlobs = blobSnapshot()
    const victimBlobNames = [...beforeBlobs.inodes.keys()].filter((n) => !liveBlobs.inodes.has(n))
    assert.ok(
      victimBlobNames.length > 0 && beforeBlobs.bytes > liveBlobs.bytes,
      `victimCached created distinct .blob file(s) (${victimBlobNames.length}, ${beforeBlobs.bytes} > ${liveBlobs.bytes})`
    )

    // Reopen viewer, start a concurrent live core write during full clearCache(), and verify:
    // (a) every dead victim .blob file is physically unlinked on disk, (b) total .blob bytes drop
    // by > 2 MiB, (c) liveOwned's .blob file(s) kept their exact filenames & inodes (no relocation),
    // and (d) the concurrent live write stayed byte-for-byte intact.
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const liveWriteSession = viewer.openStoreSession()
    const liveWriteCore = liveWriteSession.get({ name: 'meta:concurrent-live-write' })
    await liveWriteCore.ready()
    const concurrentPayload = randomBytes(32 * 1024)
    try {
      const [clearRes] = await Promise.all([
        viewer.clearCache(),
        liveWriteCore.append(concurrentPayload)
      ])
      assert.ok(
        clearRes.clearedBytes >= 3 * MiB,
        `cleared dead cached blobs (${clearRes.clearedBytes})`
      )
      assert.deepEqual(
        await liveWriteCore.get(0),
        concurrentPayload,
        'concurrent live write succeeded intact alongside full clearCache compaction'
      )
    } finally {
      await liveWriteCore.close()
      await liveWriteSession.close()
    }
    const afterBlobs = blobSnapshot()
    for (const deadName of victimBlobNames) {
      assert.equal(
        afterBlobs.inodes.has(deadName),
        false,
        `dead .blob file ${deadName} physically unlinked on disk`
      )
    }
    assert.ok(
      afterBlobs.bytes < beforeBlobs.bytes - 2 * MiB,
      `dead .blob bytes reclaimed on disk (${afterBlobs.bytes} < ${beforeBlobs.bytes})`
    )
    for (const [name, ino] of liveBlobs.inodes) {
      assert.equal(
        afterBlobs.inodes.get(name),
        ino,
        `live .blob file ${name} kept its exact filename and inode without relocation`
      )
    }
    const keptCheck = await viewer.blobCore(liveOwned.blobs)
    await keptCheck.ready()
    assert.equal(
      await keptCheck.count(0, keptCheck.length),
      keptCheck.length,
      'kept core blocks stayed 100% intact after dead .blob unlink'
    )
  }
)
