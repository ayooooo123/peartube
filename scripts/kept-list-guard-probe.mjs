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
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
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
    return {
      original,
      saved: saved.blobs,
      streamed: streamed.blobs,
      streamedBlocks,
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
    const core = node.store.get({ key: b4a.from(fixture.channel, 'hex'), writable: false })
    await core.ready()
    const length = core.length
    // A block that is not there any more: the log can no longer name every copy it once did.
    await core.clear(0, 1)
    await core.close().catch(() => {})
    return { ...fixture, original: storage, sparseBlocks: length }
  } finally {
    await node.close().catch(() => {})
  }
}

// Runs one cleanup path on a fresh copy of the fixture with one damage applied.
async function measure({ original, saved, streamed, streamedBlocks, sources }, damage, path) {
  const storage = folder('case')
  cpSync(original, storage, { recursive: true })
  damage(storage, saved)
  const node = await createNode({ storage, bootstrap: [], worklet: true, sources })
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
      control: await blocks(node, streamed),
      error
    }
  } finally {
    await node.close().catch(() => {})
  }
}

const rows = []
const fixture = await buildFixture()
for (const [name, damage] of Object.entries(CASES)) {
  for (const [pathName, path] of Object.entries(PATHS)) {
    const row = { case: name, path: pathName, ...(await measure(fixture, damage, path)) }
    row.ok = row.saved === 3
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
  row.ok = row.saved === 3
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
  row.ok = row.saved === 3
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
      path
    ))
  }
  row.ok = row.saved === 3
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
  row.ok = row.control === 0
  rows.push(row)
}
for (const dir of dirs) rmSync(dir, { recursive: true, force: true })

if (asJson) {
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
} else {
  const width = Math.max(...rows.map((r) => r.case.length))
  for (const row of rows) {
    const detail = row.error ? ` (${row.error})` : ''
    process.stdout.write(
      `${row.ok ? 'OK  ' : 'FAIL'} ${row.case.padEnd(width)} | ${row.path.padEnd(17)} | saved ${row.saved}/3 | streamed ${row.controlBefore}->${row.control}${detail}\n`
    )
  }
}
process.exitCode = rows.every((r) => r.ok) ? 0 : 1
