// The sealed-queue flush must stop when the node's identity is replaced while a queued write waits, so the next
// queued record does not go to the new account.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAccountFlush } from '../src/node/account-flush.js'

const ACCOUNT_A = 'a'.repeat(64)
const ACCOUNT_B = 'b'.repeat(64)

const queued = (n) => ({
  line: `sealed-line-${n}`,
  ts: 1_700_000_000_000 + n,
  record: { type: 'put', key: `watch:imdb:tt083200${n}`, value: { positionMs: n * 1000 } }
})

// A synthetic node: the queue holds two of A's sealed records, and `put` records which account was current when
// each write started. The first write waits until the test releases it, so the test can change the identity while
// that write is in progress.
function harness() {
  const writes = []
  const cleared = []
  const ctx = {
    update() {},
    identity: {
      idVault: { accountKey: ACCOUNT_A },
      readSealedPending: () => [queued(1), queued(2)],
      clearSealedPending: (lines) => cleared.push(...lines)
    }
  }
  const firstEntered = Promise.withResolvers()
  const firstWrite = Promise.withResolvers()
  const put = (key) => {
    writes.push({ key, account: ctx.identity.idVault.accountKey })
    if (writes.length > 1) return Promise.resolve()
    firstEntered.resolve()
    return firstWrite.promise
  }
  const flush = createAccountFlush(ctx, {
    canFlush: () => true,
    put,
    del: async () => assert.fail('no queued delete')
  })
  return {
    ctx,
    flush,
    writes,
    cleared,
    firstEntered: firstEntered.promise,
    releaseFirst: firstWrite.resolve
  }
}

test('a replaced identity stops the queue flush before the next record', async () => {
  const { ctx, flush, writes, cleared, firstEntered, releaseFirst } = harness()
  const done = flush.scheduleFlush()
  await firstEntered
  // A's first write is in progress; B replaces A before it ends.
  ctx.identity.idVault = { accountKey: ACCOUNT_B }
  releaseFirst()
  await done
  assert.deepEqual(
    writes,
    [{ key: 'watch:imdb:tt0832001', account: ACCOUNT_A }],
    "A's second record is not written to B's account"
  )
  assert.deepEqual(cleared, ['sealed-line-1'], "only A's written record leaves the queue")
})

test('the same identity drains every queued record', async () => {
  const { flush, writes, cleared, firstEntered, releaseFirst } = harness()
  const done = flush.scheduleFlush()
  await firstEntered
  releaseFirst()
  await done
  assert.deepEqual(writes, [
    { key: 'watch:imdb:tt0832001', account: ACCOUNT_A },
    { key: 'watch:imdb:tt0832002', account: ACCOUNT_A }
  ])
  assert.deepEqual(cleared, ['sealed-line-1', 'sealed-line-2'])
})
