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

async function cluster(t) {
  const testnet = await createTestnet(3)
  const dirs = []
  const nodes = []
  const mirrors = []
  t.after(async () => {
    for (const m of mirrors) await m.close().catch(() => {})
    for (const n of nodes) await n.close().catch(() => {})
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  const tmp = (label) => {
    const dir = mkdtempSync(join(tmpdir(), `peartube-own-viewers-${label}-`))
    dirs.push(dir)
    return dir
  }
  const open = async (label, opts = {}) => {
    const storage = tmp(label)
    const node = await createNode({ storage, bootstrap: testnet.bootstrap, ...opts })
    nodes.push(node)
    return { node, storage }
  }
  const mirror = async (opts) => {
    const host = await createMirrorHost({ replicate: true, replicateMinFreeBytes: 0, ...opts })
    mirrors.push(host)
    return {
      host,
      info: () => host.list().find((p) => p.name === 'p2p-replicate') || {}
    }
  }
  return { open, mirror }
}

// Every linear window the replica opens on `[start, end)`, and every block of it the replica stores.
function watchWindows(core, start, end) {
  const windows = []
  const download = core.download.bind(core)
  core.download = (opts) => {
    const range = download(opts)
    if (opts?.linear && opts.start >= start && opts.start < end) {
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
  core.on('download', (index) => {
    if (index >= start && index < end) stored.push(Date.now())
  })
  return {
    windows,
    requesting: () => windows.some((w) => w.requesting),
    openedSince: (at) => windows.filter((w) => w.at >= at).length,
    storedSince: (at) => stored.filter((s) => s >= at).length
  }
}

// A seeder with a film the replica already holds and a 128 MiB title it backfills, and a replica whose first
// backfill window sits on a gap the seeder cannot serve: a window left open keeps requesting blocks.
async function replicaBackfilling(
  t,
  { watchMiB = 4, mirrorNode = (replica) => replica, replicateMbps }
) {
  const { open, mirror } = await cluster(t)
  const { node: seeder } = await open('seeder')
  const watchBytes = randomBytes(watchMiB * 1024 * 1024)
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
  await (await seeder.blobCore(backEntry.blobs)).clear(backStart + 4, backStart + 32)

  const { node: replica, storage } = await open('replica', { tracker: seeder.status().tracker })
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

  const backCore = await replica.blobCore(backEntry.blobs)
  const backfill = watchWindows(backCore, backStart, backEnd)
  const { host, info } = await mirror({
    node: mirrorNode(replica),
    storage,
    replicateMbps,
    replicateStallMs: 120_000
  })
  host.run('p2p-replicate').catch(() => {})
  await until(
    async () => backfill.requesting() && (await backCore.count(backStart, backStart + 4)) === 4,
    60_000,
    'the first backfill window reached the gap'
  )
  return { seeder, replica, watchEntry, watchBytes, url, host, info, ...backfill }
}

// Samples backfill for 10 s, from 1 s after the viewer started.
async function backfillWhileWatched(rig) {
  await sleep(1000)
  const from = Date.now()
  let requesting = 0
  let waiting = 0
  for (let i = 0; i < 40; i++) {
    if (rig.requesting()) requesting++
    if (rig.info().waitingForViewers) waiting++
    await sleep(250)
  }
  return {
    requesting,
    waiting,
    opened: rig.openedSince(from),
    stored: rig.storedSince(from)
  }
}

function assertPaused(seen) {
  assert.equal(
    seen.requesting,
    0,
    'no backfill window requests blocks while the replica serves a viewer'
  )
  assert.equal(seen.opened, 0, 'no backfill window opens while the replica serves a viewer')
  assert.equal(seen.stored, 0, 'no backfill block arrives while the replica serves a viewer')
  assert.equal(seen.waiting, 40, 'p2p-replicate reports it is waiting for viewers throughout')
}

test(
  'replica backfill requests nothing while the replica serves a viewer, stays off when switched off, then resumes',
  {
    timeout: 180_000
  },
  async (t) => {
    // 2 Mbps paces the next 16 MiB window more than a minute out, so the open window waits on the pacer meanwhile.
    const rig = await replicaBackfilling(t, { replicateMbps: 2 })
    const { url, watchBytes, host, info, openedSince, storedSince } = rig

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
      if (rig.requesting()) requestingWhileWatched++
      await sleep(250)
    }
    const openedWhileWatched = openedSince(watchFrom)
    const storedWhileWatched = storedSince(watchFrom)
    const waitingForViewers = info().waitingForViewers

    // Switched off while it waits for the viewer: ending the viewing must not start it again.
    host.configure({ replicate: false, replicateMbps: 0 })
    const offAt = Date.now()
    await sleep(1000)
    viewing = false
    await viewed
    await sleep(6000)
    const openedWhileOff = openedSince(offAt)
    const storedWhileOff = storedSince(offAt)

    const onAt = Date.now()
    host.configure({ replicate: true })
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

test('short playback releases unused pacing credit at 2 Mbps', { timeout: 90_000 }, async (t) => {
  const rig = await replicaBackfilling(t, { replicateMbps: 2 })
  const started = rig.windows[0].at
  await (await fetch(rig.url)).arrayBuffer()
  const paused = await until(
    () => rig.info().waitingForViewers && !rig.requesting(),
    5000,
    'viewer pause'
  ).catch(() => false)
  assert.ok(paused, 'playback pauses backfill and closes its range')
  // Only four 512 KiB blocks transferred: about 8.4 s of bandwidth, not two 67 s windows.
  const resumed = await until(() => rig.windows[1], 15_000, 'capped resume').catch(() => null)
  assert.ok(resumed, 'backfill resumes without paying for cancelled windows')
  assert.ok(resumed.at - started >= 8000, 'the four transferred blocks still count')
})

test(
  'switching off and restarting preserves only transferred bytes at 2 Mbps',
  { timeout: 90_000 },
  async (t) => {
    const rig = await replicaBackfilling(t, { replicateMbps: 2 })
    rig.host.configure({ replicate: false })
    const stopped = await until(
      () => !rig.info().replicating && !rig.requesting(),
      5000,
      'switch off'
    ).catch(() => false)
    assert.ok(stopped, 'switch-off ends the pass and closes its range')
    rig.host.configure({ replicate: true })
    const resumed = await until(() => rig.windows[1], 15_000, 'restart').catch(() => null)
    assert.ok(resumed, 'restart does not pay for the cancelled range')
    assert.ok(resumed.at - rig.windows[0].at >= 8000, 'restart still pays for transferred blocks')
  }
)

test('backfill reopens an evicted session after playback', { timeout: 90_000 }, async (t) => {
  const { open, mirror } = await cluster(t)
  const { node: seeder } = await open('seeder')
  const bytes = randomBytes(4 * 1024 * 1024)
  const entry = await seeder.publish(
    { id: 'imdb:tt0000106', title: 'Evicted' },
    Readable.from([bytes])
  )
  const { node: replica, storage } = await open('replica', { tracker: seeder.status().tracker })
  await until(async () => (await replica.search()).length > 0, 30_000, 'catalog')
  const first = await replica.blobCore(entry.blobs)
  const ranges = watchWindows(
    first,
    entry.blob.blockOffset,
    entry.blob.blockOffset + entry.blob.blockLength
  )
  const peers = seeder.peerConnections()
  for (const peer of peers) peer.pause()
  let viewing = false
  const node = Object.create(replica, { httpViewing: { value: () => viewing } })
  const { info } = await mirror({ node, storage, replicateMbps: 0 })
  try {
    await until(ranges.requesting, 10_000, 'first window')
    viewing = true
    const paused = await until(
      () => info().waitingForViewers && !ranges.requesting(),
      5000,
      'pause'
    ).catch(() => false)
    assert.ok(paused, 'playback closes the first range')
    for (let i = 0; i < 32; i++) await replica.blobCore(Buffer.alloc(32, i).toString('hex'))
    assert.ok(first.closing || first.closed, 'the session cap evicted the original core')
  } finally {
    for (const peer of peers) peer.resume()
    viewing = false
  }
  await until(() => !info().replicating, 30_000, 'resume')
  assert.equal(info().skippedUnavailable, 0)
  assert.equal(info().replicatedEntries, 1, 'the healthy source completes on a fresh session')
  const current = await replica.blobCore(entry.blobs)
  assert.equal(
    await current.count(entry.blob.blockOffset, entry.blob.blockOffset + entry.blob.blockLength),
    entry.blob.blockLength
  )
})

// Before, only the request's start counted: 6 s into one long response, backfill resumed under the playing film.
// Before, only the request's start counted: 6 s into one long response, backfill resumed under the playing film.
test(
  'one HTTP response streaming for longer than 6 s keeps replica backfill paused',
  { timeout: 180_000 },
  async (t) => {
    // Unpaced, so backfill that resumes opens its window at once.
    const rig = await replicaBackfilling(t, { watchMiB: 32, replicateMbps: 0 })
    const startedAt = Date.now()
    const res = await fetch(rig.url)
    const reader = res.body.getReader()
    let received = 0
    let reading = true
    const read = (async () => {
      while (reading) {
        const { value, done } = await reader.read()
        if (done) break
        received += value.byteLength
        await sleep(100)
      }
    })()
    const seen = await backfillWhileWatched(rig)
    const streamedMs = Date.now() - startedAt
    reading = false
    await reader.cancel()
    await read

    assert.equal(res.status, 200)
    assert.ok(
      streamedMs > 10_000 && received > 0 && received < rig.watchBytes.length,
      `premise: one response streamed for ${streamedMs} ms (${received} bytes)`
    )
    assertPaused(seen)
  }
)

// Private routing opens no busy channel; before, it switched viewer detection off along with it.
test(
  'a viewer on a private route keeps replica backfill paused',
  { timeout: 180_000 },
  async (t) => {
    const rig = await replicaBackfilling(t, {
      watchMiB: 32,
      replicateMbps: 0,
      mirrorNode: (replica) => Object.create(replica, { privateRouting: { value: true } })
    })
    // The viewer is the seeder itself: it drops the watched film and reads it back from the replica, its only holder.
    const start = rig.watchEntry.blob.blockOffset
    const end = start + rig.watchEntry.blob.blockLength
    const core = await rig.seeder.blobCore(rig.watchEntry.blobs)
    await core.clear(start, end)
    // One 512 KiB block every 250 ms or so: 16 Mbps at most, and the film outlasts the sampling.
    let viewing = true
    let served = 0
    const viewed = (async () => {
      for (let i = start; viewing && i < end; i++) {
        if (await core.get(i, { timeout: 10_000 })) served++
        await sleep(250)
      }
    })()
    await until(() => served >= 2, 30_000, 'the viewer reads from the replica')
    const seen = await backfillWhileWatched(rig)
    const servedBySampleEnd = served
    viewing = false
    await viewed

    assert.ok(
      servedBySampleEnd >= 12 && servedBySampleEnd < end - start,
      `premise: the replica kept serving its viewer (${servedBySampleEnd} of ${end - start} blocks)`
    )
    assertPaused(seen)
  }
)

// The stall clock is the source's silence. Before, the wait for the pacer to open the next window counted too, so a
// capped relay dropped a healthy source as dead whenever that wait passed the stall limit.
test('a long pacer wait does not count as a stalled source', { timeout: 180_000 }, async (t) => {
  const { open, mirror } = await cluster(t)
  const { node: seeder } = await open('seeder')
  const entry = await seeder.publish(
    { id: 'imdb:tt0000105', title: 'Paced here' },
    Readable.from([randomBytes(24 * 1024 * 1024)])
  )
  const start = entry.blob.blockOffset
  const end = start + entry.blob.blockLength
  const { node: replica, storage } = await open('replica', { tracker: seeder.status().tracker })
  await until(
    async () => (await replica.search()).length >= 1,
    60_000,
    'replica synced the tracker'
  )
  const core = await replica.blobCore(entry.blobs)
  const { windows } = watchWindows(core, start, end)

  // 8 Mbps opens the second window about 17 s after the first 16 MiB one.
  const mbps = 8
  const stallMs = 3000
  const { info } = await mirror({
    node: replica,
    storage,
    replicateMbps: mbps,
    replicateStallMs: stallMs
  })
  // The replica's window: 16 MiB of the title's blocks, as in src/mirror.js.
  const avgBlock = entry.blob.byteLength / entry.blob.blockLength
  const firstEnd = Math.min(
    end,
    start + Math.max(16, Math.min(256, Math.ceil(16777216 / avgBlock)))
  )
  await until(
    async () => (await core.count(start, firstEnd)) === firstEnd - start,
    60_000,
    'the first window arrived'
  )
  const firstDoneAt = Date.now()
  // The source stops answering 1 s before the second window's slot, and answers 1 s after it opens.
  const firstBytes = (firstEnd - start) * avgBlock
  const due = windows[0].at + firstBytes / (mbps * 125)
  await sleep(Math.max(0, due - 1000 - Date.now()))
  const conns = seeder.peerConnections()
  for (const conn of conns) conn.pause()
  await until(() => windows.length >= 2, 60_000, 'the second window opened')
  const pacedMs = windows[1].at - firstDoneAt
  await sleep(1000)
  const answered = await core.count(firstEnd, end)
  for (const conn of conns) conn.resume()
  await until(() => !info().replicating, 30_000, 'the startup pass finished')
  const result = info()

  assert.ok(pacedMs > stallMs + 1000, `premise: the pacer held the second window ${pacedMs} ms`)
  assert.equal(answered, 0, 'premise: the paused source answered nothing')
  assert.equal(
    result.skippedUnavailable,
    0,
    'a source that answers within the stall limit is not dead'
  )
  assert.equal(result.replicatedEntries, 1, 'the title replicates')
  assert.equal(await core.count(start, end), end - start, 'every block of the title is held')
})
