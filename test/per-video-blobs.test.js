import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import Hyperblobs from 'hyperblobs'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { parseUri } from '../src/protocol.js'
import { createAcquirer } from '../src/acquire.js'
import { createMirrorHost } from '../src/mirror.js'
import { listenHttp, until } from './helpers/common.mjs'
import { sha256, startMockHiveRelay } from './helpers/p2p.mjs'
import { writeE2eArtifact } from './helpers/relay.mjs'

const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-pvb-${label}-`))
process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'

async function startCappedHiveRelay({ bootstrap, availableBytes }) {
  let usedBytes = 0
  const msgTimes = []
  let maxBurstSeen = 0
  const relay = await startMockHiveRelay({
    storage: tmp('hr'),
    bootstrap,
    availableBytes,
    async onSeedRequest(msg, { seededCores, seedCore, sendAccept, sendDeny }) {
      const now = Date.now()
      while (msgTimes.length && now - msgTimes[0] > 500) msgTimes.shift()
      msgTimes.push(now)
      if (msgTimes.length > maxBurstSeen) maxBurstSeen = msgTimes.length
      if (msgTimes.length > 20) return sendDeny('rate-limited', `burst ${msgTimes.length} > 20`)
      const rem = Math.max(0, availableBytes - usedBytes)
      if (msg.maxStorageBytes > rem) {
        return sendDeny('insufficient-storage', `avail ${rem} < ${msg.maxStorageBytes}`)
      }
      for (const dk of msg.discoveryKeys) {
        const hex = b4a.toString(dk, 'hex')
        if (!seededCores.has(hex)) {
          const entry = await seedCore(hex, availableBytes)
          usedBytes += entry.core.byteLength
        }
      }
      sendAccept(Math.max(0, availableBytes - usedBytes))
    }
  })
  return {
    pubkey: relay.pubkey,
    seeded: relay.seededCores,
    get maxBurstSeen() {
      return maxBurstSeen
    },
    hasAllBlocks: relay.allFullyDownloaded,
    close: relay.close
  }
}

test(
  '1-Hypercore-per-video ingests, lazy wakeup, shared-ref purge guard, and legacy-slot split migration work end to end',
  { timeout: 240_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const cleanups = []
    t.after(async () => {
      await Promise.allSettled([...cleanups].reverse().map((fn) => fn()))
      await testnet.destroy()
    })

    const v1Bytes = randomBytes(1100 * 1024 + 17)
    const v2Bytes = randomBytes(620 * 1024 + 29)
    const legacyVarBytes = randomBytes(400 * 1024 + 11)
    const legacySharedUniformBytes = randomBytes(1050 * 1024 + 7)

    const origin = await listenHttp((req, res) => {
      if (req.url === '/v1.mp4') return res.end(v1Bytes)
      if (req.url === '/v2.mp4') return res.end(v2Bytes)
      res.writeHead(404).end()
    })
    cleanups.push(() => origin.close())
    const base = origin.url

    const pubDir = tmp('pub')
    const jobsFile = join(pubDir, 'jobs.json')
    let pub = await createNode({ storage: pubDir, bootstrap: testnet.bootstrap })
    let pubOpen = true
    cleanups.push(async () => {
      if (pubOpen) await pub.close()
    })

    let acq = createAcquirer(pub, jobsFile, { concurrency: 2, defaultChannel: true })
    const j1 = acq.add({
      id: 'imdb:tt0111161',
      title: 'Per-Video One',
      source: { url: `${base}/v1.mp4` },
      channel: true
    })
    const j2 = acq.add({
      id: 'imdb:tt0068646',
      title: 'Per-Video Two',
      source: { url: `${base}/v2.mp4` },
      channel: true
    })
    await until(
      () => acq.get(j1.jobId)?.status === 'done' && acq.get(j2.jobId)?.status === 'done',
      60_000,
      'concurrent per-video acquires'
    )

    const initialEntries = await pub.search()
    assert.equal(initialEntries.length, 2)
    const p1 = parseUri(initialEntries.find((e) => e.id === 'imdb:tt0111161').magnetUrl).entry
    const p2 = parseUri(initialEntries.find((e) => e.id === 'imdb:tt0068646').magnetUrl).entry
    assert.notEqual(p1.blobs, p2.blobs, 'each video owns its own distinct Hypercore')
    assert.equal(p1.blob.blockOffset, 0, 'video 1 starts at blockOffset 0')
    assert.equal(p2.blob.blockOffset, 0, 'video 2 starts at blockOffset 0')
    assert.notEqual(p1.blobs, pub.status().blobs, 'video 1 is not packed into legacy slot 0')
    assert.equal(
      pub.status().blobBytes,
      v1Bytes.byteLength + v2Bytes.byteLength,
      'status().blobBytes tracks owned per-video cores'
    )
    const clearRes = await pub.clearCache()
    assert.equal(
      clearRes.clearedBytes,
      0,
      'clearCache() never mistakes owned per-video cores for foreign cache'
    )
    assert.equal(
      pub.status().blobBytes,
      v1Bytes.byteLength + v2Bytes.byteLength,
      'owned per-video bytes survive explicit clearCache()'
    )
    const v1LocalStream = Buffer.from(
      await (
        await fetch(initialEntries.find((e) => e.id === 'imdb:tt0111161').streamUrl)
      ).arrayBuffer()
    )
    assert.equal(
      sha256(v1LocalStream),
      sha256(v1Bytes),
      'owned per-video core still streams locally after clearCache()'
    )

    const savedTracker = pub.status().tracker
    await pub.close()
    pubOpen = false
    pub = await createNode({ storage: pubDir, tracker: savedTracker, bootstrap: testnet.bootstrap })
    pubOpen = true
    assert.equal(
      pub.status().blobBytes,
      v1Bytes.byteLength + v2Bytes.byteLength,
      'blobBytes survives restart'
    )
    const afterRestart = await pub.search()
    assert.equal(
      afterRestart.every((e) => e.local === true),
      true,
      'owned per-video entries stay local=true after restart'
    )

    const viewer = await createNode({
      storage: tmp('viewer'),
      bootstrap: testnet.bootstrap,
      sources: [{ key: pub.status().channel, kind: 'channel', alias: 'Per-Video Channel' }]
    })
    let viewerOpen = true
    cleanups.push(async () => {
      if (viewerOpen) await viewer.close()
    })

    await until(async () => (await viewer.search()).length === 2, 90_000, 'viewer channel sync')
    for (const [id, raw] of [
      ['imdb:tt0111161', v1Bytes],
      ['imdb:tt0068646', v2Bytes]
    ]) {
      const [hit] = await viewer.search(id)
      const range = await fetch(hit.streamUrl, { headers: { Range: 'bytes=524000-530000' } })
      assert.equal(range.status, 206)
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), raw.subarray(524000, 530001))
      const full = Buffer.from(await (await fetch(hit.streamUrl)).arrayBuffer())
      assert.equal(sha256(full), sha256(raw))
    }
    await viewer.close()
    viewerOpen = false

    const aliasPub = await pub.publishChannel({
      type: 'announce',
      id: 'imdb:tt0099999',
      title: 'Shared Core Alias',
      size: p1.size,
      sha256: p1.sha256,
      blobs: p1.blobs,
      blob: p1.blob
    })
    const origEntry1 = (await pub.search('imdb:tt0111161'))[0]
    await pub.remove(origEntry1.key)
    assert.equal(
      pub.status().blobBytes,
      v1Bytes.byteLength + v2Bytes.byteLength,
      'shared per-video core preserved while alias entry still references it'
    )
    const aliasStreamed = Buffer.from(await (await fetch(aliasPub.streamUrl)).arrayBuffer())
    assert.equal(
      sha256(aliasStreamed),
      sha256(v1Bytes),
      'alias entry still streams intact bytes after first reference removed'
    )

    await pub.remove(aliasPub.key)
    assert.equal(
      pub.status().blobBytes,
      v2Bytes.byteLength,
      'final reference removal purges dedicated per-video core from blobBytes'
    )
    assert.equal(
      pub.seedableCores().some((c) => c.key === p1.blobs),
      false,
      'purged per-video core removed from seedableCores()'
    )

    const legacySlotCore = pub.store.get({ name: 'blobs' })
    await legacySlotCore.ready()
    const varBlobId = await new Hyperblobs(legacySlotCore, { blockSize: 64 * 1024 }).put(
      legacyVarBytes
    )
    const uniBlobId = await new Hyperblobs(legacySlotCore, { blockSize: 512 * 1024 }).put(
      legacySharedUniformBytes
    )
    const slot0Key = b4a.toString(legacySlotCore.key, 'hex')
    await legacySlotCore.close()

    const legacyOp1 = {
      type: 'announce',
      id: 'imdb:tt0088763',
      title: 'Legacy Var Back To Future',
      size: legacyVarBytes.byteLength,
      sha256: sha256(legacyVarBytes),
      blobs: slot0Key,
      blob: varBlobId
    }
    const legacyOp1Dup = {
      type: 'announce',
      id: 'imdb:tt0088764',
      title: 'Legacy Var Dup Cut',
      size: legacyVarBytes.byteLength,
      sha256: sha256(legacyVarBytes),
      blobs: slot0Key,
      blob: varBlobId
    }
    const legacyOp2 = {
      type: 'announce',
      id: 'imdb:tt0133093',
      title: 'Shared Slot Uniform Matrix',
      size: legacySharedUniformBytes.byteLength,
      sha256: sha256(legacySharedUniformBytes),
      blobs: slot0Key,
      blob: uniBlobId
    }
    for (const op of [legacyOp1, legacyOp1Dup, legacyOp2]) {
      await pub.append(op)
      await pub.publishChannel(op)
    }
    const fakeJobs = JSON.parse(readFileSync(jobsFile, 'utf8'))
    fakeJobs.push({
      jobId: '00000000-0000-4000-8000-000000000099',
      id: legacyOp2.id,
      title: legacyOp2.title,
      status: 'done',
      size: legacyOp2.size,
      sha256: legacyOp2.sha256,
      announce: legacyOp2
    })
    writeFileSync(jobsFile, JSON.stringify(fakeJobs))
    acq = createAcquirer(pub, jobsFile, { defaultChannel: true })

    const hrSmall = await startCappedHiveRelay({
      bootstrap: testnet.bootstrap,
      availableBytes: 2 * 1024 * 1024 * 1024
    })
    cleanups.push(() => hrSmall.close())

    const mirror = await createMirrorHost({
      node: pub,
      storage: pubDir,
      acquirer: acq,
      rechunk: false,
      hiverelay: { discover: true, replicas: 1 },
      pollIntervalMs: 0
    })
    let mirrorOpen = true
    cleanups.push(async () => {
      if (mirrorOpen) await mirror.close()
    })

    const origCompact = pub.store.storage?.compact
    let compactCalledDuringRechunk = false
    if (pub.store.storage && typeof origCompact === 'function') {
      pub.store.storage.compact = async () => {
        compactCalledDuringRechunk = true
        throw new Error('blob-rechunk must not block on DB-wide RocksDB compaction')
      }
    }
    const heldAbort = new AbortController()
    const unseededRangeUrl = pub.blobServer.getLink(randomBytes(32), {
      blob: { blockOffset: 0, blockLength: 4, byteOffset: 0, byteLength: 2097152 }
    })
    let heldSettled = false
    const heldFetch = fetch(unseededRangeUrl, {
      headers: { Range: 'bytes=0-524287' },
      signal: heldAbort.signal
    }).then(
      () => {
        heldSettled = true
      },
      () => {
        heldSettled = true
      }
    )
    await until(
      () => pub.blobServer.connections.size >= 1,
      5000,
      'Range request reached the blob server'
    )
    let mig
    try {
      mig = await mirror.run('blob-rechunk', { foreground: true })
      assert.equal(heldSettled, false, 'Range request stayed open throughout foreground rechunk')
    } finally {
      heldAbort.abort()
      await heldFetch
      if (pub.store.storage && typeof origCompact === 'function')
        pub.store.storage.compact = origCompact
    }
    assert.equal(
      compactCalledDuringRechunk,
      false,
      'blob-rechunk returned immediately without waiting on DB-wide compaction'
    )
    assert.equal(
      mig.total,
      2,
      'queued both shared-slot spans (variable-block AND shared uniform-block)'
    )
    assert.equal(mig.migrated, 2)

    const postMig = await pub.search()
    const m1 = parseUri(postMig.find((e) => e.id === 'imdb:tt0088763').magnetUrl).entry
    const m1Dup = parseUri(postMig.find((e) => e.id === 'imdb:tt0088764').magnetUrl).entry
    const m2 = parseUri(postMig.find((e) => e.id === 'imdb:tt0133093').magnetUrl).entry
    assert.notEqual(m1.blobs, slot0Key, 'variable-block entry split out of shared slot 0')
    assert.equal(
      m1.blob.blockLength,
      Math.ceil(legacyVarBytes.byteLength / 524288),
      'migrated legacy entry uses exact 512 KiB piece count'
    )
    assert.equal(
      m2.blob.blockLength,
      Math.ceil(legacySharedUniformBytes.byteLength / 524288),
      'migrated uniform entry uses exact 512 KiB piece count'
    )
    assert.notEqual(
      m2.blobs,
      slot0Key,
      'uniform shared-slot entry split out of shared slot 0 into its own core'
    )
    assert.notEqual(m1.blobs, m2.blobs, 'different videos received distinct per-video cores')
    assert.equal(
      m1.blobs,
      m1Dup.blobs,
      'identical sha256:size entries deduplicated onto one per-video core'
    )
    assert.equal(m1.blob.blockOffset, 0)
    assert.equal(m2.blob.blockOffset, 0)

    const repointedJobs = JSON.parse(readFileSync(jobsFile, 'utf8'))
    assert.equal(
      repointedJobs.find((j) => j.id === 'imdb:tt0133093')?.announce?.blobs,
      m2.blobs,
      'jobs.json announce repointed to dedicated per-video core'
    )

    const extraClips = []
    for (let i = 1; i <= 68; i++) {
      const clipBuf = randomBytes(4096 + i)
      const id = `clip:batchvideo${String(i).padStart(3, '0')}`
      const cp = await pub.publishChannel(
        { id, title: `Paginated Clip ${i}` },
        Readable.from([clipBuf])
      )
      extraClips.push({ id, raw: clipBuf, blobs: cp.blobs })
    }
    assert.equal(
      pub.seedableCores().length,
      74,
      'catalog exposes all 74 cores (1 channel + 2 fast-forward views + 71 per-video cores > 64)'
    )
    const lastClip = extraClips[extraClips.length - 1]

    const expectedCores = [
      pub.status().channel,
      p2.blobs,
      m1.blobs,
      m2.blobs,
      ...extraClips.map((x) => x.blobs)
    ]
    assert.equal(new Set(expectedCores).size, 72, 'all 72 expected cores are strictly distinct')
    await until(
      async () => {
        await mirror.run('hiverelay-seed')
        return hrSmall.hasAllBlocks(expectedCores)
      },
      120_000,
      'HiveRelay downloading all 72 paginated per-video cores'
    )
    assert.ok(
      hrSmall.maxBurstSeen <= 20,
      `paced P2P requests stayed under 20-msg burst cap (saw ${hrSmall.maxBurstSeen})`
    )

    await mirror.close()
    mirrorOpen = false
    await pub.close()
    pubOpen = false

    const offViewer = await createNode({
      storage: tmp('off-viewer'),
      bootstrap: testnet.bootstrap,
      sources: [{ key: expectedCores[0], kind: 'channel', alias: 'Offline HiveRelay Feed' }]
    })
    cleanups.push(() => offViewer.close())

    await until(
      async () => (await offViewer.search()).length === 72,
      90_000,
      'offline viewer channel sync of all 72 entries from HiveRelay'
    )
    for (const [id, raw] of [
      ['imdb:tt0068646', v2Bytes],
      ['imdb:tt0088763', legacyVarBytes],
      ['imdb:tt0088764', legacyVarBytes],
      ['imdb:tt0133093', legacySharedUniformBytes],
      [lastClip.id, lastClip.raw]
    ]) {
      const [hit] = await offViewer.search(id)
      const got = Buffer.from(await (await fetch(hit.streamUrl)).arrayBuffer())
      assert.equal(
        sha256(got),
        sha256(raw),
        `offline viewer verified exact bytes for ${id} (including >64th paginated core) from HiveRelay`
      )
    }
    writeE2eArtifact('per-video-blobs-result.json', {
      test: 'per-video-blobs e2e',
      at: new Date().toISOString(),
      distinctCoresVerified: true,
      sharedReferencePurgeGuardVerified: true,
      finalReferencePurgeVerified: true,
      legacySlotSplitMigrated: mig.migrated,
      offlineHiveRelaySeededCores: expectedCores.length,
      maxBurstSeen: hrSmall.maxBurstSeen,
      offlineSha256Verified: true
    })
  }
)
