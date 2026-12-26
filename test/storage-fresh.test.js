import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorage } from '../src/node/storage.js'

// The freshness answer may only ever move the result toward keeping. A delete needs positive, provable evidence that
// nothing references the data. Directory creation is not that evidence: a second opener can create and close the
// store between a check and the open, so "I created this directory" says nothing about the ledger inside it. The
// proof is taken with the store's exclusive lock held and it covers the LEDGER - no core of its own, no ledger file -
// and any throw, any core, or either file leaves the answer not-fresh.
function ctxFor(dir) {
  return {
    opts: { storage: dir, worklet: true, suspendable: true },
    undo: [],
    life: { closing: false }
  }
}

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'peartube-fresh-'))
}

for (const damage of ['truncated', 'large', 'undecodable', 'sparse']) {
  test(`a ${damage} writer cannot prove that no saved copies exist`, async (t) => {
    const dir = tempRoot()
    const ctx = ctxFor(dir)
    ctx.storage = await createStorage(ctx)
    t.after(async () => {
      await ctx.storage.store.close()
      rmSync(dir, { recursive: true, force: true })
    })
    assert.equal(ctx.storage.freshLocked, true, 'the locked store starts empty')
    const { listedByThisDevice } = await import('../src/node/kept-copies.js')
    const writer = ctx.storage.store.get({ name: 'local' })
    await writer.ready()
    assert.equal((await listedByThisDevice(ctx)).complete, true)
    await writer.append(Buffer.alloc(damage === 'large' ? 70000 : 32, 255))
    if (damage === 'truncated') {
      await writer.setUserData('referrer', writer.key)
      await writer.truncate(0)
      assert.equal(writer.length, 0)
      assert.ok(writer.fork > 0)
    }
    if (damage === 'sparse') await writer.clear(0, 1)
    await writer.close()
    await ctx.storage.store.close()
    ctx.storage = await createStorage(ctx)
    assert.equal((await listedByThisDevice(ctx)).complete, false)
  })
}

test('a store that holds nothing is fresh once the lock is held', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    const opened = await createStorage(ctxFor(dir))
    assert.equal(opened.freshLocked, true, 'an empty locked store is fresh')
    await opened.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a store that holds a core is never fresh, even when this opener created the directory', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    const first = await createStorage(ctxFor(dir))
    const core = first.store.get({ name: 'saved' })
    await core.ready()
    await first.store.close()
    const second = await createStorage(ctxFor(dir))
    assert.equal(second.freshLocked, false, 'a core of its own is proof the store was written')
    await second.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a ledger file makes the store not fresh even with no core', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    const first = await createStorage(ctxFor(dir))
    await first.store.close()
    writeFileSync(join(dir, 'kept-copies.json'), '[]')
    const second = await createStorage(ctxFor(dir))
    assert.equal(second.freshLocked, false, 'a ledger on disk is evidence the store was written')
    await second.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The counterexample that retired the directory check: a winner pauses after creating the directory, a second opener
// saves into the store, closes and loses its list, and the winner then opens. Under the lock the store holds that
// core, so the winner is not fresh - and a missing ledger there stays unknown instead of reading as empty.
test('a store written by another opener while this one paused is not fresh', async () => {
  const root = tempRoot()
  const dir = join(root, 'storage')
  try {
    const winner = await createStorage(ctxFor(dir))
    await winner.store.close()
    const other = await createStorage(ctxFor(dir))
    const core = other.store.get({ name: 'saved-by-other' })
    await core.ready()
    await other.store.close()
    const resumed = await createStorage(ctxFor(dir))
    assert.equal(resumed.freshLocked, false, 'a paused winner does not own an empty ledger')
    await resumed.store.close()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
