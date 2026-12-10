import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

test(
  'hydrateCachedLru accounts non-catalog LRU cores on boot and storageBreakdown inspects read-only',
  { timeout: 90_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-storage-breakdown-'))
    const pubDir = join(temp, 'publisher')
    const trackersDir = join(temp, 'trackers')
    const viewerDir = join(temp, 'node')
    const staleDir = join(trackersDir, 'legacy-stale')
    const castDir = join(temp, 'cast')
    mkdirSync(staleDir, { recursive: true })
    mkdirSync(castDir, { recursive: true })
    writeFileSync(join(staleDir, 'orphan.blob'), randomBytes(128 * 1024))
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
      pubReport.db.totalBytes > 0 && (pubReport.db.blobFileBytes > 0 || pubReport.db.walBytes > 0),
      'db file scan reports RocksDB bytes'
    )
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

    writeFileSync(
      join(viewerDir, 'cache-lru.json'),
      JSON.stringify({ [lruAnnounced.blobs]: Date.now() - 60_000 })
    )

    // Reopen viewer without following publisher: lruAnnounced is in cache-lru.json and Corestore, NOT in catalog.
    // Boot hydration must pick it up into cachedBytes, expose it in storageBreakdown, and let clearCache() reclaim it.
    viewer = await createNode({ storage: viewerDir, bootstrap: testnet.bootstrap })
    const beforeCached = viewer.status().cachedBytes
    assert.ok(
      beforeCached >= VIDEO_BYTES,
      `LRU core hydrated into status().cachedBytes (${beforeCached})`
    )
    const report = await viewer.storageBreakdown({ trackersDir, castDir })

    assert.equal(report.activeStorageFolder, 'node')
    assert.ok(report.db.blobFileBytes > 0, 'flushed viewer db reports .blob file bytes')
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

    const staleEntry = report.trackersDirs.find((d) => d.name === 'legacy-stale')
    assert.ok(
      staleEntry && staleEntry.bytes === 128 * 1024 && staleEntry.active === false,
      'stale tracker folder reported'
    )
    assert.ok(report.castDir && report.castDir.bytes >= 2, 'castDir measured')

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

    // Zero-cache clearCache() still runs cleanly when cachedBytes is already 0.
    const zeroCleared = await viewer.clearCache()
    assert.equal(zeroCleared.clearedBytes, 0, 'zero-cache clearCache reports 0 clearedBytes')
    assert.ok(
      zeroCleared.reclaimedBytes >= 0,
      'zero-cache clearCache reports non-negative reclaimedBytes'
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
        'kept copy prevents forced ageCutoff=1.0 compaction'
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

      // Pending-clear race guard: keepCopy(hex, true) and blobCore(hex) must wait for an
      // in-flight clearBlobHex(hex) core.clear() instead of racing with it.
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
      try {
        const clearP = viewer.clearCache()
        await clearInFlight
        const keepP = viewer.keepCopy(keptAnnounced.blobs, true).then(() => {
          keepResolved = true
        })
        const blobP = viewer.blobCore(keptAnnounced.blobs).then((core) => {
          blobResolved = true
          return core
        })
        await new Promise((r) => setTimeout(r, 50))
        assert.equal(keepResolved, false, 'keepCopy(hex, true) waits for active core.clear()')
        assert.equal(blobResolved, false, 'blobCore(hex) waits for active core.clear()')
        releaseClear()
        await Promise.all([clearP, keepP, blobP])
        assert.equal(keepResolved, true, 'keepCopy(hex, true) resolved after clear completed')
        assert.equal(blobResolved, true, 'blobCore(hex) resolved after clear completed')
      } finally {
        Hypercore.prototype.clear = origProtoClear
      }

      // Un-keep and clear while paused resumable `video:unclassified-secret` still holds blocks:
      // gcStorage must keep policy=2 so paused resumable imports are never rewritten.
      viewer.keepCopy(keptAnnounced.blobs, false)
      await viewer.clearCache()
      assert.equal(
        compactCalls.at(-1)?.blobGarbageCollectionPolicy,
        2,
        'paused resumable video core prevents forced ageCutoff=1.0 compaction'
      )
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

        // Once the paused resumable core is purged too, an empty pure viewer uses forced BlobGC
        // (still non-exclusive so other Corestore compactions are never stalled).
        await directCore.purge()
        await viewer.clearCache()
        assert.equal(
          compactCalls.at(-1)?.exclusive,
          false,
          'forced blob GC stays non-exclusive so Corestore compactions are never blocked'
        )
        assert.equal(
          compactCalls.at(-1)?.blobGarbageCollectionPolicy,
          1,
          'empty pure viewer with zero live blob cores runs forced blob GC'
        )
        assert.equal(compactCalls.at(-1)?.blobGarbageCollectionAgeCutoff, 1.0)

        // Overlap guard 1: if put() starts while hasLiveBlobCores() is awaiting,
        // gcStorage({ full: true }) must NOT run forced ageCutoff=1.0 compaction.
        const origCoreStream = spySession.storage.createCoreStream.bind(spySession.storage)
        let concurrentPut = null
        let raceInjected = false
        spySession.storage.createCoreStream = (...args) => {
          if (!raceInjected) {
            raceInjected = true
            const abortStream = new Readable({
              read() {
                this.destroy(new Error('abort-concurrent-put'))
              }
            })
            concurrentPut = viewer
              .put({ id: 'imdb:tt9900077', title: 'Concurrent Import' }, abortStream)
              .catch((err) => err)
          }
          return origCoreStream(...args)
        }
        try {
          await viewer.gcStorage({ full: true })
          assert.equal(raceInjected, true, 'concurrent import race hook executed')
          assert.equal(
            compactCalls.at(-1)?.blobGarbageCollectionPolicy,
            2,
            'concurrent import during hasLiveBlobCores prevents forced blob GC'
          )
        } finally {
          spySession.storage.createCoreStream = origCoreStream
          await concurrentPut
        }

        // Overlap guard 1b: an external openStoreSession() append during hasLiveBlobCores()
        // also bumps the storage write epoch and prevents forced BlobGC.
        const extRaceSession = viewer.openStoreSession()
        const extRaceCore = extRaceSession.get({ name: 'video:ext-race-guard' })
        await extRaceCore.ready()
        let extRaceAppend = null
        let extRaceInjected = false
        spySession.storage.createCoreStream = (...args) => {
          if (!extRaceInjected) {
            extRaceInjected = true
            extRaceAppend = extRaceCore.append(Buffer.from('concurrent-ext-append'))
          }
          return origCoreStream(...args)
        }
        try {
          await viewer.gcStorage({ full: true })
          assert.equal(extRaceInjected, true, 'external session race hook executed')
          assert.equal(
            compactCalls.at(-1)?.blobGarbageCollectionPolicy,
            2,
            'external openStoreSession() append during hasLiveBlobCores prevents forced blob GC'
          )
        } finally {
          spySession.storage.createCoreStream = origCoreStream
          await extRaceAppend
          await extRaceCore.purge()
          await extRaceSession.close()
        }

        // Overlap guard 2: while forced compaction is in-flight, external openStoreSession()
        // writes, warm()/blobCore(), and put() must NOT flush writes or open new cores.
        const extBarrierSession = viewer.openStoreSession()
        const extBarrierCore = extBarrierSession.get({ name: 'ext-barrier-core' })
        await extBarrierCore.ready()
        let releaseCompact = null
        let compactEntered = null
        const compactInFlight = new Promise((resolve) => {
          compactEntered = resolve
        })
        let extAppendFinished = false
        let overlapPutFinished = false
        let overlapWarmFinished = false
        let watchOpensDuringCompact = 0
        const onCompactWatch = () => {
          watchOpensDuringCompact++
        }
        const prevSpyCompact = spySession.storage.compact
        spySession.storage.compact = (opts) => {
          compactCalls.push(opts)
          if (opts?.blobGarbageCollectionPolicy === 1 && !releaseCompact) {
            compactEntered()
            return new Promise((resolve) => {
              releaseCompact = () => origCompact(opts).then(resolve)
            })
          }
          return origCompact(opts)
        }
        try {
          const gcPromise = viewer.gcStorage({ full: true })
          await compactInFlight
          spySession.watch(onCompactWatch)
          const extAppend = extBarrierCore
            .append(Buffer.from('blocked-during-forced-compact'))
            .then(() => {
              extAppendFinished = true
            })
          const overlapWarm = viewer.warm(idleAnnounced).then(() => {
            overlapWarmFinished = true
          })
          const overlapPut = viewer
            .put(
              { id: 'imdb:tt9900076', title: 'Waits For Forced Compact' },
              Readable.from([randomBytes(512 * 1024)])
            )
            .then((res) => {
              overlapPutFinished = true
              return res
            })
          await new Promise((r) => setTimeout(r, 80))
          assert.equal(
            extAppendFinished,
            false,
            'external openStoreSession() append did not flush during forced compaction'
          )
          assert.equal(
            extBarrierCore.length,
            0,
            'external core length stayed 0 while forced compaction held write barrier'
          )
          assert.equal(
            watchOpensDuringCompact,
            0,
            'warm()/put() did not open any Corestore core while forced compaction was in-flight'
          )
          assert.equal(
            overlapWarmFinished,
            false,
            'warm()/blobCore() did not finish while forced compaction was in-flight'
          )
          assert.equal(
            overlapPutFinished,
            false,
            'put() did not finish while forced compaction was in-flight'
          )
          spySession.unwatch(onCompactWatch)
          releaseCompact()
          await gcPromise
          await extAppend
          await overlapWarm
          const overlapRes = await overlapPut
          assert.equal(extAppendFinished, true, 'external append completed after forced compact')
          assert.equal(extBarrierCore.length, 1, 'external append committed after barrier cleared')
          assert.equal(overlapWarmFinished, true, 'warm() completed cleanly after forced compact')
          assert.equal(overlapPutFinished, true, 'put() completed cleanly after forced compact')
          assert.equal(overlapRes.blobs.length, 64)
        } finally {
          spySession.unwatch(onCompactWatch)
          spySession.storage.compact = prevSpyCompact
          await extBarrierCore.close().catch(() => {})
          await extBarrierSession.close().catch(() => {})
        }

        // Overlap guard 3: if node.close() starts while hasLiveBlobCores() is awaiting,
        // gcStorage({ full: true }) must skip compaction completely instead of falling back.
        const closeViewer = await createNode({
          storage: join(temp, 'close-during-gc-viewer'),
          bootstrap: testnet.bootstrap
        })
        const closeSession = closeViewer.openStoreSession()
        const origCloseCompact = closeSession.storage.compact.bind(closeSession.storage)
        const origCloseCoreStream = closeSession.storage.createCoreStream.bind(closeSession.storage)
        const closeCompacts = []
        let closeTriggered = false
        let closePromise = null
        closeSession.storage.compact = (opts) => {
          closeCompacts.push(opts)
          return origCloseCompact(opts)
        }
        closeSession.storage.createCoreStream = (...args) => {
          if (!closeTriggered) {
            closeTriggered = true
            closePromise = closeViewer.close()
          }
          return origCloseCoreStream(...args)
        }
        try {
          await closeViewer.gcStorage({ full: true })
          assert.equal(closeTriggered, true, 'close-during-gc hook executed')
          assert.equal(
            closeCompacts.length,
            0,
            'gcStorage skipped compaction completely when node began closing'
          )
        } finally {
          closeSession.storage.compact = origCloseCompact
          closeSession.storage.createCoreStream = origCloseCoreStream
          await closePromise?.catch(() => {})
          await closeSession.close().catch(() => {})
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

    assert.equal(typeof viewer.storageBreakdown, 'function', 'node exposes storageBreakdown()')
    const report = await viewer.storageBreakdown({ trackersDir: trackersLink, castDir: castLink })

    // Symlinked scan roots, symlinked ancestors, and symlinked children must not escape.
    assert.deepEqual(report.trackersDirs, [], 'symlinked trackersDir root skipped')
    assert.deepEqual(report.castDir, { bytes: 0, files: 0 }, 'symlinked castDir root skipped')
    const childSymlinkReport = await viewer.storageBreakdown({ castDir: realCastDir })
    assert.deepEqual(
      childSymlinkReport.castDir,
      { bytes: 4096, files: 1 },
      'symlinked child file and directory inside real castDir are skipped'
    )
    const ancestorReport = await viewer.storageBreakdown({
      trackersDir: join(ancestorLink, 'nested-trackers'),
      castDir: join(ancestorLink, 'nested-cast')
    })
    assert.deepEqual(ancestorReport.trackersDirs, [], 'symlinked trackersDir ancestor skipped')
    assert.deepEqual(
      ancestorReport.castDir,
      { bytes: 0, files: 0 },
      'symlinked castDir ancestor skipped'
    )
    const sparseTop = report.cores.unclassified.top.find(
      (c) => c.alias === 'video:sparse-multipage'
    )
    assert.ok(sparseTop, 'sparse multi-page core reported in unclassified.top')
    assert.equal(sparseTop.length, totalBlocks)
    assert.equal(sparseTop.signedBytes, expectedSigned)
    assert.equal(sparseTop.localBytes, expectedBytes)
    assert.equal(report.cores.unavailableCount, 1, 'version-1 unmigrated core reported unavailable')
    const v1Top = report.cores.unclassified.top.find(
      (c) => c.alias === 'video:legacy-v1-unmigrated'
    )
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
  }
)
