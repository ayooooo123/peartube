import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { createKeptCopies } = await import('../src/node/kept-copies.js').catch(() => ({}))
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)

function folder(t) {
  assert.ok(createKeptCopies, 'the engine has a crash-safe list of saved copies')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-kept-list-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, 'kept-copies.json'), backup: join(dir, 'kept-copies.json.bak') }
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))

test('a readable stale primary cannot hide a save made to the backup during a read error', (t) => {
  const { dir, file, backup } = folder(t)
  createKeptCopies(dir).settle([A])
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (path === file) throw Object.assign(new Error('read failed'), { code: 'EIO' })
    return open(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    const lost = createKeptCopies(dir)
    assert.ok(lost.isLost())
    lost.set(B, true)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(read(backup), [A, B])
  assert.deepEqual(read(file), [A])
  const again = createKeptCopies(dir)
  assert.ok(again.has(A) && again.has(B))
})

test('a list that was settled is read back whole', (t) => {
  const { dir, file, backup } = folder(t)
  const first = createKeptCopies(dir)
  assert.equal(first.isLost(), true, 'a missing list is not an empty one')
  first.settle([A])
  first.set(B, true)
  assert.deepEqual(read(file), [A, B])
  assert.deepEqual(read(backup), [A, B])
  const again = createKeptCopies(dir)
  assert.equal(again.isLost(), false)
  assert.ok(again.has(A) && again.has(B))
})

for (const [name, content] of [
  ['truncated', `["${A}","${B.slice(0, 20)}`],
  ['empty', ''],
  ['malformed', '{}'],
  ['partly invalid', `["${A}","x"]`]
]) {
  test(`${name} list: lost, and a copy of it is set aside before it is replaced`, (t) => {
    const { dir, file, backup } = folder(t)
    writeFileSync(file, content)
    writeFileSync(backup, JSON.stringify([A]))
    const kept = createKeptCopies(dir)
    assert.equal(kept.isLost(), true)
    assert.ok(kept.has(A), 'the backup still names the copy')
    const aside = readdirSync(dir).filter((f) => f.startsWith('kept-copies.json.corrupt-'))
    assert.equal(aside.length, 1)
    assert.equal(readFileSync(join(dir, aside[0]), 'utf8'), content)
    kept.settle([B])
    assert.deepEqual(read(file), [A, B])
  })
}

test('a truncated list without a backup still names the copies before the cut', (t) => {
  const { dir, file } = folder(t)
  writeFileSync(file, `["${A}","${B.slice(0, 20)}`)
  assert.ok(createKeptCopies(dir).has(A))
})

test('a save made while the list is lost survives a restart', (t) => {
  const { dir } = folder(t)
  createKeptCopies(dir).set(A, true)
  const again = createKeptCopies(dir)
  assert.equal(again.isLost(), true)
  assert.ok(again.has(A))
})

test('a full disk refuses the save and leaves the old list', (t) => {
  const { dir, file } = folder(t)
  createKeptCopies(dir).settle([A])
  const full = () => {
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
  }
  const kept = createKeptCopies(dir, { write: full })
  assert.throws(() => kept.set(B, true), /no space/)
  assert.equal(kept.has(B), false)
  assert.deepEqual(read(file), [A])

  rmSync(file)
  const lost = createKeptCopies(dir, { write: full })
  lost.settle([B])
  assert.ok(!lost.isLost() && lost.has(B), 'cleanup knows the saves and can free the full disk')
  assert.equal(createKeptCopies(dir).isLost(), true, 'the next start puts the list together again')
})

test('a process killed while it writes leaves a readable list', async (t) => {
  const { dir, file } = folder(t)
  const script = `
    const { createKeptCopies } = await import(${JSON.stringify(new URL('../src/node/kept-copies.js', import.meta.url).href)})
    const kept = createKeptCopies(${JSON.stringify(dir)})
    kept.settle(Array.from({ length: 5000 }, (_, i) => i.toString(16).padStart(64, '0')))
    console.log('ready')
    for (let on = true; ; on = !on) kept.set('${A}', on)
  `
  for (let i = 0; i < 5; i++) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script])
    const exited = new Promise((resolve) => child.once('exit', resolve))
    await Promise.race([
      new Promise((resolve) => child.stdout.once('data', resolve)),
      exited.then((code) => assert.fail(`the writer ended early with ${code}`))
    ])
    await new Promise((resolve) => setTimeout(resolve, 20 + i * 7))
    child.kill('SIGKILL')
    await exited
    assert.ok(read(file).length >= 5000)
    assert.equal(createKeptCopies(dir).isLost(), false)
  }
})
