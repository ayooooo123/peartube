// The rules for account writes that wait on this device, and for Clear History. peartube-native keeps the same file and
// runs the same cases.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { accountMergePlan, groupAccountRecords } from '../src/account-sync.js'

const CASES = new URL('./fixtures/account-queue.json', import.meta.url)
const RULES = new URL('../src/account-queue.js', import.meta.url)
const rules = existsSync(RULES) ? await import(RULES.href) : null
const cases =
  rules && existsSync(CASES)
    ? JSON.parse(readFileSync(CASES, 'utf8'))
    : { stamp: [], send: [], clear: [], waiting: [], plan: [] }
const watch = rules ? await import(new URL('../src/account-watch.js', import.meta.url).href) : null

test('the account clears its watch history at the time of the clear record', () => {
  const at = 1_000_000_000_005
  const watch = (updatedAt) => ({ value: { positionMs: 1, updatedAt }, rev: 1, ts: updatedAt })
  const records = {
    [`watch-cleared:${at}`]: { value: { at }, rev: 1, ts: at },
    'watch:old': watch(at),
    'watch:new': watch(at + 1)
  }
  const state = groupAccountRecords(records)
  assert.deepEqual(Object.keys(state.watchHistory), ['new'])
  assert.equal(state.watchClearedAt, at)
  assert.equal(state.watchClearWaiting, false)
  assert.equal(state.raw['watch:old'], undefined)
})

test('the plan of a clear from a clock a day ahead does not name a row made here after the clear', () => {
  const now = Date.now()
  const at = now + 24 * 3600_000
  const known = now - 60_000
  const records = {
    [`watch-cleared:${at}`]: { value: { at, seen: [at - 5, known] }, rev: 1, ts: at }
  }
  const state = groupAccountRecords(records)
  const watchHistory = {
    known: { updatedAt: known },
    ahead: { updatedAt: at - 5 },
    own: { updatedAt: now - 1_000 }
  }
  const plan = accountMergePlan({ watchHistory }, state)
  assert.deepEqual(plan.watchHistory.remove, ['ahead', 'known'])
  for (const answer of [state, plan]) {
    assert.equal(answer.watchClearedAt, known)
    assert.deepEqual(answer.watchClearedTimes, [at - 5])
  }
})

test('the rules and their shared cases are here', () => {
  assert.ok(rules)
  assert.ok(cases.stamp.length > 0 && cases.waiting.length > 0 && cases.plan.length > 0)
  assert.ok(cases.send.length > 0)
})

for (const { name, at, deleted, floor, now, expect } of cases.stamp) {
  test(`entry time: ${name}`, () => {
    assert.equal(rules.stampTime({ at, deleted }, floor, now), expect)
  })
}

for (const { name, key, row, held, now, expect } of cases.send) {
  test(`sending a waiting row: ${name}`, () => {
    const got = rules.rowToSend({ key, ...row }, held, now)
    assert.equal(got && got.at, expect)
    if (!got?.value) return
    const field = key.startsWith('discover:') ? 'addedAt' : 'updatedAt'
    assert.deepEqual(got.value, { ...row.value, [field]: expect })
  })
}

for (const { name, clears, now, firstSeen, rows, gone, clearedAt, keeps } of cases.clear) {
  test(`history clear: ${name}`, () => {
    const got = watch.watchClearOf(Object.entries(clears), now, { firstSeen })
    assert.deepEqual(
      rows.filter((at) => watch.isCleared(at, got)),
      gone
    )
    assert.equal(got.clearedAt, clearedAt)
    assert.deepEqual(got.firstSeen, keeps)
  })
}

for (const { name, items, clear, rows, gone, clearedAt, clearWaiting } of cases.waiting) {
  test(`waiting rows: ${name}`, () => {
    const got = rules.planWaiting(items, { clearedAt: clear }, 1_800_000_000_000)
    assert.deepEqual(
      got.rows.map(({ line, key, at, deleted }) => ({ line, key, at, deleted })),
      rows
    )
    assert.deepEqual(got.gone, gone)
    assert.equal(got.clearedAt, clearedAt)
    assert.equal(got.clearWaiting, clearWaiting)
  })
}

for (const { name, account, deleted, rows, local, put, remove } of cases.plan) {
  test(`merge plan: ${name}`, () => {
    const { decrypted, tombstones } = rules.overlayWaiting(
      {
        decrypted: new Map(Object.entries(account)),
        tombstones: new Map(Object.entries(deleted).map(([key, ts]) => [key, { rev: 1, ts }]))
      },
      rows
    )
    const remote = groupAccountRecords(decrypted, tombstones)
    const plan = accountMergePlan({ watchHistory: local }, remote).watchHistory
    assert.deepEqual(
      Object.fromEntries(plan.put.map(({ entryKey, positionMs }) => [entryKey, positionMs])),
      put
    )
    assert.deepEqual(plan.remove, remove)
  })
}
