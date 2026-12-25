import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStore } from '../src/external/store.js'

// peartube-native keeps the same file and runs the same cases.
const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/external-sync-record.json', import.meta.url), 'utf8')
)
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

for (const { name, record, expect } of fixture.cases) {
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
