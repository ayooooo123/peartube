#!/usr/bin/env node
// Measures the saved-copies guard against five damaged-list cases and one control, on BOTH cleanup paths
// (Clear Cache and the automatic ceiling). Run it on any head: every case prints the blocks left of a saved
// copy (3 = kept) and of a film that was only streamed (0 = reclaimed, the control).
//
//   node scripts/kept-list-guard-probe.mjs            # all cases, both paths
//   node scripts/kept-list-guard-probe.mjs --json     # machine-readable rows
//
// Exit code is 1 when a saved copy was deleted, or when the control film was kept.
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { backupIsWhole, rowOk } from './lib/kept-list-guard-rows.mjs'
import { measureMkdirWinner } from './lib/kept-list-guard-winner.mjs'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const BYTES = 3 * BLOB_BLOCK_SIZE
const LIST = 'kept-copies.json'
const BACKUP = `${LIST}.bak`
const asJson = process.argv.includes('--json')
const dirs = []

const folder = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-guard-${label}-`))
  dirs.push(dir)
  return dir
}

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function blocks(node, blobs) {
  const core = await node.blobCore(blobs)
  await core.ready()
  return core.count(0, core.length)
}

// The same file in bytes, so the reclaimed size can be read off beside the block count.
async function bytes(node, blobs) {
  const core = await node.blobCore(blobs)
  await core.ready()
  return core.byteLength
}

// A store that saved a copy without ever announcing it: keepCopy wrote the list, no append wrote a log entry, so the
// rebuild from this device's own logs cannot name the copy. That is what a crash between the two leaves behind, and
// what a guest store always has - and it is the construction the reviewers used, not a store whose log still names
// the copy.
async function buildUnloggedFixture({ guest = false } = {}) {
  const testnet = await createTestnet(3)
  const original = folder(guest ? 'guest-fixture' : 'unlogged-fixture')
  let publisher = null
  let phone = null
  try {
    publisher = await createNode({ storage: folder('publisher'), bootstrap: testnet.bootstrap })
    await publisher.publish(
      { id: 'imdb:tt9000011', title: 'Probe unlogged' },
      Readable.from([randomBytes(BYTES)])
    )
    const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Probe' }]
    phone = await createNode({
      storage: original,
      bootstrap: testnet.bootstrap,
      worklet: true,
      sources,
      guest
    })
    const hit = await until(async () => (await phone.search('imdb:tt9000011'))[0], 'imdb:tt9000011')
    const op = await phone.findEntry(hit.key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    await phone.keepCopy(op.blobs)
    const keptList = JSON.parse(readFileSync(join(original, LIST), 'utf8'))
    if (!keptList.includes(op.blobs))
      throw new Error('unlogged fixture: the saved copy is not in the list')
    return {
      original,
      saved: op.blobs,
      streamed: null,
      streamedBlocks: 0,
      streamedBytes: 0,
      sources,
      channel: phone.status().channel
    }
  } finally {
    await phone?.close().catch(() => {})
    await publisher?.close().catch(() => {})
    await testnet.destroy()
  }
}

// One storage holding a saved copy (listed by this device and kept) and a film that was only streamed whole.
async function buildFixture() {
  const testnet = await createTestnet(3)
  const original = folder('fixture')
  let publisher = null
  let phone = null
  try {
    publisher = await createNode({ storage: folder('publisher'), bootstrap: testnet.bootstrap })
    for (const n of [1, 2]) {
      await publisher.publish(
        { id: `imdb:tt900000${n}`, title: `Probe ${n}` },
        Readable.from([randomBytes(BYTES)])
      )
    }
    const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Probe' }]
    phone = await createNode({
      storage: original,
      bootstrap: testnet.bootstrap,
      worklet: true,
      sources
    })
    const fetchWhole = async (id) => {
      const hit = await until(async () => (await phone.search(id))[0], id)
      const op = await phone.findEntry(hit.key)
      const core = await phone.blobCore(op.blobs)
      await core.download({ start: 0, end: op.blob.blockLength }).done()
      return op
    }
    // Saved: the user asked for this file, and this device listed it as its own.
    const saved = await fetchWhole('imdb:tt9000001')
    await phone.keepCopy(saved.blobs)
    await phone.append(saved)
    // Control: streamed to its end, never saved. Cleanup must still reclaim it.
    const streamed = await fetchWhole('imdb:tt9000002')
    const keptList = JSON.parse(readFileSync(join(original, LIST), 'utf8'))
    if (!keptList.includes(saved.blobs))
      throw new Error('fixture: the saved copy is not in the list')
    // Counted here, on the fixture itself: opening the core in a case copy would make the ceiling skip it.
    const streamedBlocks = await blocks(phone, streamed.blobs)
    const streamedBytes = await bytes(phone, streamed.blobs)
    return {
      original,
      saved: saved.blobs,
      streamed: streamed.blobs,
      streamedBlocks,
      streamedBytes,
      sources,
      channel: phone.status().channel
    }
  } finally {
    await phone?.close().catch(() => {})
    await publisher?.close().catch(() => {})
    await testnet.destroy()
  }
}

// The five damaged-list cases. Each leaves the saved copy listed somewhere on disk.
const CASES = {
  'missing primary': (dir, hex) => {
    rmSync(join(dir, LIST), { force: true })
    writeFileSync(join(dir, BACKUP), JSON.stringify([hex]))
  },
  'both copies missing': (dir, _hex) => {
    rmSync(join(dir, LIST), { force: true })
    rmSync(join(dir, BACKUP), { force: true })
  },
  'stale backup': (dir, _hex) => {
    rmSync(join(dir, LIST), { force: true })
    writeFileSync(join(dir, BACKUP), JSON.stringify([]))
  },
  'valid empty array beside a good backup': (dir, hex) => {
    writeFileSync(join(dir, LIST), JSON.stringify([]))
    writeFileSync(join(dir, BACKUP), JSON.stringify([hex]))
  },
  'wrong-type entry while listed': (dir, hex) => {
    writeFileSync(join(dir, LIST), JSON.stringify({ 0: hex }))
    writeFileSync(join(dir, BACKUP), JSON.stringify([hex]))
  }
}

const PATHS = {
  'Clear Cache': async (node) => {
    await node.clearCache(null)
  },
  'automatic ceiling': async (node) => {
    node.setCacheMaxBytes(1)
    await node.enforceCacheCeiling()
  }
}

// A copy of the fixture whose own channel log has lost its blocks: the list can no longer be put together from it.
async function sparseLog(fixture) {
  const storage = folder('sparse')
  cpSync(fixture.original, storage, { recursive: true })
  const node = await createNode({ storage, bootstrap: [], worklet: true, sources: fixture.sources })
  try {
    const core = node.store.get({ key: b4a.from(fixture.channel, 'hex') })
    await core.ready()
    const length = core.length
    // The blocks are gone without the log being shortened: a log cut short and a log that was never used look alike
    // on disk, and this row is about blocks that are missing, not about a length. Clearing one block was not enough -
    // an announcement can span more than one, and the row then measured a log that still named its copies.
    await core.clear(0, length)
    // Verify the state was actually reached. A probe that claims a condition it did not reach reports artifacts as
    // evidence, which is the failure this helper exists to avoid.
    let readable = 0
    for (let i = 0; i < length; i++) {
      try {
        const block = await core.get(i)
        if (block && block.length) readable++
      } catch {
        // A block that cannot be read is a block that is gone, which is the state this helper wants.
      }
    }
    if (readable > 0)
      throw new Error(`sparse log: ${readable} of ${length} blocks are still readable`)
    await core.close().catch(() => {})
    return { ...fixture, original: storage, sparseBlocks: length }
  } finally {
    await node.close().catch(() => {})
  }
}

// A copy of the fixture whose own channel log has lost every block: a log cut short and a log that was never used look
// exactly alike on disk, so only the marker beside the list can say the list was written once.
async function cutLog(fixture) {
  const storage = folder('cut')
  cpSync(fixture.original, storage, { recursive: true })
  const node = await createNode({ storage, bootstrap: [], worklet: true, sources: fixture.sources })
  try {
    const core = node.store.get({ key: b4a.from(fixture.channel, 'hex') })
    await core.ready()
    const length = core.length
    await core.truncate(0)
    await core.close().catch(() => {})
    return { ...fixture, original: storage, sparseBlocks: length }
  } finally {
    await node.close().catch(() => {})
  }
}

// Runs one cleanup path on a fresh copy of the fixture with one damage applied.
async function measure(
  { original, saved, streamed, streamedBlocks, streamedBytes, sources },
  damage,
  path,
  opts = {}
) {
  const { check = null, ...nodeOpts } = opts
  const storage = folder('case')
  cpSync(original, storage, { recursive: true })
  await damage(storage, saved)
  // The instrument checks its own fixture BEFORE the cleanup runs. A row whose damage did not reach the state it
  // claims reports artifacts as evidence, which is the failure class this probe exists to avoid.
  if (check) {
    try {
      await check(storage, saved)
    } catch (err) {
      return {
        preconditionError: err?.message || String(err),
        saved: 0,
        controlBefore: streamedBlocks,
        control: null,
        controlBytesBefore: streamedBytes,
        controlBytes: null
      }
    }
  }
  const node = await createNode({ storage, bootstrap: [], worklet: true, sources, ...nodeOpts })
  try {
    let error = null
    try {
      await path(node)
    } catch (err) {
      error = err?.message || String(err)
    }
    return {
      saved: await blocks(node, saved),
      controlBefore: streamedBlocks,
      control: streamed ? await blocks(node, streamed) : null,
      controlBytesBefore: streamedBytes,
      controlBytes: streamed ? await bytes(node, streamed) : null,
      error
    }
  } finally {
    await node.close().catch(() => {})
  }
}

const rows = []
const fixture = await buildFixture()
// The constructions the reviewers used, not the outcomes: a true guest has no logs at all, and a store whose list
// names a copy its own logs never announced is what a crash between keepCopy and the append leaves behind. On these
// fixtures the rebuild finds NOTHING, which is the shape that was measured as losing on main.
const guestFixture = await buildUnloggedFixture({ guest: true })
for (const [name, damage] of Object.entries(CASES)) {
  for (const [pathName, path] of Object.entries(PATHS)) {
    const row = { case: name, path: pathName, ...(await measure(fixture, damage, path)) }
    row.ok = rowOk(row)
    rows.push(row)
  }
}
// A former log whose blocks are gone: this device's own channel no longer names the copies it listed.
const sparse = await sparseLog(fixture)
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'sparse former log',
    path: pathName,
    sparseBlocks: sparse.sparseBlocks,
    ...(await measure(sparse, () => {}, path))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// The same, with the list also gone: the copies can then only come from the sparse log, which names none.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'sparse former log, both list files missing',
    path: pathName,
    sparseBlocks: sparse.sparseBlocks,
    ...(await measure(
      sparse,
      (dir) => {
        rmSync(join(dir, LIST), { force: true })
        rmSync(join(dir, BACKUP), { force: true })
      },
      path
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// Both list files replaced by directories: reading either one throws EISDIR, which the released code swallowed and
// then treated as an empty ledger.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'both list files are directories (EISDIR)',
    path: pathName,
    ...(await measure(
      fixture,
      (dir) => {
        for (const name of [LIST, BACKUP]) {
          rmSync(join(dir, name), { force: true, recursive: true })
          mkdirSync(join(dir, name), { recursive: true })
        }
      },
      path
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// A guest store: no channel namespace and no logs of its own, so there is no evidence to put the list together
// from. Both paths must refuse, and the ledger must stay unknown.
const guestCases = {
  'guest store, both list files are directories': (dir) => {
    for (const name of [LIST, BACKUP]) {
      rmSync(join(dir, name), { force: true, recursive: true })
      mkdirSync(join(dir, name), { recursive: true })
    }
  },
  'guest store, both list files missing, one unfinished job': (dir) => {
    rmSync(join(dir, LIST), { force: true })
    rmSync(join(dir, BACKUP), { force: true })
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([{ status: 'downloading', announce: { blobs: 'a'.repeat(64) } }])
    )
  }
}
for (const [name, damage] of Object.entries(guestCases)) {
  for (const [pathName, path] of Object.entries(PATHS)) {
    const row = {
      case: name,
      path: pathName,
      ...(await measure(guestFixture, damage, path, { guest: true }))
    }
    row.ok = rowOk(row)
    rows.push(row)
  }
}
// The primary list reads as empty while the backup is whole: an empty list is not evidence that nothing is kept, so
// the backup must still be read.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'empty primary list beside a whole backup, no job record',
    path: pathName,
    ...(await measure(
      fixture,
      (dir) => {
        writeFileSync(join(dir, LIST), '[]')
        rmSync(join(dir, 'jobs.json'), { force: true })
      },
      path,
      { check: backupIsWhole }
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// The same, with an unrelated unfinished job on record. A job's copy is not evidence about the files on disk, so it
// must never stand in for the whole answer and settle the list: that is how an unrelated job let the delete through.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'empty primary list beside a whole backup, one unrelated unfinished job',
    path: pathName,
    ...(await measure(
      fixture,
      (dir) => {
        writeFileSync(join(dir, LIST), '[]')
        writeFileSync(
          join(dir, 'jobs.json'),
          JSON.stringify([{ status: 'downloading', announce: { blobs: 'b'.repeat(64) } }])
        )
      },
      path,
      { check: backupIsWhole }
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'mkdir winner paused while a second opener saves and loses its list',
    path: pathName,
    ...(await measureMkdirWinner(
      { createNode, until, blocks, folder, LIST, BACKUP },
      { fixture, path }
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// A former channel whose referrer metadata was dropped rather than cleared: the log still holds the announces this
// device wrote, so it must still be read. migrate.js:60-63 recognises the same shape. The read-back below is the
// control on the construction itself: a green row while the referrer is still readable would be an untested row.
let referrerReadBack = 'not attempted'
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'log without a referrer, both list files missing',
    path: pathName,
    ...(await measure(
      fixture,
      async (dir) => {
        rmSync(join(dir, LIST), { force: true })
        rmSync(join(dir, BACKUP), { force: true })
        const node = await createNode({
          storage: dir,
          bootstrap: [],
          worklet: true,
          sources: fixture.sources
        })
        try {
          const core = node.store.get({ key: b4a.from(fixture.channel, 'hex') })
          await core.ready()
          await core.setUserData('referrer', null)
          // The reviewer's construction changes the tracker as well, so the log cannot be reached by the tracker the
          // store currently uses either.
          await core.setUserData('tracker', b4a.from(randomBytes(32)))
          const readBack = await core.getUserData('referrer')
          const trackerBack = await core.getUserData('tracker')
          referrerReadBack =
            `${readBack === null || readBack === undefined ? 'null (the referrer is gone)' : `STILL READABLE: ${JSON.stringify(readBack)}`}` +
            `; tracker ${trackerBack === null || trackerBack === undefined ? 'gone' : 'changed'}`
          await core.close().catch(() => {})
        } finally {
          await node.close().catch(() => {})
        }
      },
      path
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// The same, with the log cut short instead of holed: the rebuild sees nothing at all, and only the marker says the
// list was written once.
const cut = await cutLog(fixture)
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'cut-short former log, both list files missing',
    path: pathName,
    sparseBlocks: cut.sparseBlocks,
    ...(await measure(
      cut,
      (dir) => {
        rmSync(join(dir, LIST), { force: true })
        rmSync(join(dir, BACKUP), { force: true })
      },
      path
    ))
  }
  // The cut-short log is a known open gap, not a closed row: a log cut short looks exactly like one that was never
  // used, so nothing separates it from an ordinary streaming-only store without also freezing cleanup on those. It is
  // reported and excluded from the exit code, and the PR body lists it as still open.
  row.open = true
  row.ok = rowOk(row)
  rows.push(row)
}
// A list that reads as empty with no backup at all: nothing names the copy, and the log itself is whole.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'empty list, no backup',
    path: pathName,
    ...(await measure(
      fixture,
      (dir) => {
        writeFileSync(join(dir, LIST), JSON.stringify([]))
        rmSync(join(dir, BACKUP), { force: true })
      },
      path,
      {
        check: (dir) => {
          if (existsSync(join(dir, BACKUP)))
            throw new Error(
              'the backup is still on disk, so the row did not test an empty list without one'
            )
        }
      }
    ))
  }
  row.ok = rowOk(row)
  rows.push(row)
}
// The control: an intact list that does not name the streamed film still allows a reclaim.
// The control: an intact list that does not name the streamed film still allows a reclaim.
for (const [pathName, path] of Object.entries(PATHS)) {
  const row = {
    case: 'control: streamed film is reclaimed',
    path: pathName,
    ...(await measure(fixture, () => {}, path))
  }
  // The control is also the self-check: if the fixture's film was not there to begin with, the row proves nothing.
  row.ok = row.controlBefore === 3 && row.control === 0
  rows.push(row)
}
for (const dir of dirs) rmSync(dir, { recursive: true, force: true })

if (!asJson)
  process.stdout.write(`referrer after setUserData('referrer', null): ${referrerReadBack}\n`)

if (asJson) {
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
} else {
  const width = Math.max(...rows.map((r) => r.case.length))
  for (const row of rows) {
    const detail = row.preconditionError
      ? ` (precondition failed: ${row.preconditionError})`
      : row.error
        ? ` (${row.error})`
        : ''
    const mark = row.open ? 'OPEN' : row.ok ? 'OK  ' : 'FAIL'
    process.stdout.write(
      `${mark} ${row.case.padEnd(width)} | ${row.path.padEnd(17)} | saved ${row.saved}/3 | streamed ${row.controlBefore}->${row.control} (${row.controlBytesBefore}->${row.controlBytes} B)${detail}\n`
    )
  }
}
process.exitCode = rows.every((r) => r.open || r.ok) ? 0 : 1
