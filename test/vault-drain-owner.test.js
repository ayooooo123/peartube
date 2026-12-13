// A drain must remove only the sealed records that it returns, so records that another identity on the same node
// sealed stay queued for that identity.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveIdentity } from '../src/mnemonic.js'
import { createVaultPendingQueue } from '../src/vault-pending.js'

const A = deriveIdentity(
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
)
const B = deriveIdentity(
  'legal winner thank year wave sausage worth useful legal winner thank yellow'
)

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const ids = (items) => items.map((item) => item.record.id)

test("B's drain keeps A's sealed records, and A drains them once after a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-vault-drain-test-'))
  dirs.push(dir)
  // No vault seal key: each record names the key that seals it.
  const queue = createVaultPendingQueue(dir, () => '')
  queue.sealPending(
    { type: 'watchProgress', id: 'imdb:tt0832001', positionMs: 42_000 },
    A.sealPublicKey
  )
  queue.sealPending(
    { type: 'watchProgress', id: 'imdb:tt0832002', positionMs: 7_000 },
    B.sealPublicKey
  )
  queue.sealPending(
    { type: 'watchProgress', id: 'imdb:tt0832003', positionMs: 9_000 },
    A.sealPublicKey
  )
  // Control: a malformed line still leaves the queue, so the drain does remove what it should.
  appendFileSync(queue.pendingFile, 'not-a-sealed-line\n', { mode: 0o600 })
  assert.equal(queue.pendingCount(), 4)

  assert.deepEqual(ids(queue.drainSealedPending(B.sealKeyPair)), ['imdb:tt0832002'])
  assert.equal(queue.pendingCount(), 2, "A's sealed records stay after B's drain")
  assert.deepEqual(
    queue.drainSealedPending(B.sealKeyPair),
    [],
    'a second drain by B returns nothing'
  )
  assert.equal(queue.pendingCount(), 2)

  const restarted = createVaultPendingQueue(dir, () => '')
  assert.deepEqual(ids(restarted.drainSealedPending(A.sealKeyPair)), [
    'imdb:tt0832001',
    'imdb:tt0832003'
  ])
  assert.equal(restarted.pendingCount(), 0)
  assert.deepEqual(
    restarted.drainSealedPending(A.sealKeyPair),
    [],
    'A drains its records only once'
  )
})
