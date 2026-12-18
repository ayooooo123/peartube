import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  canonicalizeAccountKey,
  canonicalizeAccountWrite,
  groupAccountRecords
} from '../src/account-sync.js'

// The same file is peartube-native's fixtures/account-canon-vectors.json: both engines must agree on every case.
const VECTORS = JSON.parse(
  readFileSync(new URL('../spec/account-canon-vectors.json', import.meta.url), 'utf8')
)

const outcome = (fn) => {
  try {
    return { value: fn() }
  } catch (err) {
    return { error: err.message }
  }
}

test('account keys canonicalise to the shared vectors, and unknown keys are refused', () => {
  for (const c of VECTORS.keys) {
    const got = outcome(() => canonicalizeAccountKey(c.input))
    if (c.error) assert.equal(got.error, c.error, JSON.stringify(c.input))
    else assert.deepEqual(got, { value: c.key }, JSON.stringify(c.input))
  }
})

test('account writes canonicalise to the shared vectors', () => {
  for (const c of VECTORS.writes) {
    const got = outcome(() => canonicalizeAccountWrite(c.key, c.value, c.now))
    if (c.error) assert.equal(got.error, c.error, c.key)
    else assert.deepEqual(got, { value: c.out }, c.key)
  }
})

test('reads group canonical records and skip every key or value a write refuses', () => {
  for (const c of VECTORS.writes) {
    const item = { value: c.value, rev: 1, ts: c.now, writer: 'w' }
    const raw = groupAccountRecords(new Map([[c.key, item]])).raw
    const want = c.error ? {} : { [c.out.key]: { ...item, value: c.out.value } }
    assert.deepEqual(raw, want, c.key)
  }
  for (const c of VECTORS.keys.filter((k) => k.error)) {
    const raw = groupAccountRecords(new Map([[c.input, { value: {}, rev: 1, ts: 1, writer: 'w' }]])).raw
    assert.deepEqual(raw, {}, JSON.stringify(c.input))
  }
  for (const c of VECTORS.tombstones) {
    const { tombstones } = groupAccountRecords(new Map(), new Map([[c.input, c.tombstone]]))
    const want = c.out ? { [c.out.key]: { rev: c.out.rev, ts: c.out.ts, writer: c.out.writer } } : {}
    assert.deepEqual(tombstones, want, c.input)
  }
})
