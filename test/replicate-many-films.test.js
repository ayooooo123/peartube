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
import { readLocalBlob as readLocal, runReplicatePass, sha256 } from './helpers/p2p.mjs'
import { writeE2eArtifact } from './helpers/relay.mjs'

const FILMS = 25
const STALL_MS = 45_000
const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-replicate-${label}-`))

test(
  'a relay copies every film of a library with more than 24 cores, past a title that no peer holds',
  { timeout: 480_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    let seeder
    let follower
    let mirror
    t.after(async () => {
      await Promise.allSettled([mirror?.close(), follower?.close(), seeder?.close()])
      await testnet.destroy()
    })

    seeder = await createNode({ storage: tmp('seeder'), bootstrap: testnet.bootstrap })
    const films = []
    for (let i = 1; i <= FILMS; i++) {
      const number = String(i).padStart(2, '0')
      const bytes = randomBytes(2048 + i)
      const op = await seeder.publish(
        { id: `imdb:tt00010${number}`, title: `Film ${number}` },
        Readable.from([bytes])
      )
      films.push({ op, bytes })
    }
    assert.equal(
      new Set(films.map(({ op }) => op.blobs)).size,
      FILMS,
      'premise: each film has a distinct core'
    )
    assert.ok(
      films.every(({ op }) => op.blob.blockOffset === 0),
      'premise: each film starts at block zero'
    )
    assert.deepEqual(
      (await readLocal(seeder, films[0].op)).bytes,
      films[0].bytes,
      'premise: the local reader returns what publish stored'
    )

    const deadKey = '00000000' + randomBytes(28).toString('hex')
    assert.ok(
      films.every(({ op }) => deadKey < op.blobs),
      'premise: the title that nobody holds has the smallest core key, so the pass tries it first'
    )
    await seeder.publishChannel({
      id: 'imdb:tt0001099',
      title: 'Listed, held by nobody',
      blobs: deadKey,
      blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 4096 },
      size: 4096,
      sha256: sha256(randomBytes(32))
    })

    const followerDir = tmp('follower')
    follower = await createNode({
      storage: followerDir,
      bootstrap: testnet.bootstrap,
      tracker: seeder.status().tracker
    })
    const ids = [...films.map(({ op }) => op.id), 'imdb:tt0001099']
    await until(
      async () => {
        const listed = new Set((await follower.search()).map((item) => item.id))
        return ids.every((id) => listed.has(id))
      },
      120_000,
      'the follower to list all titles'
    )

    const handed = new Map()
    const blobCore = follower.blobCore
    follower.blobCore = async (hex) => {
      const sessions = handed.get(hex) || []
      handed.set(hex, sessions)
      try {
        const core = await blobCore(hex)
        sessions.push(core)
        return core
      } catch (err) {
        sessions.push({ closed: true, openError: err.message })
        throw err
      }
    }

    const pass = await runReplicatePass(follower, followerDir, {
      stallMs: STALL_MS,
      totalEntries: FILMS + 1
    })
    mirror = pass.mirror
    const { report, passMs } = pass
    const closedSessions = new Map(
      films.map(({ op }) => [op.blobs, (handed.get(op.blobs) || []).some((c) => c.closed)])
    )

    await seeder.close()
    const problems = []
    for (const { op, bytes } of films) {
      const local = await readLocal(follower, op)
      const prefix = `${op.id} (core ${op.blobs.slice(0, 8)})`
      if (local.bytes === null) {
        problems.push(
          `${prefix}: block ${local.missingBlock} is not stored locally; the session that the pass used on this core was closed: ${closedSessions.get(op.blobs)}`
        )
      } else if (!local.bytes.equals(bytes)) {
        problems.push(`${prefix}: the local bytes differ from the published bytes`)
      }
    }
    writeE2eArtifact('replicate-many-films-result.json', {
      ok: problems.length === 0,
      films: FILMS,
      listedTitles: FILMS + 1,
      stallMs: STALL_MS,
      passMs,
      report: {
        totalEntries: report.totalEntries,
        replicatedEntries: report.replicatedEntries,
        replicatedBytes: report.replicatedBytes,
        targetBytes: report.targetBytes,
        skippedUnavailable: report.skippedUnavailable
      },
      sessionsClosedBeforePassEnd: [...closedSessions.values()].filter(Boolean).length,
      problems
    })

    assert.equal(
      problems.length,
      0,
      `${problems.length} of ${FILMS} films are not whole on the follower's disk after the pass ended and the seeder closed:\n${problems.join('\n')}\npass report: ${JSON.stringify(report)}`
    )
    assert.equal(
      report.skippedUnavailable,
      1,
      'premise: the pass waited for the one title that no peer holds'
    )
    assert.equal(report.replicatedEntries, FILMS, 'the pass reports every film it copied')
    assert.ok(
      passMs >= STALL_MS,
      'premise: the pass lasted longer than Hypercore keeps the peer of a closed core'
    )
  }
)
