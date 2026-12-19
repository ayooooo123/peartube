// A relay's own viewers come first: its backfill shares the disk and uplink with every block it serves. Before, only a
// source relay's `peartube/bulk-busy` claim held p2p-replicate, so a replica kept copying at full speed while its own
// viewers stalled.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-own-viewers-${label}-`))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const REPLICATE_MBPS = 64

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const val = await fn()
    if (val) return val
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await sleep(200)
  }
}

test(
  'replica backfill stops while the replica itself serves a viewer, then resumes',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const nodes = []
    const mirrors = []
    t.after(async () => {
      for (const m of mirrors) await m.close().catch(() => {})
      for (const n of nodes) await n.close().catch(() => {})
      await testnet.destroy()
    })

    const seeder = await createNode({ storage: tmp('seeder'), bootstrap: testnet.bootstrap })
    nodes.push(seeder)
    const watchBytes = randomBytes(4 * 1024 * 1024)
    const watchEntry = await seeder.publish(
      { id: 'imdb:tt0000103', title: 'Watched here' },
      Readable.from([watchBytes])
    )
    await seeder.publish(
      { id: 'imdb:tt0000104', title: 'Backfilled here' },
      Readable.from([randomBytes(128 * 1024 * 1024)])
    )

    const replicaDir = tmp('replica')
    const replica = await createNode({
      storage: replicaDir,
      bootstrap: testnet.bootstrap,
      tracker: seeder.status().tracker
    })
    nodes.push(replica)
    await until(
      async () => (await replica.search()).length >= 2,
      60_000,
      'replica synced the tracker'
    )
    const replicaMirror = await createMirrorHost({
      node: replica,
      storage: replicaDir,
      replicate: true,
      replicateMinFreeBytes: 0,
      replicateMbps: REPLICATE_MBPS
    })
    mirrors.push(replicaMirror)
    const info = () => replicaMirror.list().find((p) => p.name === 'p2p-replicate') || {}
    const replicated = () => info().replicatedBytes || 0
    replicaMirror.run('p2p-replicate').catch(() => {})
    await until(() => replicated() > watchBytes.length, 60_000, 'backfill started')
    const mbpsOver = async (ms) => {
      const before = replicated()
      await sleep(ms)
      return Math.round((((replicated() - before) * 8) / (ms * 1000)) * 10) / 10
    }

    // The replica's own HTTP viewer: 1 MiB Range requests every 250 ms for about 8 s.
    let viewing = true
    const ranges = []
    const viewed = (async () => {
      const url = replica.streamUrl(watchEntry)
      for (let i = 0; viewing; i++) {
        const off = (i % 4) * 1048576
        const res = await fetch(url, { headers: { Range: `bytes=${off}-${off + 1048575}` } })
        const body = Buffer.from(await res.arrayBuffer())
        ranges.push(
          res.status === 206 && sha256(body) === sha256(watchBytes.subarray(off, off + 1048576))
        )
        await sleep(250)
      }
    })()
    await sleep(1500)
    const viewingMbps = await mbpsOver(6000)
    const waitingForViewers = info().waitingForViewers
    viewing = false
    await viewed

    await sleep(4000)
    const resumedMbps = await mbpsOver(5000)

    assert.ok(
      ranges.length >= 15 && ranges.every(Boolean),
      `the viewer got exact bytes throughout (${ranges.length} ranges)`
    )
    assert.ok(
      viewingMbps <= 2,
      `backfill stops while the replica serves a viewer (${viewingMbps} Mbps)`
    )
    assert.equal(waitingForViewers, true, 'p2p-replicate reports it is waiting for viewers')
    assert.ok(resumedMbps >= 16, `backfill resumes after viewing stops (${resumedMbps} Mbps)`)
  }
)
