// Removed media on a multi-writer channel: the purge waits while a co-writer could still announce the core,
// survives a restart in deferred-purge.json, and finishes once no other writer, saved copy or live entry needs it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const VIDEO_BYTES = 2 * 1024 * 1024

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

// Apparent bytes of the Corestore database: the figure that shrinks when RocksDB drops a purged core.
function dbBytes(storage) {
  let total = 0
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name)
      if (d.isDirectory()) walk(p)
      else if (d.isFile()) total += statSync(p).size
    }
  }
  walk(join(storage, 'corestore', 'db'))
  return total
}

function ledger(storage) {
  const file = join(storage, 'deferred-purge.json')
  return existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, 'utf8'))) : []
}

// Only for cores the test expects on disk: opening a purged key would create state the test did not intend.
async function assertWhole(node, hex, label) {
  const session = node.openStoreSession()
  try {
    const core = session.get({
      key: Buffer.from(hex, 'hex'),
      active: false,
      createIfMissing: false
    })
    await core.ready()
    assert.ok(core.length > 0, `${label}: core has blocks`)
    assert.equal(await core.count(0, core.length), core.length, `${label}: every block on disk`)
    await core.close()
  } finally {
    await session.close()
  }
}

async function blockers(node) {
  return (await node.storageBreakdown()).deferredPurges.map((d) => d.blocker)
}

async function publishAndRemove(node, id, title) {
  const video = await node.publish({ id, title }, Readable.from([randomBytes(VIDEO_BYTES)]))
  const [entry] = await node.search(id)
  assert.ok(entry, `published ${id}`)
  await node.remove(entry.key)
  return video
}

test(
  'removed media on a multi-writer channel survives restart in a ledger and is purged once the last co-writer is revoked',
  { timeout: 150_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-mw-reclaim-'))
    const testnet = await createTestnet(3)
    const nodes = new Set()
    const open = async (name) => {
      const node = await createNode({ storage: join(temp, name), bootstrap: testnet.bootstrap })
      nodes.add(node)
      return node
    }
    const closeNode = async (node) => {
      nodes.delete(node)
      await node.close()
    }
    t.after(async () => {
      for (const node of nodes) await node.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    // Control: a sole writer purges at remove and records nothing.
    const soloDir = join(temp, 'solo')
    const solo = await open('solo')
    const soloBefore = dbBytes(soloDir)
    await publishAndRemove(solo, 'imdb:tt9920001', 'Solo Removed')
    assert.ok(
      dbBytes(soloDir) <= soloBefore + VIDEO_BYTES * 0.1,
      'sole-writer remove frees the media at once'
    )
    assert.deepEqual(ledger(soloDir), [], 'sole-writer remove defers nothing')
    await closeNode(solo)

    const aDir = join(temp, 'a')
    let a = await open('a')
    const co = await open('co')
    const coWriter = co.status().writer
    await a.grantWriter(coWriter, { role: 'writer', alias: 'co-writer' })
    const removed = await publishAndRemove(a, 'imdb:tt9920002', 'Removed')
    const saved = await publishAndRemove(a, 'imdb:tt9920003', 'Removed Then Kept')

    assert.deepEqual(
      ledger(aDir).sort(),
      [removed.blobs, saved.blobs].sort(),
      'a granted co-writer defers both purges into the ledger'
    )
    await assertWhole(a, removed.blobs, 'deferred core before restart')
    await assertWhole(a, saved.blobs, 'second deferred core before restart')

    // After a restart nothing announces these cores; before the ledger, Clear Cache skipped them for good.
    await closeNode(a)
    a = await open('a')
    // The boot pass retries on its own and names the blocker; it is spent before the revoke below.
    await until(
      async () => (await blockers(a)).join() === 'remote-writers,remote-writers',
      30_000,
      'boot retry records the remote-writer blocker'
    )
    await a.clearCache(null)
    await assertWhole(a, removed.blobs, 'co-writer still granted after restart')
    await assertWhole(a, saved.blobs, 'co-writer still granted after restart (second core)')
    assert.deepEqual(
      await blockers(a),
      ['remote-writers', 'remote-writers'],
      'Inspect Storage names the blocker'
    )

    // Revoking the last co-writer retries on its own; a saved copy still holds its core. The ledger drops a core
    // only after its purge; the space returns at the next full compaction (Clear Cache below).
    await a.keepCopy(saved.blobs, true)
    const beforeRevoke = dbBytes(aDir)
    await a.revokeWriter(coWriter)
    await until(
      async () => ledger(aDir).length === 1 && (await blockers(a))[0] === 'saved',
      45_000,
      'revoke retry purges the unsaved core and keeps the saved one'
    )
    assert.deepEqual(ledger(aDir), [saved.blobs])
    await assertWhole(a, saved.blobs, 'saved copy survives the revoke retry')

    // Once the copy is no longer saved, Clear Cache finishes the purge and frees both cores.
    await a.keepCopy(saved.blobs, false)
    await a.clearCache(null)
    assert.deepEqual(ledger(aDir), [], 'ledger empties once every deferred core is gone')
    assert.deepEqual(await blockers(a), [])
    const freed = beforeRevoke - dbBytes(aDir)
    assert.ok(freed >= 2 * VIDEO_BYTES * 0.9, `both removed cores leave the disk (freed ${freed})`)
  }
)

test(
  'a granted co-writer can announce a removed core again, so the purge waits and the live entry keeps the core',
  { timeout: 150_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-mw-reannounce-'))
    const aDir = join(temp, 'a')
    const testnet = await createTestnet(3)
    const masterSeed = randomBytes(32).toString('hex')
    const a = await createNode({ storage: aDir, bootstrap: testnet.bootstrap, masterSeed })
    const tracker = (await a.identity()).channel
    const b = await createNode({
      storage: join(temp, 'b'),
      bootstrap: testnet.bootstrap,
      tracker,
      masterSeed,
      join: true
    })
    t.after(async () => {
      await b.close().catch(() => {})
      await a.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    await a.grantWriter(b.status().writer, { role: 'owner', alias: 'Phone B', indexer: true })
    await b.claimWithSeed(masterSeed, { alias: 'Phone B' })
    await until(() => b.channel.writable, 45_000, 'device B becomes a writer of the shared channel')

    const id = 'imdb:tt9920004'
    const video = await publishAndRemove(a, id, 'Shared Then Removed')
    await a.clearCache(null)
    assert.deepEqual(ledger(aDir), [video.blobs], 'removal with a co-writer defers the purge')
    assert.deepEqual(await blockers(a), ['remote-writers'])

    // B announces the removed core after A's remove. A write B made earlier that reaches A late looks the same:
    // Autobee can order it before the remove, so A cannot tell when the last reference has arrived.
    await b.publishChannel({
      type: 'announce',
      id,
      title: 'Announced Again By B',
      size: video.size,
      sha256: video.sha256,
      blobs: video.blobs,
      blob: video.blob
    })
    await until(async () => (await a.search(id)).length === 1, 45_000, 'A applies B announce')

    await a.clearCache(null)
    assert.deepEqual(ledger(aDir), [], 'a live entry retires the deferral instead of purging')
    await assertWhole(a, video.blobs, 'core stays whole while B entry references it')
  }
)

test(
  'an unreadable ledger at boot purges nothing, even after the last co-writer is revoked',
  { timeout: 150_000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'peartube-mw-unreadable-'))
    const aDir = join(temp, 'a')
    const testnet = await createTestnet(3)
    const nodes = new Set()
    const open = async (dir) => {
      const node = await createNode({ storage: dir, bootstrap: testnet.bootstrap })
      nodes.add(node)
      return node
    }
    t.after(async () => {
      for (const node of nodes) await node.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(temp, { recursive: true, force: true })
    })

    let a = await open(aDir)
    const co = await open(join(temp, 'co'))
    const coWriter = co.status().writer
    await a.grantWriter(coWriter, { role: 'writer', alias: 'co-writer' })
    const video = await publishAndRemove(a, 'imdb:tt9920005', 'Removed Before Damage')
    assert.deepEqual(ledger(aDir), [video.blobs])

    nodes.delete(a)
    await a.close()
    writeFileSync(join(aDir, 'deferred-purge.json'), '{"damaged')
    a = await open(aDir)

    const report = await a.storageBreakdown()
    assert.equal(
      report.deferredPurgeLedgerReadable,
      false,
      'Inspect Storage flags the unreadable ledger'
    )
    assert.deepEqual(report.deferredPurges, [])
    // A removal in this session still defers in memory, but the damaged file is never written over.
    const later = await publishAndRemove(a, 'imdb:tt9920006', 'Removed After Damage')
    assert.deepEqual(
      (await a.storageBreakdown()).deferredPurges.map((d) => [d.key, d.blocker]),
      [[later.blobs.slice(0, 12), 'remote-writers']]
    )
    assert.equal(existsSync(join(aDir, 'deferred-purge.json')), false)
    await a.revokeWriter(coWriter)
    await a.clearCache(null)
    await assertWhole(a, video.blobs, 'a core the ledger can no longer name stays on disk')
    assert.equal(
      existsSync(join(aDir, 'deferred-purge.json')),
      false,
      'no new ledger replaces the damaged one'
    )
  }
)
