// deferred-purge.json storage: entries survive a reopen, bad entries drop, and an unreadable file is never
// replaced, so it can only keep cores on disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFERRED_PURGE_FILE, openDeferredPurgeLedger } from '../src/node/deferred-purge-ledger.js'

const hex = () => randomBytes(32).toString('hex')

function tempStorage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-deferred-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('deferrals survive a reopen, forget removes them, and invalid entries are dropped', (t) => {
  const storage = tempStorage(t)
  const [a, b] = [hex(), hex()]
  let clock = 1000
  const ledger = openDeferredPurgeLedger(storage, { now: () => clock++ })
  assert.equal(ledger.readable, true)
  ledger.defer(a, 'remote-writers')
  ledger.defer(b, 'uncertain')
  ledger.defer(a, 'saved')
  ledger.defer('not-a-key', 'remote-writers')
  assert.deepEqual(ledger.list(), [
    { hex: a, at: 1000, blocker: 'saved' },
    { hex: b, at: 1001, blocker: 'uncertain' }
  ])

  const reopened = openDeferredPurgeLedger(storage)
  assert.deepEqual(reopened.keys(), [a, b], 'both deferrals persist')
  assert.equal(reopened.list()[0].at, 1000, 'first deferral time is kept')
  assert.equal(reopened.list()[0].blocker, null, 'blockers are not persisted')
  reopened.forget(a)
  assert.deepEqual(openDeferredPurgeLedger(storage).keys(), [b])

  const c = hex()
  writeFileSync(
    join(storage, DEFERRED_PURGE_FILE),
    JSON.stringify({ [c]: 5, [b.toUpperCase()]: 6, short: 7, [hex()]: 'later', [hex()]: null })
  )
  assert.deepEqual(
    openDeferredPurgeLedger(storage).keys(),
    [c],
    'only lowercase keys with a time load'
  )
})

for (const [label, content] of [
  ['corrupt JSON', '{"broken'],
  ['an array', '[]'],
  ['a bare value', '42']
]) {
  test(`a ledger holding ${label} loads empty, reports unreadable and is never overwritten`, (t) => {
    const storage = tempStorage(t)
    const file = join(storage, DEFERRED_PURGE_FILE)
    writeFileSync(file, content)
    const ledger = openDeferredPurgeLedger(storage)
    assert.equal(ledger.readable, false)
    assert.deepEqual(ledger.keys(), [], 'nothing is named for deletion')

    const fresh = hex()
    ledger.defer(fresh, 'remote-writers')
    assert.equal(ledger.has(fresh), true, 'this session still remembers a new deferral')
    ledger.forget(fresh)

    const aside = readdirSync(storage).filter((n) =>
      n.startsWith(`${DEFERRED_PURGE_FILE}.corrupt-`)
    )
    assert.equal(aside.length, 1, 'the unreadable file is kept aside')
    assert.equal(readFileSync(join(storage, aside[0]), 'utf8'), content, 'its bytes are unchanged')
    assert.equal(existsSync(file), false, 'no new ledger replaces it')

    const again = openDeferredPurgeLedger(storage)
    assert.equal(again.readable, false, 'it stays unreadable until someone recovers it')
    assert.deepEqual(again.keys(), [])
  })
}
