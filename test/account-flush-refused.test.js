// A queued offline write that the account refuses (an older client queued an unknown key or an invalid value) can
// never succeed, so the flush drops it from the sealed queue instead of retrying it on every flush. A write that
// fails for a passing reason stays queued.
import test from 'node:test'
import assert from 'node:assert/strict'
import { canonicalizeAccountKey, canonicalizeAccountWrite } from '../src/account-sync.js'
import { createAccountFlush } from '../src/node/account-flush.js'

const ACCOUNT = 'a'.repeat(64)
const SOURCE = 'b'.repeat(64)

const CASES = [
  {
    name: 'unknown put key',
    record: { type: 'put', key: 'favorites:movies', value: {} },
    dropped: true
  },
  { name: 'unknown delete key', record: { type: 'del', key: 'favorites:movies' }, dropped: true },
  {
    name: 'invalid source key',
    record: { type: 'put', key: 'source:abc', value: { title: 'x' } },
    dropped: true
  },
  {
    name: 'valid write that fails for now',
    record: { type: 'put', key: `source:${SOURCE}`, value: { title: 'x' } },
    transient: true,
    dropped: false
  },
  {
    name: 'valid write',
    record: { type: 'put', key: 'watch:imdb:tt0133093', value: { positionMs: 1000 } },
    written: 'watch:imdb:tt0133093',
    dropped: false,
    cleared: true
  },
  {
    name: 'valid delete',
    record: { type: 'del', key: 'watch:imdb:tt0133093' },
    written: 'watch:imdb:tt0133093',
    dropped: false,
    cleared: true
  }
]

for (const c of CASES) {
  test(`queued ${c.name}: ${c.dropped ? 'dropped' : 'kept until written'}`, async () => {
    const cleared = []
    const writes = []
    const item = { line: 'sealed-line', ts: 1_700_000_000_000, record: c.record }
    const ctx = {
      update() {},
      identity: {
        idVault: { accountKey: ACCOUNT },
        readSealedPending: () => [item],
        clearSealedPending: (lines) => cleared.push(...lines)
      }
    }
    // Like the node's put and del: the account refuses what the canonicaliser refuses.
    const put = async (key, value) => {
      if (c.transient) throw new Error('Account sync unavailable while locked or suspended')
      writes.push(canonicalizeAccountWrite(key, value).key)
    }
    const del = async (key) => {
      writes.push(canonicalizeAccountKey(key))
    }
    await createAccountFlush(ctx, { canFlush: () => true, put, del }).scheduleFlush()
    assert.deepEqual(cleared, c.dropped || c.cleared ? ['sealed-line'] : [])
    assert.deepEqual(writes, c.written ? [c.written] : [])
  })
}
