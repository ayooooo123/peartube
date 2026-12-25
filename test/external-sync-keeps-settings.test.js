import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStore } from '../src/external/store.js'

// peartube-native keeps the same file and runs the same cases. The CI proof copies only test files onto the
// base commit, so a missing file fails by assertion below instead of stopping this whole file.
const FIXTURE = new URL('./fixtures/external-sync-record.json', import.meta.url)
const fixture = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : null
const at = (value, pointer) =>
  pointer
    .split('/')
    .slice(1)
    .reduce((node, key) => node?.[key], value)

function openStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-ext-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, store: createExternalStore(dir) }
}

test('provider settings sync: the cases shared with peartube-native are present', () => {
  assert.ok(fixture?.cases.length > 0)
})

test('provider settings sync: a device without a TMDB key does not clear it on another device', (t) => {
  const { store: a } = openStore(t)
  const { store: b } = openStore(t)
  a.update({ tmdbApiKey: 'tmdb-local', updatedAt: 1000 })
  b.update({ shareMagnetIndex: false, updatedAt: 2000 })
  assert.equal(a.importFromSync(b.exportForSync()), true)
  assert.equal(a.get().tmdbApiKey, 'tmdb-local')
})

for (const { name, record, expect } of fixture?.cases ?? []) {
  test(`provider settings sync: ${name}`, (t) => {
    const { dir, store } = openStore(t)
    store.update(fixture.local)
    assert.equal(store.importFromSync(fixture.records[record]), true)
    const saved = createExternalStore(dir).exportForSync()
    for (const [pointer, value] of Object.entries(expect)) {
      assert.deepEqual(at(saved, pointer), value, pointer)
    }
  })
}

test('provider settings sync: a setting that a person emptied is emptied on the other device', (t) => {
  assert.ok(fixture)
  const { store: a } = openStore(t)
  const { dir: dirB, store: b } = openStore(t)
  a.update(fixture.local)
  assert.equal(b.importFromSync(a.exportForSync()), true)
  b.update(fixture.clear)
  // The mark survives a restart and an unrelated save.
  const reopened = createExternalStore(dirB)
  reopened.update({ shareMagnetIndex: false, updatedAt: 2100 })
  const record = reopened.exportForSync()
  assert.deepEqual(record.clearedFields, fixture.clearedFields)

  assert.equal(a.importFromSync(record), true)
  const got = a.exportForSync()
  assert.deepEqual(got.clearedFields, fixture.clearedFields)
  for (const field of fixture.clearedFields) {
    assert.equal(at(got, `/${field.replaceAll('.', '/')}`).length, 0, field)
  }

  // Filling a setting again removes its mark.
  a.update({ tmdbApiKey: 'tmdb-again', updatedAt: 3000 })
  assert.equal(a.exportForSync().clearedFields.includes('tmdbApiKey'), false)
})
