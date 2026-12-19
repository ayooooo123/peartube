// A relay's own viewers come first: its backfill shares the disk and uplink with every block it serves. Before, only a
// source relay's `peartube/bulk-busy` claim held p2p-replicate, so a replica kept copying while its own viewers stalled.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  'replica backfill requests nothing while the replica serves a viewer, stays off when switched off, then resumes',
  {
    timeout: 180_000
  },
  async (t) => {
    const testnet = await createTestnet(3)
    const dirs = []
    const tmp = (label) => {
      const dir = mkdtempSync(join(tmpdir(), `peartube-own-viewers-${label}-`))
      dirs.push(dir)
      return dir
    }
    const nodes = []
    const mirrors = []
    t.after(async () => {
      for (const m of mirrors) await m.close().catch(() => {})
      for (const n of nodes) await n.close().catch(() => {})
      await testnet.destroy()
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    })

    const seeder = await createNode({ storage: tmp('seeder'), bootstrap: testnet.bootstrap })
    nodes.push(seeder)
    const watchBytes = randomBytes(4 * 1024 * 1024)
    const watchEntry = await seeder.publish(
      { id: 'imdb:tt0000103', title: 'Watched here' },
      Readable.from([watchBytes])
    )
    const backEntry = await seeder.publish(
      { id: 'imdb:tt0000104', title: 'Backfilled here' },
      Readable.from([randomBytes(128 * 1024 * 1024)])
    )
    const backStart = backEntry.blob.blockOffset
    const backEnd = backStart + backEntry.blob.blockLength
    // A gap in the first backfill window: that window can never finish, so a window left open keeps requesting blocks.
    await (await seeder.blobCore(backEntry.blobs)).clear(backStart + 4, backStart + 8)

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
    // The watched film is local, so the viewer needs nothing from the seeder.
    const url = replica.streamUrl(watchEntry)
    const whole = Buffer.from(await (await fetch(url)).arrayBuffer())
    assert.equal(
      sha256(whole),
      sha256(watchBytes),
      'premise: the watched film is local on the replica'
    )

    // Every backfill window the replica opens, and every backfill block it stores.
    const backCore = await replica.blobCore(backEntry.blobs)
    const windows = []
    const download = backCore.download.bind(backCore)
    backCore.download = (opts) => {
      const range = download(opts)
      if (opts?.linear && opts.start >= backStart && opts.start < backEnd) {
        const win = { at: Date.now(), requesting: true }
        windows.push(win)
        const destroy = range.destroy.bind(range)
        range.destroy = () => {
          win.requesting = false
          return destroy()
        }
        range.done().then(
          () => (win.requesting = false),
          () => (win.requesting = false)
        )
      }
      return range
    }
    const stored = []
    backCore.on('download', (index) => {
      if (index >= backStart && index < backEnd) stored.push(Date.now())
    })
    const requesting = () => windows.some((w) => w.requesting)
    const openedSince = (at) => windows.filter((w) => w.at >= at).length
    const storedSince = (at) => stored.filter((s) => s >= at).length

    // 2 Mbps paces the next 16 MiB window more than a minute out, so the open window waits on the pacer meanwhile.
    const replicaMirror = await createMirrorHost({
      node: replica,
      storage: replicaDir,
      replicate: true,
      replicateMinFreeBytes: 0,
      replicateMbps: 2,
      replicateStallMs: 120_000
    })
    mirrors.push(replicaMirror)
    const info = () => replicaMirror.list().find((p) => p.name === 'p2p-replicate') || {}
    replicaMirror.run('p2p-replicate').catch(() => {})
    await until(
      async () => requesting() && (await backCore.count(backStart, backStart + 4)) === 4,
      60_000,
      'the first backfill window reached the gap'
    )

    // The replica's own HTTP viewer: 1 MiB Range requests every 250 ms.
    let viewing = true
    const ranges = []
    const viewed = (async () => {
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
    await sleep(1000)
    const watchFrom = Date.now()
    let requestingWhileWatched = 0
    for (let i = 0; i < 16; i++) {
      if (requesting()) requestingWhileWatched++
      await sleep(250)
    }
    const openedWhileWatched = openedSince(watchFrom)
    const storedWhileWatched = storedSince(watchFrom)
    const waitingForViewers = info().waitingForViewers

    // Switched off while it waits for the viewer: ending the viewing must not start it again.
    replicaMirror.configure({ replicate: false, replicateMbps: 0 })
    const offAt = Date.now()
    await sleep(1000)
    viewing = false
    await viewed
    await sleep(6000)
    const openedWhileOff = openedSince(offAt)
    const storedWhileOff = storedSince(offAt)

    const onAt = Date.now()
    replicaMirror.configure({ replicate: true })
    await until(() => storedSince(onAt) > 0, 60_000, 'backfill resumed').catch(() => {})
    const storedAfterOn = storedSince(onAt)

    assert.ok(
      ranges.length >= 15 && ranges.every(Boolean),
      `the viewer got exact bytes (${ranges.length} ranges)`
    )
    assert.equal(waitingForViewers, true, 'p2p-replicate reports it is waiting for viewers')
    assert.equal(
      requestingWhileWatched,
      0,
      'no backfill window keeps requesting blocks while the replica serves a viewer'
    )
    assert.equal(
      openedWhileWatched,
      0,
      'no backfill window opens while the replica serves a viewer'
    )
    assert.equal(
      storedWhileWatched,
      0,
      'no backfill block arrives while the replica serves a viewer'
    )
    assert.equal(openedWhileOff, 0, 'switched-off backfill opens no window when the viewer leaves')
    assert.equal(storedWhileOff, 0, 'switched-off backfill stores no block')
    assert.ok(storedAfterOn > 0, 'backfill resumes once switched on again')
  }
)
