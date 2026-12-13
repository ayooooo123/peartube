import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function publish(node, n) {
  const bytes = randomBytes(1024 * 1024 + n)
  const op = await node.put({ id: `imdb:tt990500${n}`, title: `Film ${n}` }, Readable.from([bytes]))
  await node.append(op)
  return { op, hash: hash(bytes) }
}

async function checkOffline(node, films) {
  const rows = await node.search()
  assert.deepEqual(rows.map((r) => r.id).sort(), films.map((f) => f.op.id).sort())
  for (const { op, hash: expected } of films) {
    const row = rows.find((r) => r.id === op.id)
    assert.equal(row.cachedBytes, op.size, `cold offline bytes for ${op.id}`)
    assert.equal(row.local, true, `durable copy for ${op.id}`)
    const response = await fetch(row.streamUrl, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    assert.equal(hash(Buffer.from(await response.arrayBuffer())), expected, op.id)
  }
}

async function syncedLibrary(t, partial = false, layout = null) {
  const root = mkdtempSync(join(tmpdir(), 'pt-active-migration-'))
  const linked = join(root, 'linked')
  const other = join(root, 'default')
  const masterSeed = randomBytes(32).toString('hex')
  const owner = await createNode({ storage: linked, masterSeed, bootstrap: [] })
  const tracker = owner.status().channel
  const active = {
    storage: join(root, 'node'),
    masterSeed,
    tracker,
    join: true,
    bootstrap: [],
    worklet: true
  }
  let node
  let old
  t.after(async () => {
    await node?.close()
    await old?.close()
    await owner.close()
    rmSync(root, { recursive: true, force: true })
  })
  const film = await publish(owner, 3)
  const rest = []
  if (!partial) {
    old = await createNode({ storage: other, bootstrap: [] })
    for (const n of [1, 2, 4]) rest.push(await publish(old, n))
    await old.close()
    old = null
  }

  node = await createNode(active)
  const a = owner.store.replicate(true)
  const b = node.store.replicate(false)
  a.pipe(b).pipe(a)
  await t.waitFor(
    async () => {
      await node.channel.update()
      assert.equal((await node.search()).length, 1)
    },
    { timeout: 10000 }
  )
  await node.claimWithSeed(masterSeed)
  await t.waitFor(
    async () => {
      await node.channel.update()
      assert.ok(node.channel.writable)
    },
    { timeout: 10000 }
  )
  if (partial) {
    const core = await node.blobCore(film.op.blobs)
    await core.get(0)
    assert.equal(await core.count(0, core.length), 1)
  }
  if (layout?.whole) {
    const target = await node.blobCore(film.op.blobs)
    await target.download({ start: 0, end: film.op.blob.blockLength }).done()
    assert.ok(await target.has(0, film.op.blob.blockLength))
  }
  a.destroy()
  b.destroy()
  if (layout) {
    const { blobs, blob } = film.op
    let legacy = owner
    if (layout.replica) {
      old = await createNode({ ...active, storage: other })
      const up = owner.store.replicate(true)
      const down = old.store.replicate(false)
      up.pipe(down).pipe(up)
      await t.waitFor(async () => {
        await old.channel.update()
        assert.equal((await old.search()).length, 1)
      })
      const copy = await old.blobCore(blobs)
      await copy.download({ start: 0, end: blob.blockLength }).done()
      assert.equal(copy.writable, false)
      up.destroy()
      down.destroy()
      if (layout.replica === 'kept') await old.keepCopy(blobs)
      if (layout.replica === 'pinned') await old.pin((await old.search())[0].key)
      legacy = old
    }
    const source = await legacy.blobCore(blobs)
    if (layout.missing) await source.clear(0, layout.missing)
    assert.equal(await source.count(0, blob.blockLength), blob.blockLength - (layout.missing || 0))
    if (old) await old.close()
  }
  await owner.close()
  const [synced] = await node.search()
  const marker = join(linked, `.migrated-to-${tracker.slice(0, 16)}`)
  async function reopen(options = active) {
    await node.close()
    node = await createNode(options)
    return node
  }
  return { node, film, rest, tracker, synced, linked, other, marker, active, reopen }
}

for (const layout of [
  { name: 'complete destination', whole: true, missing: 1 },
  { name: 'complementary ranges', missing: 1 },
  { name: 'kept replica', replica: 'kept', missing: 1 },
  { name: 'pinned replica', replica: 'pinned', missing: 1 },
  { name: 'ordinary complete cache', replica: 'cache', whole: true },
  { name: 'ordinary complementary cache', replica: 'cache', missing: 1 },
  { name: 'unavailable block', missing: 2 }
]) {
  test(
    `active migration through clear and cold restart: ${layout.name}`,
    { timeout: 30000 },
    async (t) => {
      const { node, film, linked, other, synced, reopen } = await syncedLibrary(t, true, layout)
      const opts = { legacyDirs: [layout.replica ? other : linked] }
      const before = node.channel.local.length
      const result = await node.migrateLocalLibrary(opts)
      assert.equal(result.dirs[0].complete, false)
      assert.equal(node.channel.local.length, before)
      await node.clearCache(synced.key)
      const cold = await reopen()
      const [row] = await cold.search()
      const core = await cold.blobCore(film.op.blobs)
      assert.equal(core.writable, false)
      assert.equal(row.key, synced.key)
      if (layout.replica === 'cache') {
        assert.equal(result.copied, 0)
        assert.equal(row.local, false)
        assert.equal(row.pinned, false)
        assert.equal(row.cachedBytes, 0)
      } else if (layout.missing === 2) {
        assert.equal(result.copied, 0)
        assert.equal(row.local, false)
        assert.equal(await core.has(1), false)
        assert.equal(await core.has(0), true, 'do not evict the only surviving first block')
      } else {
        await checkOffline(cold, [film])
        assert.deepEqual(result.errors, [])
        assert.equal(result.copied, layout.whole ? 0 : 1)
        assert.equal(row.pinned, layout.replica === 'pinned')
        assert.equal((await cold.migrateLocalLibrary(opts)).copied, 0)
        if (row.pinned) {
          await cold.pin(row.key, false)
          assert.ok((await cold.clearCache(row.key)).clearedBytes > 0)
        }
      }
    }
  )
}

test(
  'a synced channel recovers four offline films from separate roots without playback',
  { timeout: 30000 },
  async (t) => {
    const { node, film, rest, tracker, synced, linked, other, marker, active, reopen } =
      await syncedLibrary(t)
    assert.equal(synced.cachedBytes, 0)
    writeFileSync(
      marker,
      JSON.stringify({ version: 2, to: tracker, holdsActive: true, locked: 0, copied: 0 })
    )
    const opts = { legacyDirs: [linked, other] }
    const result = await node.migrateLocalLibrary(opts)
    assert.deepEqual(result.errors, [])
    assert.equal(result.dirs[0].complete, false)
    assert.equal((await node.search()).length, 4)
    const cold = await reopen()
    await checkOffline(cold, [film, ...rest])
    assert.equal(cold.status().channel, tracker)
    assert.equal((await cold.search(film.op.id))[0].key, synced.key)
    assert.equal((await cold.findEntry(synced.key)).blobs, film.op.blobs)
    assert.equal((await cold.blobCore(film.op.blobs)).writable, false)
    const before = cold.channel.local.length
    for (const force of [false, true]) {
      const retry = await cold.migrateLocalLibrary({ ...opts, force })
      assert.deepEqual(retry.errors, [])
      assert.equal(retry.migrated, 0)
      assert.equal(retry.dirs[0].complete, false)
      assert.equal(cold.channel.local.length, before)
    }
    await checkOffline(
      await reopen({ storage: linked, masterSeed: active.masterSeed, bootstrap: [] }),
      [film]
    )
    await checkOffline(await reopen({ storage: other, bootstrap: [] }), rest)
  }
)

test(
  'clearing the cache during active recovery preserves the restored range',
  { timeout: 30000 },
  async (t) => {
    const { node, film, synced, linked, reopen } = await syncedLibrary(t)
    const core = await node.blobCore(film.op.blobs)
    let clearing
    core.once('append', () => {
      clearing = node.clearCache(synced.key)
    })
    const result = await node.migrateLocalLibrary({ legacyDirs: [linked] })
    assert.deepEqual(result.errors, [])
    assert.ok(clearing)
    assert.equal((await clearing).clearedBytes, 0)
    await checkOffline(await reopen(), [film])
  }
)

test(
  'cold retry after a failed keep and global clear updates search before playback',
  { timeout: 30000 },
  async (t) => {
    const { node, film, linked, active, reopen } = await syncedLibrary(t)
    const opts = { legacyDirs: [linked] }
    const kept = join(active.storage, 'kept-copies.json')
    mkdirSync(kept)
    const core = await node.blobCore(film.op.blobs)
    let clearing
    core.once('append', () => {
      clearing = node.clearCache()
    })
    const failed = await node.migrateLocalLibrary(opts)
    assert.equal(failed.failed, 1)
    assert.equal(failed.copied, 0)
    assert.ok(clearing)
    await clearing
    renameSync(kept, `${kept}.blocked`)

    const cold = await reopen()
    const open = await cold.blobCore(film.op.blobs)
    assert.equal(open.length, film.op.blob.blockLength)
    assert.equal(await open.count(0, open.length), 0)
    const retry = await cold.migrateLocalLibrary(opts)
    assert.deepEqual(retry.errors, [])
    assert.equal(retry.copied, 1)
    assert.equal(retry.dirs[0].complete, false)
    await checkOffline(cold, [film])
  }
)

test(
  'a partial active blob retries after a failed keep without publishing or claiming completion',
  { timeout: 30000 },
  async (t) => {
    const { node, film, linked, marker, active, reopen } = await syncedLibrary(t, true)
    const opts = { legacyDirs: [linked] }
    const before = node.channel.local.length
    const kept = join(active.storage, 'kept-copies.json')
    mkdirSync(kept)
    const failed = await node.migrateLocalLibrary(opts)
    assert.equal(failed.failed, 1)
    assert.equal(failed.dirs[0].complete, false)
    assert.deepEqual(failed.cleanedSources, [])
    assert.equal(existsSync(marker), false)
    renameSync(kept, `${kept}.blocked`)
    const retried = await node.migrateLocalLibrary(opts)
    assert.deepEqual(retried.errors, [])
    assert.equal(retried.dirs[0].complete, false)
    assert.equal(existsSync(marker), false)
    assert.equal(node.channel.local.length, before)
    await checkOffline(await reopen(), [film])
  }
)
