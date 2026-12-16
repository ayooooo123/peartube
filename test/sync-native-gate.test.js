import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NATIVE_COMMIT = 'a'.repeat(40)
const NEW_RELEASE = 'b'.repeat(40)
const BASE_RELEASE = 'c'.repeat(40)
// Loads the copied script so its ROOT and native.lock are the fixture repo's, and points
// NATIVE_RAW at a directory laid out like raw.githubusercontent.com/<repo>/<commit>/JS_REF.
const HARNESS = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("sync_native", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.NATIVE_RAW = sys.argv[2]
sys.exit(mod.main(sys.argv[3:]))
`

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-native-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  const native = join(dir, 'native')
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(native)
  copyFileSync(join(ROOT, 'sync-native.py'), join(repo, 'sync-native.py'))
  const git = (...args) => {
    const res = spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args
      ],
      { cwd: repo, encoding: 'utf8' }
    )
    assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`)
    return res.stdout.trim()
  }
  const commit = (files, message) => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(repo, name), body)
    git('add', ...Object.keys(files))
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  const lock = (fields) =>
    JSON.stringify(
      { release: 'ffi-ccccccccc', commit: BASE_RELEASE, abiVersion: 2, ...fields },
      null,
      2
    )
  const port = (nativeCommit, jsRef) => {
    mkdirSync(join(native, nativeCommit), { recursive: true })
    writeFileSync(join(native, nativeCommit, 'JS_REF'), `${jsRef}\n`)
  }
  const check = (...args) =>
    spawnSync(
      'python3',
      [
        '-B',
        '-c',
        HARNESS,
        join(repo, 'sync-native.py'),
        pathToFileURL(native).href,
        'check',
        ...args
      ],
      {
        cwd: repo,
        encoding: 'utf8'
      }
    )

  git('init', '-q', '-b', 'main')
  const first = commit({ 'src/a.js': 'a1\n', 'src/b.js': 'b1\n', 'README.md': 'r1\n' }, 'app')
  port(BASE_RELEASE, first)
  const base = commit({ 'native.lock': lock({ jsRef: first }) }, 'pin')
  return { git, commit, lock, port, check, first, base }
}

test('a PR that changes no contract file passes', (t) => {
  const { commit, check, base } = fixture(t)
  commit({ 'README.md': 'r2\n' }, 'docs')
  const res = check('--pr', base)
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /changes no engine contract file/)
})

test('a contract change without its Rust port fails, naming the files and how to pair', (t) => {
  const { commit, check, base } = fixture(t)
  commit({ 'src/a.js': 'a2\n', 'README.md': 'r2\n' }, 'change a')
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stdout,
    /this PR changes engine contract files the Rust engine does not match:\n {2}src\/a\.js\n/
  )
  assert.doesNotMatch(res.stdout, /README|src\/b\.js/)
  assert.match(res.stdout, /"pending": \{"commit": "<full peartube-native hash>"/)
  assert.match(res.stdout, /sync-native\.py pin ffi-/)
})

test('editing only jsRef, with no new release behind it, fails', (t) => {
  const { commit, lock, check, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  commit({ 'native.lock': lock({ jsRef: changed }) }, 'hand-edit jsRef')
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /jsRef moved to [0-9a-f]{9} but release ffi-ccccccccc \(ccccccccc\) did not change/
  )
})

test('a new release whose JS_REF is not the lock jsRef fails', (t) => {
  const { commit, lock, port, check, first, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NEW_RELEASE, first)
  commit(
    { 'native.lock': lock({ release: 'ffi-bbbbbbbbb', commit: NEW_RELEASE, jsRef: changed }) },
    'pin a release that ports older JS'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /jsRef [0-9a-f]{9} is not release ffi-bbbbbbbbb's JS_REF [0-9a-f]{9} \(peartube-native bbbbbbbbb\)/
  )
})

test('a contract change pinned to a release whose JS_REF has it passes', (t) => {
  const { commit, lock, port, check, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NEW_RELEASE, changed)
  commit(
    { 'native.lock': lock({ release: 'ffi-bbbbbbbbb', commit: NEW_RELEASE, jsRef: changed }) },
    'pin the matching release'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /\(release ffi-bbbbbbbbb\) matches every changed contract file/)
})

test('a contract change paired with a pending native port passes, in the PR and on main', (t) => {
  const { git, commit, lock, port, check, first, base } = fixture(t)
  git('checkout', '-q', '-b', 'feature')
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NATIVE_COMMIT, changed)
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair'
  )

  const pr = check('--pr', base)
  assert.equal(pr.status, 0, pr.stdout + pr.stderr)
  assert.match(pr.stdout, /pending peartube-native aaaaaaaaa .*ports every changed contract file/)

  git('checkout', '-q', 'main')
  git('merge', '-q', '--squash', 'feature')
  git('commit', '-q', '-m', 'squash')
  const main = check('--main')
  assert.equal(main.status, 0, main.stdout + main.stderr)

  // A later contract change on main that the pending port does not cover turns main red.
  commit({ 'src/b.js': 'b2\n' }, 'change b')
  const drift = check('--main')
  assert.equal(drift.status, 1, drift.stdout + drift.stderr)
  assert.match(
    drift.stdout,
    /ports app commit [0-9a-f]{9}, which differs from HEAD in:\n {2}src\/b\.js\n/
  )
})

test('a pending port whose JS_REF predates the change fails', (t) => {
  const { commit, lock, port, check, first, base } = fixture(t)
  port(NATIVE_COMMIT, base)
  commit({ 'src/a.js': 'a2\n' }, 'change a')
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair with a stale port'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(res.stdout, /differs from HEAD in:\n {2}src\/a\.js\n/)
})

test('a pending commit that GitHub does not serve is a clear error', (t) => {
  const { commit, lock, check, first, base } = fixture(t)
  commit({ 'src/a.js': 'a2\n' }, 'change a')
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair with an unpushed port'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(res.stderr, /pending peartube-native commit aaaaaaaaa/)
})

test('a jsRef missing from history is a clear error', (t) => {
  const { commit, lock, check, base } = fixture(t)
  const missing = 'f'.repeat(40)
  commit(
    { 'src/a.js': 'a2\n', 'native.lock': lock({ jsRef: missing }) },
    'pin a commit this repo lacks'
  )
  for (const args of [['--main'], ['--pr', base]]) {
    const res = check(...args)
    assert.equal(res.status, 1, res.stdout + res.stderr)
    assert.match(
      res.stderr,
      new RegExp(`native\\.lock jsRef ${missing} is not in this checkout's history`)
    )
  }
})
