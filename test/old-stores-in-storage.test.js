// An app update leaves old store folders on disk. The storage totals count them under their own name, and Clear Cache
// never counts them as freed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createNode } from '../src/index.js'
import { page } from '../src/ui.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const OLD_BYTES = 6_000_000

function write(path, bytes) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, Buffer.alloc(bytes, 7))
}

// A store root as an update leaves it: the running node in `node/`, and `old` folders with a store in them.
async function start(t, old = {}) {
  const root = mkdtempSync(join(tmpdir(), 'peartube-old-stores-'))
  for (const [name, bytes] of Object.entries(old))
    write(join(root, name, 'corestore/db/1.sst'), bytes)
  const node = await createNode({ storage: join(root, 'node'), bootstrap: [] })
  t.after(async () => {
    await node.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  })
  return { root, node }
}

test('the storage total counts an old store folder under its own name', async (t) => {
  const { root, node } = await start(t, { 'trackers/default': OLD_BYTES })
  write(join(root, 'trackers/not-a-store/file'), 999)
  const { summary } = await node.storageBreakdown()
  assert.equal(summary.olderFilesBytes, OLD_BYTES)
  assert.ok(summary.totalBytes >= summary.corestoreDiskBytes + OLD_BYTES)
  assert.equal(node.status().olderFilesBytes, OLD_BYTES)
})

test('a store root without an old folder reports no older files', async (t) => {
  const { node } = await start(t)
  const { summary } = await node.storageBreakdown()
  assert.equal(summary.olderFilesBytes, 0)
  assert.equal(node.status().olderFilesBytes, 0)
})

test('a folder that the host hands to the migration is counted while it is on disk', async (t) => {
  const { root, node } = await start(t, { linked: OLD_BYTES })
  const dir = join(root, 'linked')
  assert.equal((await node.storageBreakdown()).summary.olderFilesBytes, 0, 'nothing named it yet')
  await node.reclaimLegacyStorage({ legacyDirs: [dir, join(root, 'node')] })
  // The migration opens the store, which adds small files of its own.
  assert.ok(existsSync(dir), 'a folder of no proven account stays')
  assert.ok(node.status().olderFilesBytes >= OLD_BYTES)
  rmSync(dir, { recursive: true, force: true })
  assert.equal((await node.storageBreakdown()).summary.olderFilesBytes, 0)
})

test('a status poll does not walk the old folders again', async (t) => {
  const { root, node } = await start(t, { 'trackers/default': OLD_BYTES })
  await node.storageBreakdown()
  write(join(root, 'trackers/default/later'), 1000)
  assert.equal(node.status().olderFilesBytes, OLD_BYTES)
  assert.equal((await node.storageBreakdown()).summary.olderFilesBytes, OLD_BYTES + 1000)
})

test('Clear Cache does not count the old folder as freed', async (t) => {
  const { root, node } = await start(t, { 'trackers/default': OLD_BYTES })
  const methods = createNodeMethods({
    current: async () => node,
    update: () => {},
    getPeerApi: () => null
  })
  const res = await methods.clearCache()
  assert.equal(res.clearedBytes, 0)
  assert.ok(res.reclaimedBytes < OLD_BYTES)
  assert.ok(existsSync(join(root, 'trackers/default/corestore/db/1.sst')))
  assert.equal((await node.storageBreakdown()).summary.olderFilesBytes, OLD_BYTES)
})

// The relay page's own helpers, run outside the page.
function pageHelpers() {
  const script = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .find((s) => s.includes('const saved = e =>'))
  const block = script.slice(
    script.indexOf('const saved = e =>'),
    script.indexOf('const playable = e =>')
  )
  const h = (tag, attrs, ...kids) => ({ text: kids.join('') })
  // A page from before the row existed shows no row.
  const helpers =
    "{ keptBytes, keptText, olderFilesRows: typeof olderFilesRows === 'function' ? olderFilesRows : () => [] }"
  return new Function('size', 'h', block + '\nreturn ' + helpers)((n) => n + ' B', h)
}

test('the relay page counts older files in Kept and names them in their own row', () => {
  const { keptBytes, keptText, olderFilesRows } = pageHelpers()
  const st = { cachedBytes: 100, olderFilesBytes: 40 }
  const entries = [{ size: 100, cachedBytes: 100 }]
  assert.deepEqual(keptBytes(st, entries), { total: 140, unlisted: 0 })
  assert.equal(keptText(st, entries), 'Kept 140 B')
  assert.deepEqual(
    olderFilesRows(st).map((row) => row.text),
    [
      'Older PearTube files, kept safe · 40 B',
      'From an earlier version. PearTube does not delete them.'
    ]
  )
  assert.deepEqual(olderFilesRows({ cachedBytes: 100, olderFilesBytes: 0 }), [])
  assert.deepEqual(olderFilesRows({ cachedBytes: 100 }), [])
})
