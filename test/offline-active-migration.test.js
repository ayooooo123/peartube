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

async function syncedLibrary(t, partial = false) {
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
  a.destroy()
  b.destroy()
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
