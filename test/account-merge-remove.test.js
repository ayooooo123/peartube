// A merge with the account removes only what the account deleted, never what it did not have.
import test from 'node:test'
import assert from 'node:assert/strict'
import { accountMergePlan } from '../src/account-sync.js'

const KEPT = 'aa'.repeat(32)
const DELETED = 'bb'.repeat(32)
const AT = 1_700_000_000_000
const tombstone = { rev: 2, ts: AT + 1000, writer: KEPT }

test('a followed channel and a watch position without a delete record stay', () => {
  const local = {
    sources: [
      { key: KEPT, kind: 'channel', alias: 'Followed only here' },
      { key: DELETED, kind: 'channel', alias: 'Unfollowed elsewhere' }
    ],
    watchHistory: {
      kept: { key: 'kept', positionMs: 1000, updatedAt: AT },
      deleted: { key: 'deleted', positionMs: 1000, updatedAt: AT }
    }
  }
  const remote = {
    sources: [],
    watchHistory: {},
    tombstones: { [`source:${DELETED}`]: tombstone, 'watch:deleted': tombstone }
  }
  const plan = accountMergePlan(local, remote)
  assert.deepEqual(plan.sources.remove, [DELETED])
  assert.deepEqual(plan.watchHistory.remove, ['deleted'])
})
