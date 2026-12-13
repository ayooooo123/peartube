import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { createNode } from '../src/index.js'
import { createMigrationRetry } from '../src/node/migrate-helpers.js'

function connect(owner, node) {
  const a = owner.store.replicate(true)
  const b = node.store.replicate(false)
  a.pipe(b).pipe(a)
  return () => {
    a.destroy()
    b.destroy()
  }
}

test('claim before the final listing restores saved bytes without publishing that listing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pt-late-'))
  const masterSeed = randomBytes(32).toString('hex')
  const linked = join(root, 'linked')
  async function open(storage, tracker) {
    const n = await createNode({ storage, tracker, masterSeed, bootstrap: [], worklet: true })
    t.after(() => n.close())
    return n
  }
  const owner = await open(linked)
  const tracker = owner.status().channel
  const node = await open(join(root, 'node'), tracker)
  const disconnect = connect(owner, node)
  const claim = await node.claimWithSeed(masterSeed)
  assert.equal(claim.claimed, true)
  disconnect()
  const id = 'imdb:tt9905003'
  const bytes = randomBytes(4096)
  const op = await owner.put({ id, title: id }, Readable.from([bytes]))
  await owner.append(op)
  await owner.close()
  const before = node.channel.local.length
  const result = await node.migrateLocalLibrary({ legacyDirs: [linked] })
  assert.deepEqual(result.errors, [])
  assert.equal(result.dirs[0].complete, false)
  assert.equal(node.channel.local.length, before)
  assert.deepEqual(await node.search(id), [])
  const peer = await open(linked)
  const stop = connect(peer, node)
  await t.waitFor(async () => assert.equal((await node.search(id)).length, 1))
  stop()
  await peer.close()
  await node.close()
  const cold = await open(join(root, 'node'), tracker)
  const [row] = await cold.search(id)
  assert.equal(row.cachedBytes, bytes.length)
  assert.equal(row.local, true)
  assert.deepEqual(Buffer.from(await (await fetch(row.streamUrl)).arrayBuffer()), bytes)
})

function drains() {
  const updates = []
  const attempts = []
  const channel = {
    bootstrap: { length: 1 },
    updated() {
      const next = Promise.withResolvers()
      updates.push(next)
      return next.promise
    }
  }
  const ctx = {
    channel: { channel, primaryKey: 'active' },
    identity: { idVault: { channelKey: 'active' } },
    life: { closing: false }
  }
  const retry = createMigrationRetry(ctx, async ({ legacyDirs }) => {
    attempts.push(...legacyDirs)
    throw new Error('migration failed')
  })
  const start = (dir) => {
    retry.defer(() => true, { legacyDirs: [dir] })
    retry.onChannelUpdate()
  }
  return { start, updates, attempts, update: retry.onChannelUpdate }
}

test('failed drain permits another update, failed migration consumes the request', async () => {
  const { start, updates, attempts, update } = drains()
  start('original')
  updates[0].reject(new Error('drain failed'))
  await setImmediate()
  update()
  assert.equal(updates.length, 2)
  updates[1].resolve()
  await setImmediate()
  update()
  assert.deepEqual(attempts, ['original'])
  assert.equal(updates.length, 2)
})

test('a stale rejection cannot release the replacement drain', async () => {
  const { start, updates, attempts, update } = drains()
  start('old')
  start('new')
  updates[0].reject(new Error('stale drain'))
  await setImmediate()
  update()
  assert.equal(updates.length, 2)
  updates[1].resolve()
  await setImmediate()
  assert.deepEqual(attempts, ['new'])
})
