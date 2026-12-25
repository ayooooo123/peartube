import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeJsonState } from '../src/state-file.js'

const { createKeptCopies } = await import('../src/node/kept-copies.js').catch(() => ({}))
const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const names = (kept) => [...kept].sort()
const full = () => {
  throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
}

function folder(t) {
  assert.ok(createKeptCopies, 'the engine has a crash-safe list of saved copies')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-kept-list-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, 'kept-copies.json'), backup: join(dir, 'kept-copies.json.bak') }
}
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))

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
  test(`${name} list: lost for good, and a copy of it is set aside`, (t) => {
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
    assert.equal(kept.isLost(), true, 'the names found are not known to be all')
    assert.equal(existsSync(file), false, 'the list does not read as complete')
    const again = createKeptCopies(dir)
    assert.equal(again.isLost(), true, 'also after a restart')
    assert.deepEqual(names(again), [A, B], 'the names found stay')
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
  const { dir, file, backup } = folder(t)
  createKeptCopies(dir).settle([A])
  const kept = createKeptCopies(dir, { write: full })
  assert.throws(() => kept.set(B, true), /no space/)
  assert.equal(kept.has(B), false)
  assert.deepEqual(read(file), [A])

  rmSync(file)
  rmSync(backup)
  const lost = createKeptCopies(dir, { write: full })
  lost.settle([B])
  assert.ok(!lost.isLost() && lost.has(B), 'cleanup knows the saves and can free the full disk')
  assert.equal(createKeptCopies(dir).isLost(), true, 'the next start puts the list together again')
})

// Every trace of an earlier list. A second copy alone may be one change behind.
for (const [name, make] of [
  ['a second copy without a list', ({ backup }) => writeFileSync(backup, JSON.stringify([A]))],
  ['a damaged second copy without a list', ({ backup }) => writeFileSync(backup, `["${A}"`)],
  ['a list set aside', ({ file }) => writeFileSync(`${file}.corrupt-1700000000000`, `["${A}"`)],
  ['a second copy set aside', ({ backup }) => writeFileSync(`${backup}.corrupt-17`, `["${A}"`)],
  [
    // What a full disk leaves when the damaged file is moved but cannot get its final name.
    'a list whose move aside was cut off',
    ({ file }) => {
      mkdirSync(`${file}.quarantine-stage-42-1`)
      writeFileSync(join(`${file}.quarantine-stage-42-1`, 'data'), `["${A}"`)
    }
  ],
  [
    'a complete list with a marker',
    ({ dir, file }) => {
      writeFileSync(file, JSON.stringify([A]))
      writeFileSync(join(dir, 'kept-copies.lost'), 'true')
    }
  ]
]) {
  for (const isNew of [false, true]) {
    test(`${name}: lost for good, ${isNew ? 'new' : 'old'} store`, (t) => {
      const paths = folder(t)
      make(paths)
      const kept = createKeptCopies(paths.dir, { isNew })
      kept.settle([B])
      assert.equal(kept.isLost(), true, 'the names found are not known to be all')
      assert.deepEqual(names(kept), [A, B])
      const again = createKeptCopies(paths.dir)
      assert.equal(again.isLost(), true, 'also after a restart')
      assert.deepEqual(names(again), [A, B])
      assert.equal(existsSync(paths.file), false, 'the list does not read as complete')
    })
  }
}

test('a marker alone: lost in an old store, a stray one in a new store', (t) => {
  for (const isNew of [false, true]) {
    const { dir } = folder(t)
    writeFileSync(join(dir, 'kept-copies.lost'), 'true')
    const kept = createKeptCopies(dir, { isNew })
    if (!isNew) kept.settle([])
    assert.equal(kept.isLost(), !isNew)
    assert.equal(createKeptCopies(dir).isLost(), !isNew, 'also after a restart')
  }
})

test('a new store without a trace is complete and empty', (t) => {
  const { dir, file } = folder(t)
  const kept = createKeptCopies(dir, { isNew: true })
  assert.equal(kept.isLost(), false)
  assert.deepEqual(read(file), [])
  assert.equal(createKeptCopies(dir).isLost(), false)
})

test('a complete list gets its second copy at the start', (t) => {
  const { dir, file, backup } = folder(t)
  writeFileSync(file, JSON.stringify([A]))
  const kept = createKeptCopies(dir)
  assert.equal(kept.isLost(), false)
  assert.ok(existsSync(backup), 'losing the list later leaves a trace')
  assert.deepEqual(read(backup), [A])
})

test('a complete list does not take names from a second copy that is behind', (t) => {
  const { dir, file, backup } = folder(t)
  writeFileSync(file, JSON.stringify([A]))
  writeFileSync(backup, JSON.stringify([A, B]))
  assert.deepEqual(names(createKeptCopies(dir)), [A])
})

test('a save and a removal while the list is lost survive a restart', (t) => {
  const { dir, file } = folder(t)
  writeFileSync(file, `["${A}","${B}"`)
  const kept = createKeptCopies(dir)
  kept.settle([])
  kept.set(A, false)
  kept.set(C, true)
  for (const start of ['second', 'third']) {
    const again = createKeptCopies(dir)
    assert.equal(again.isLost(), true, `${start} start`)
    assert.deepEqual(names(again), [B, C], `${start} start`)
  }
})

test('a rebuild that did not finish runs again at the next start', (t) => {
  const { dir, file } = folder(t)
  writeFileSync(file, `["${A}"`)
  assert.equal(createKeptCopies(dir).isLost(), true)
  const again = createKeptCopies(dir)
  assert.equal(again.needsRebuild?.(), true, 'the logs were not read yet')
  again.settle([B])
  assert.equal(createKeptCopies(dir).needsRebuild(), false, 'the second copy has every name')
})

test('the refusal says to try again only while the rebuild can still help', (t) => {
  const { dir, file } = folder(t)
  writeFileSync(file, `["${A}"`)
  const kept = createKeptCopies(dir)
  // `?.` in this file: an engine without the function fails by assertion, not by a TypeError.
  const early = kept.refusal?.() ?? ''
  assert.notEqual(early, '', 'the text of the refusal is empty, or the engine has none')
  assert.match(early, /Try again in a minute\.$/, 'the logs were not read yet')
  const lost =
    'PearTube lost part of its list of saved files. To protect them, it does not free space on this device.'
  kept.settle([B])
  assert.equal(kept.refusal(), lost)
  assert.equal(createKeptCopies(dir).refusal(), lost, 'also after a restart')
})

// The first look for the names failed, for example because a log could not be read at that moment.
const MARKER = 'kept-copies.lost'
const saveBeforeRebuild = (dir, options) => createKeptCopies(dir, options).set(A, true)

test('a save before the first rebuild leaves a list that a later rebuild completes', (t) => {
  const { dir, file, backup } = folder(t)
  saveBeforeRebuild(dir)
  assert.ok(existsSync(join(dir, MARKER)), 'the save marks the first update as open')
  assert.equal(read(join(dir, MARKER)), 'first-update')
  for (const start of ['first', 'second']) {
    const again = createKeptCopies(dir)
    assert.ok(
      again.isLost() && again.needsRebuild(),
      `${start} start: open until the names are found`
    )
    assert.ok(again.has(A), `${start} start: the save is named`)
  }
  const kept = createKeptCopies(dir)
  kept.settle([B])
  assert.equal(kept.isLost(), false)
  for (const path of [file, backup]) assert.deepEqual(read(path).sort(), [A, B])
  assert.equal(existsSync(join(dir, MARKER)), false)
  assert.equal(createKeptCopies(dir).isLost(), false, 'also after a restart')
  rmSync(file)
  assert.equal(createKeptCopies(dir).needsRebuild(), true)
  createKeptCopies(dir).settle([])
  assert.equal(createKeptCopies(dir).isLost(), true, 'a second copy without the marker stays lost')
})

test('a list damaged after the first update finished is lost', (t) => {
  const { dir, file } = folder(t)
  saveBeforeRebuild(dir)
  createKeptCopies(dir).settle([B])
  writeFileSync(file, `["${A}","${B.slice(0, 20)}`)
  for (const start of ['first', 'second']) {
    const kept = createKeptCopies(dir)
    kept.settle([])
    assert.equal(kept.isLost(), true, `${start} start`)
    assert.deepEqual(names(kept), [A, B], `${start} start`)
  }
})

test('a kill at any write of a first update never makes a lost list and loses no save', (t) => {
  for (let step = 0; step < 5; step++) {
    const { dir } = folder(t)
    let count = 0
    const write = (...args) => (count++ >= step ? full() : writeJsonState(...args))
    const kept = createKeptCopies(dir, { write })
    let saved = true
    try {
      kept.set(A, true)
    } catch {
      saved = false
    }
    kept.settle([B])
    const again = createKeptCopies(dir)
    if (saved) assert.ok(again.has(A), `write ${step}: the save is named`)
    if (again.needsRebuild?.()) again.settle([B])
    assert.equal(again.isLost(), false, `write ${step}`)
    assert.deepEqual(names(again), saved ? [A, B] : [B], `write ${step}`)
    assert.equal(createKeptCopies(dir).isLost(), false, `write ${step}: after a restart`)
  }
})

for (const damaged of ['kept-copies.json', 'kept-copies.json.bak', MARKER]) {
  test(`${damaged} damaged before the first rebuild: the list stays lost`, (t) => {
    const { dir } = folder(t)
    saveBeforeRebuild(dir)
    writeFileSync(join(dir, damaged), `["${A}","${B.slice(0, 20)}`)
    for (const start of ['first', 'second']) {
      const kept = createKeptCopies(dir)
      kept.settle([B])
      assert.equal(kept.isLost(), true, `${start} start`)
      assert.deepEqual(names(kept), [A, B], `${start} start`)
    }
  })
}

test('a list that appears while the list is lost gives its names', (t) => {
  for (const content of [`["${B}"`, JSON.stringify([B])]) {
    const { dir, file } = folder(t)
    writeFileSync(file, '')
    createKeptCopies(dir).settle([A])
    // An older version that ran in between writes its own list.
    writeFileSync(file, content)
    const kept = createKeptCopies(dir)
    assert.equal(kept.isLost(), true)
    assert.deepEqual(names(kept), [A, B])
  }
})

for (const damaged of ['kept-copies.json', 'kept-copies.json.bak', 'kept-copies.lost']) {
  test(`${damaged} damaged again while the list is lost: still lost, no name goes`, (t) => {
    const { dir, file } = folder(t)
    writeFileSync(file, '')
    const kept = createKeptCopies(dir)
    kept.settle([A])
    kept.set(B, true)
    writeFileSync(join(dir, damaged), `["${A}","${B}","${C}`)
    const again = createKeptCopies(dir)
    assert.equal(again.isLost(), true)
    // A change now, before the rebuild, must not make the names look whole at the next start.
    again.set(C, true)
    const third = createKeptCopies(dir)
    assert.equal(third.isLost(), true)
    third.settle([A])
    assert.equal(third.isLost(), true)
    assert.deepEqual(names(createKeptCopies(dir)), [A, B, C])
  })
}

test('while the list is lost, a change whose second copy cannot be written is an error', (t) => {
  for (const damaged of [true, false]) {
    const { dir, file, backup } = folder(t)
    if (damaged) writeFileSync(file, `["${A}"`)
    let broken = false
    const write = (path, ...rest) =>
      broken && path === backup ? full() : writeJsonState(path, ...rest)
    const kept = createKeptCopies(dir, { write })
    const what = damaged ? 'a damaged list' : 'a first update'
    if (damaged) kept.settle([B])
    assert.equal(kept.isLost(), true, what)
    const before = names(kept)
    broken = true
    assert.throws(() => kept.set(C, true), undefined, `${what}: a save`)
    if (damaged) assert.throws(() => kept.set(B, false), undefined, `${what}: a removal`)
    assert.deepEqual(names(kept), before, `${what}: memory is as it was`)
    const again = createKeptCopies(dir)
    assert.equal(again.isLost(), true, `${what}: the next start knows it`)
    assert.equal(again.needsRebuild?.(), !damaged, `${what}: a rebuild can still help`)
    assert.deepEqual(names(again), before, `${what}: no name is lost`)
  }
})

test('writes that fail at any step never leave a list that looks complete', (t) => {
  for (const only of [true, false]) {
    for (let step = 0; step < 8; step++) {
      const { dir, file, backup } = folder(t)
      writeFileSync(file, `["${A}"`)
      writeFileSync(backup, JSON.stringify([A, B]))
      let count = 0
      const write = (...args) => {
        const n = count++
        return (only ? n === step : n >= step) ? full() : writeJsonState(...args)
      }
      const kept = createKeptCopies(dir, { write })
      const what = `${only ? 'only' : 'from'} write ${step}`
      kept.settle([])
      let saved = true
      try {
        kept.set(C, true)
      } catch {
        saved = false
      }
      assert.equal(kept.isLost(), true, what)
      assert.equal(kept.has(C), saved, `${what}: memory agrees with the answer`)
      assert.equal(existsSync(file), false, `${what}: no complete list`)
      const again = createKeptCopies(dir)
      again.settle([])
      assert.equal(again.isLost(), true, `${what}: after a restart`)
      for (const hex of saved ? [A, B, C] : [A, B]) assert.ok(again.has(hex), `${what}: ${hex[0]}`)
    }
  }
})

test('while the list is lost, a save fails when the marker cannot be written', (t) => {
  const { dir, file, backup } = folder(t)
  writeFileSync(file, '')
  const write = (path, ...rest) =>
    path.endsWith('kept-copies.lost') ? full() : writeJsonState(path, ...rest)
  const kept = createKeptCopies(dir, { write })
  kept.settle([])
  assert.throws(() => kept.set(A, true), /no space/, 'no save without the marker')
  assert.equal(kept.has(A), false)
  assert.ok(!existsSync(backup) || !read(backup).includes(A))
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
