import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

// Declared dispositions for the proof driver: a changed test path the driver cannot run has to be named, and
// every declaration is validated before any early return. test/ci-proof.test.js covers the Node proofs.

const SCRIPT = fileURLToPath(new URL('../scripts/ci-proof.mjs', import.meta.url))
const ID = {
  GIT_AUTHOR_NAME: 'Proof Test',
  GIT_AUTHOR_EMAIL: 'proof@example.invalid',
  GIT_COMMITTER_NAME: 'Proof Test',
  GIT_COMMITTER_EMAIL: 'proof@example.invalid'
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...ID }
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
function write(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
}
function commit(root, message, paths) {
  if (paths.length) git(root, ['add', '--', ...paths])
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '-qm', message])
  return git(root, ['rev-parse', 'HEAD']).trim()
}
function setup(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-proof-disposition-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  git(root, ['init', '-q', '-b', 'main'])
  const all = {
    'package.json': '{"name":"fixture","version":"1.0.0","type":"module"}\n',
    'package-lock.json':
      '{"name":"fixture","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fixture","version":"1.0.0"}}}\n',
    ...files
  }
  write(root, all)
  return { root, base: commit(root, 'base', Object.keys(all)) }
}
function run(root, args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, ...env }
  })
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}
function event(root, body, base, head) {
  const file = path.join(root, '.event.json')
  fs.writeFileSync(
    file,
    JSON.stringify({ pull_request: { number: 7, body, base: { sha: base }, head: { sha: head } } })
  )
  return { GITHUB_EVENT_PATH: file }
}
function expect(r, code, ...needles) {
  assert.equal(r.code, code, r.out)
  for (const needle of needles) assert.ok(r.out.includes(needle), `${needle}\n${r.out}`)
}

test('a changed standalone .mjs test path needs a disposition; an android helper does not', (t) => {
  const { root, base } = setup(t, { 'src/a.js': 'export const value = 1;\n' })
  const headFiles = {
    'src/a.js': 'export const value = 2;\n',
    'android/app/src/test/kotlin/fx/Fakes.kt': 'package fx\n\nclass Fakes\n',
    'test/fixtures/v050-linked.mjs': 'export const value = 1;\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  const missing = run(root, [], event(root, 'No-proof: fixture only', base, head))
  expect(missing, 1, 'No proof or disposition for test/fixtures/v050-linked.mjs')
  assert.ok(!missing.out.includes('Fakes.kt'), missing.out)
  const named = run(
    root,
    [],
    event(
      root,
      'Unrunnable: test/fixtures/v050-linked.mjs -- run by node directly\nNo-proof: fixture only',
      base,
      head
    )
  )
  expect(named, 0)
  assert.ok(!named.out.includes('Fakes.kt'), named.out)
})

test('an iOS test change is named before a No-proof reason can accept it', (t) => {
  const { root, base } = setup(t, { 'ios/App.swift': 'let value = 1\n' })
  const headFiles = {
    'ios/App.swift': 'let value = 2\n',
    'ios/Tests/AppTests.swift': 'import XCTest\n\nfinal class AppTests: XCTestCase {}\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [], event(root, 'No-proof: iOS only', base, head)),
    1,
    'No proof or disposition for ios/Tests/AppTests.swift'
  )
  expect(
    run(
      root,
      [],
      event(
        root,
        'Unrunnable: ios/Tests/AppTests.swift -- needs Xcode and a simulator\nNo-proof: iOS only',
        base,
        head
      )
    ),
    0
  )
})

test('a tests-only change still names an unrunnable test path', (t) => {
  const { root, base } = setup(t, { 'test/fixtures/helper.mjs': 'export const value = 1;\n' })
  const headFiles = { 'test/fixtures/helper.mjs': 'export const value = 2;\n' }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [], event(root, '', base, head)),
    1,
    'No proof or disposition for test/fixtures/helper.mjs'
  )
  expect(
    run(
      root,
      [],
      event(root, 'Unrunnable: test/fixtures/helper.mjs -- run by node directly', base, head)
    ),
    0
  )
})

test('a disposition must name a changed path with the required syntax', (t) => {
  const { root, base } = setup(t, { 'ios/App.swift': 'let value = 1\n' })
  const headFiles = {
    'ios/App.swift': 'let value = 2\n',
    'ios/Tests/AppTests.swift': 'import XCTest\n\nfinal class AppTests: XCTestCase {}\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  for (const body of [
    'Unrunnable: ios/Tests/AppTests.swift',
    'Unrunnable: ios/Tests/AppTests.swift x',
    'Unrunnable: ios/Tests/Typo.swift -- names no changed path',
    'unrunnable: ios/Tests/AppTests.swift -- wrong directive',
    'Unrunnable: ios/Tests/AppTests.swift -- '
  ])
    expect(
      run(root, [], event(root, body, base, head)),
      1,
      'No proof or disposition for ios/Tests/AppTests.swift'
    )
})

test('a tests-only change to a runnable test does not exit 0', (t) => {
  const passing = `import test from 'node:test'\nimport assert from 'node:assert'\n\ntest('value', () => assert.equal(1, 1))\n`
  const { root, base } = setup(t, { 'test/mod.test.js': passing })
  const headFiles = { 'test/mod.test.js': `${passing}// touched\n` }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(run(root, [], event(root, '', base, head)), 1, 'MISMATCH test/mod.test.js')
  expect(
    run(
      root,
      [],
      event(
        root,
        'Passes-on-main: test/mod.test.js -- guards behaviour that already held',
        base,
        head
      )
    ),
    0
  )
})

test('an Unrunnable: disposition for a test never excuses an unrelated src change', (t) => {
  const { root, base } = setup(t, {})
  const headFiles = {
    'src/rate.js': 'export default 2;\n',
    'test/fixtures/v050-linked.mjs': 'export default 2;\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  // The named test is disposed of; the src change is not, so it still needs its own proof or No-proof reason.
  expect(
    run(
      root,
      [],
      event(root, 'Unrunnable: test/fixtures/v050-linked.mjs -- run by node directly', base, head)
    ),
    1,
    'Code changed without a new or modified test'
  )
  expect(
    run(
      root,
      [],
      event(
        root,
        'Unrunnable: test/fixtures/v050-linked.mjs -- run by node directly\nNo-proof: fixture only',
        base,
        head
      )
    ),
    0
  )
})

test('one malformed Unrunnable: line fails the body beside a well-formed one', (t) => {
  const { root, base } = setup(t, { 'test/fixtures/helper.mjs': 'export const value = 1;\n' })
  const headFiles = { 'test/fixtures/helper.mjs': 'export const value = 2;\n' }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(
      root,
      [],
      event(
        root,
        'Unrunnable: test/fixtures/helper.mjs -- run by node directly\n' +
          'Unrunnable: test/fixtures/ghost.mjs -- names nothing changed',
        base,
        head
      )
    ),
    1,
    'Invalid disposition'
  )
})

test('a deleted test path cannot fall into Skipping proof', (t) => {
  const passing = `import test from 'node:test'\nimport assert from 'node:assert'\n\ntest('value', () => assert.equal(1, 1))\n`
  const { root, base } = setup(t, { 'test/stream.test.js': passing })
  git(root, ['rm', '-q', '--', 'test/stream.test.js'])
  const head = commit(root, 'head', [])
  const bare = run(root, [], event(root, '', base, head))
  expect(bare, 1, 'test/stream.test.js')
  assert.ok(!bare.out.includes('Skipping proof'), bare.out)
  expect(
    run(
      root,
      [],
      event(
        root,
        'Unrunnable: test/stream.test.js -- removed; coverage moved to test/stream-v2.test.js',
        base,
        head
      )
    ),
    0
  )
})

test('an androidTest helper is exempt like a src/test helper', (t) => {
  const { root, base } = setup(t, {})
  const headFiles = {
    'android/app/src/androidTest/kotlin/x/Fakes.kt': 'package x\n\nclass Fakes\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  const r = run(root, [], event(root, 'No-proof: docs fixture', base, head))
  expect(r, 0)
  assert.ok(!r.out.includes('Fakes.kt'), r.out)
})

test('an androidTest helper does not excuse a src change beside it', (t) => {
  const { root, base } = setup(t, {})
  const headFiles = {
    'android/app/src/androidTest/kotlin/x/Fakes.kt': 'package x\n\nclass Fakes\n',
    'src/rate.js': 'export default 2;\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [], event(root, '', base, head)),
    1,
    'Code changed without a new or modified test'
  )
  expect(run(root, [], event(root, 'No-proof: docs fixture', base, head)), 0)
})

test('an androidTest instrumented suite is still demanded', (t) => {
  const { root, base } = setup(t, {})
  const headFiles = {
    'android/app/src/androidTest/kotlin/x/DeviceTest.kt': 'package x\n\nclass DeviceTest\n'
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(run(root, [], event(root, '', base, head)), 1, 'DeviceTest.kt')
  expect(
    run(
      root,
      [],
      event(
        root,
        'Unrunnable: android/app/src/androidTest/kotlin/x/DeviceTest.kt -- needs a device\nNo-proof: androidTest only',
        base,
        head
      )
    ),
    0
  )
})

test('a removed test path is named even beside a changed runnable test', (t) => {
  const passing = `import test from 'node:test'\nimport assert from 'node:assert'\n\ntest('value', () => assert.equal(1, 1))\n`
  const { root, base } = setup(t, { 'test/old.test.js': passing, 'test/mod.test.js': passing })
  write(root, { 'test/mod.test.js': `${passing}// touched\n` })
  git(root, ['rm', '-q', '--', 'test/old.test.js'])
  const head = commit(root, 'head', ['test/mod.test.js'])
  // A disposition disposes of exactly the path it names: a proof for test/mod.test.js never stands in for the
  // deleted test/old.test.js, so the deletion still has to be named.
  expect(
    run(
      root,
      [],
      event(
        root,
        'Passes-on-main: test/mod.test.js -- guards behaviour that already held',
        base,
        head
      )
    ),
    1,
    'No disposition for test/old.test.js'
  )
  expect(
    run(
      root,
      [],
      event(
        root,
        'Passes-on-main: test/mod.test.js -- guards behaviour that already held\n' +
          'Unrunnable: test/old.test.js -- removed with the fixture it duplicated',
        base,
        head
      )
    ),
    0
  )
})

test('a Passes-on-main: line names changed test files and a reason', (t) => {
  const passing = `import test from 'node:test'\nimport assert from 'node:assert'\n\ntest('value', () => assert.equal(1, 1))\n`
  const { root, base } = setup(t, { 'test/mod.test.js': passing })
  write(root, { 'test/mod.test.js': `${passing}// touched\n` })
  const head = commit(root, 'head', ['test/mod.test.js'])
  // A stray word or a nonexistent path is not the reason: the line names nothing, so the finding stays red.
  for (const body of [
    'Passes-on-main: test/mod.test.js x',
    'Passes-on-main: test/mod.test.js ios/Tests/Typo.swift',
    'Passes-on-main: test/mod.test.js, ios/Tests/Typo.swift -- a reason'
  ]) {
    const r = run(root, [], event(root, body, base, head))
    expect(r, 1, 'Ignoring invalid exception')
    assert.ok(r.out.includes('MISMATCH test/mod.test.js'), r.out)
  }
  // The positive control: a real path list and a real reason still exempts the test.
  for (const body of [
    'Passes-on-main: test/mod.test.js -- guards behaviour that already held',
    'Passes-on-main: test/mod.test.js — guards behaviour that already held'
  ])
    expect(run(root, [], event(root, body, base, head)), 0)
})
