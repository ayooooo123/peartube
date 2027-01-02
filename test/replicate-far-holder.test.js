import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { until } from './helpers/common.mjs'
import { readLocalBlob as readLocal, runReplicatePass } from './helpers/p2p.mjs'
import { writeE2eArtifact } from './helpers/relay.mjs'

const STALL_MS = 120_000
const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-far-holder-${label}-`))
const connected = (a, b) =>
  [...a.peerConnections()].some(
    (c) => c.remotePublicKey && Buffer.from(c.remotePublicKey).toString('hex') === b.peerKey
  )

test(
  'a relay copies a followed film from a holder it shares no channel with',
  { timeout: 540_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    let holder
    let pointer
    let follower
    let mirror
    t.after(async () => {
      await Promise.allSettled([
        mirror?.close(),
        follower?.close(),
        pointer?.close(),
        holder?.close()
      ])
      await testnet.destroy()
    })

    holder = await createNode({ storage: tmp('holder'), bootstrap: testnet.bootstrap })
    const bytes = randomBytes(700 * 1024 + 13)
    const op = await holder.publish(
      { id: 'imdb:tt0002001', title: 'Held far away' },
      Readable.from([bytes])
    )
    assert.equal(op.blob.blockLength, 2, 'premise: the published film spans two blocks')
    await holder.swarm.flush()
    assert.deepEqual(
      (await readLocal(holder, op)).bytes,
      bytes,
      'premise: the local reader returns what publish stored'
    )

    pointer = await createNode({ storage: tmp('pointer'), bootstrap: testnet.bootstrap })
    await pointer.publishChannel({
      id: op.id,
      title: op.title,
      blobs: op.blobs,
      blob: op.blob,
      size: op.size,
      sha256: op.sha256
    })
    assert.match(
      pointer.status().tracker,
      /^[0-9a-f]{64}$/,
      'premise: the pointer has a tracker key'
    )

    const followerDir = tmp('follower')
    follower = await createNode({
      storage: followerDir,
      bootstrap: testnet.bootstrap,
      tracker: pointer.status().tracker
    })
    await until(
      async () => (await follower.search()).some((item) => item.id === op.id),
      120_000,
      'the follower to list the film'
    )
    await until(
      () => connected(follower, pointer),
      60_000,
      'the follower to connect to the pointer'
    )
    assert.equal(
      connected(follower, holder),
      false,
      'premise: the follower is not connected to the holder'
    )
    assert.equal(
      connected(holder, follower),
      false,
      'premise: the holder is not connected to the follower'
    )

    const pass = await runReplicatePass(follower, followerDir, {
      stallMs: STALL_MS,
      totalEntries: 1
    })
    mirror = pass.mirror
    const { report, passMs } = pass
    const reachedHolder = connected(follower, holder)

    await holder.close()
    const local = await readLocal(follower, op)
    writeE2eArtifact('replicate-far-holder-result.json', {
      ok: local.missingBlock === -1 && local.bytes !== null && local.bytes.equals(bytes),
      size: bytes.length,
      blocks: op.blob.blockLength,
      stallMs: STALL_MS,
      passMs,
      report: {
        totalEntries: report.totalEntries,
        replicatedEntries: report.replicatedEntries,
        replicatedBytes: report.replicatedBytes,
        targetBytes: report.targetBytes,
        skippedUnavailable: report.skippedUnavailable
      },
      followerReachedHolder: reachedHolder,
      missingBlock: local.missingBlock
    })

    assert.equal(
      local.missingBlock,
      -1,
      `block ${local.missingBlock} of the film is not stored on the follower's disk after the pass ended and the holder closed; the follower had a connection to the holder when the pass ended: ${reachedHolder}; pass report: ${JSON.stringify(report)}`
    )
    assert.ok(local.bytes.equals(bytes), "the follower's local bytes equal the published bytes")
    assert.equal(report.replicatedEntries, 1, 'the pass reports the film it copied')
    assert.equal(
      (await readLocal(pointer, op)).missingBlock,
      op.blob.blockOffset,
      "premise: the tracker's owner never held a byte of the film"
    )
  }
)
