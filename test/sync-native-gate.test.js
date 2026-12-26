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
const ASSET_FILES = {
  'android-arm64': 'peartube_native_ffi-android-arm64.so',
  'android-arm64-dev': 'peartube_native_ffi-android-arm64-dev.so',
  'darwin-arm64': 'peartube_native_ffi-darwin-arm64.dylib',
  header: 'peartube_native.h'
}
const assets = (digit) =>
  Object.fromEntries(
    Object.entries(ASSET_FILES).map(([key, file]) => [key, { file, sha256: digit.repeat(64) }])
  )
// Loads the copied script so its ROOT and native.lock are the fixture repo's, points NATIVE_RAW at a
// directory laid out like raw.githubusercontent.com/<repo>/<commit>/JS_REF and REPO at one laid out
// like github.com/<repo>/releases/download/<tag>/ffi-manifest.json.
const HARNESS = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("sync_native", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.NATIVE_RAW = sys.argv[2]
mod.REPO = sys.argv[3]
sys.exit(mod.main(sys.argv[4:]))
`

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-native-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'repo')
  const native = join(dir, 'native')
  const releases = join(dir, 'releases')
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
      {
        release: 'ffi-ccccccccc',
        commit: BASE_RELEASE,
        abiVersion: 2,
        assets: assets('c'),
        ...fields
      },
      null,
      2
    )
  const port = (nativeCommit, jsRef) => {
    mkdirSync(join(native, nativeCommit), { recursive: true })
    writeFileSync(join(native, nativeCommit, 'JS_REF'), `${jsRef}\n`)
  }
  // A published release: its ffi-manifest.json, and JS_REF at its peartube-native commit.
  const publish = (tag, nativeCommit, jsRef, digit) => {
    const dest = join(releases, 'releases', 'download', tag)
    mkdirSync(dest, { recursive: true })
    const files = Object.fromEntries(
      Object.values(ASSET_FILES).map((file) => [file, digit.repeat(64)])
    )
    const manifest = { commit: nativeCommit, jsRef, abiVersion: 2, assets: files }
    writeFileSync(join(dest, 'ffi-manifest.json'), JSON.stringify(manifest))
    port(nativeCommit, jsRef)
  }
  const spawn = (env, ...args) =>
    spawnSync(
      'python3',
      [
        '-B',
        '-c',
        HARNESS,
        join(repo, 'sync-native.py'),
        pathToFileURL(native).href,
        pathToFileURL(releases).href,
        'check',
        ...args
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        env
      }
    )
  // The test runner itself can run in Actions, where GITHUB_EVENT_PATH would hand the fixture a real
  // pull request body: the fixture sets it, empty unless a test supplies one.
  const check = (...args) => spawn({ ...process.env, GITHUB_EVENT_PATH: '' }, ...args)
  const checkJustified = (body, ...args) => {
    const event = join(dir, 'event.json')
    writeFileSync(event, JSON.stringify({ pull_request: { body } }))
    return spawn({ ...process.env, GITHUB_EVENT_PATH: event }, ...args)
  }

  git('init', '-q', '-b', 'main')
  const first = commit({ 'src/a.js': 'a1\n', 'src/b.js': 'b1\n', 'README.md': 'r1\n' }, 'app')
  publish('ffi-ccccccccc', BASE_RELEASE, first, 'c')
  const base = commit({ 'native.lock': lock({ jsRef: first }) }, 'pin')
  return { git, commit, lock, port, publish, check, checkJustified, first, base }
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

test('editing commit and jsRef while keeping the old release and assets fails', (t) => {
  const { commit, lock, port, check, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NEW_RELEASE, changed)
  commit(
    { 'native.lock': lock({ commit: NEW_RELEASE, jsRef: changed }) },
    'point the lock at a new commit, keep the old binaries'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /native\.lock does not match release ffi-ccccccccc's ffi-manifest\.json in commit, jsRef;/
  )
})

test('asset hashes that differ from the release manifest fail', (t) => {
  const { commit, lock, publish, check, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  publish('ffi-bbbbbbbbb', NEW_RELEASE, changed, 'b')
  commit(
    {
      'native.lock': lock({
        release: 'ffi-bbbbbbbbb',
        commit: NEW_RELEASE,
        jsRef: changed,
        assets: assets('d')
      })
    },
    'pin with the wrong hashes'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /native\.lock does not match release ffi-bbbbbbbbb's ffi-manifest\.json in assets;/
  )
})

test('a new release whose JS_REF is not the lock jsRef fails', (t) => {
  const { commit, lock, port, publish, check, first, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  publish('ffi-bbbbbbbbb', NEW_RELEASE, changed, 'b')
  port(NEW_RELEASE, first)
  commit(
    {
      'native.lock': lock({
        release: 'ffi-bbbbbbbbb',
        commit: NEW_RELEASE,
        jsRef: changed,
        assets: assets('b')
      })
    },
    'pin a release whose commit ports older JS'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /jsRef [0-9a-f]{9} is not release ffi-bbbbbbbbb's JS_REF [0-9a-f]{9} \(peartube-native bbbbbbbbb\)/
  )
})

test('a contract change with a coherent pin of a release whose JS_REF has it passes', (t) => {
  const { commit, lock, publish, check, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  publish('ffi-bbbbbbbbb', NEW_RELEASE, changed, 'b')
  commit(
    {
      'native.lock': lock({
        release: 'ffi-bbbbbbbbb',
        commit: NEW_RELEASE,
        jsRef: changed,
        assets: assets('b')
      })
    },
    'pin the matching release'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /\(release ffi-bbbbbbbbb\) matches every changed contract file/)
})

test('a contract change paired with a pending native port passes, in the PR and on main', (t) => {
  const { git, commit, lock, port, check, checkJustified, first, base } = fixture(t)
  git('checkout', '-q', '-b', 'feature')
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NATIVE_COMMIT, changed)
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair'
  )

  const pr = checkJustified(
    `Pending-jsRef: ${changed.slice(0, 9)} is an unmerged app commit; it moves to app main when this change lands.\n`,
    '--pr',
    base
  )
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

test('a lock-only PR with a partial pin fails', (t) => {
  const { commit, lock, port, check, base } = fixture(t)
  port(NEW_RELEASE, base)
  commit(
    { 'native.lock': lock({ commit: NEW_RELEASE, jsRef: base }) },
    'point the lock at a new commit, keep the old binaries'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /native\.lock does not match release ffi-ccccccccc's ffi-manifest\.json in commit, jsRef;/
  )
})

test('a lock-only PR with a coherent pin passes', (t) => {
  const { commit, lock, publish, check, base } = fixture(t)
  publish('ffi-bbbbbbbbb', NEW_RELEASE, base, 'b')
  commit(
    {
      'native.lock': lock({
        release: 'ffi-bbbbbbbbb',
        commit: NEW_RELEASE,
        jsRef: base,
        assets: assets('b')
      })
    },
    'pin a release'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /changes no engine contract file/)
})

test('a pending port does not excuse a partial pin in the same PR', (t) => {
  const { commit, lock, port, check, first, base } = fixture(t)
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NATIVE_COMMIT, changed)
  commit(
    {
      'native.lock': lock({
        commit: NEW_RELEASE,
        jsRef: first,
        pending: { commit: NATIVE_COMMIT, pr: 1 }
      })
    },
    'pair, and point the lock at a commit the release does not have'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(
    res.stderr,
    /native\.lock does not match release ffi-ccccccccc's ffi-manifest\.json in commit;/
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

test('a pending JS_REF off app main needs the pull request justification', (t) => {
  const { git, commit, lock, port, checkJustified, first, base } = fixture(t)
  git('checkout', '-q', '-b', 'feature')
  const changed = commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NATIVE_COMMIT, changed)
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair'
  )

  const bare = checkJustified('', '--pr', base)
  assert.equal(bare.status, 1, bare.stdout + bare.stderr)
  assert.match(
    bare.stderr,
    new RegExp(`native\\.lock pending JS_REF ${changed.slice(0, 9)} is not on app main`)
  )

  const nullBody = checkJustified(null, '--pr', base)
  assert.equal(nullBody.status, 1, nullBody.stdout + nullBody.stderr)

  const otherFullSha = changed.slice(0, 9) + (changed[9] === '0' ? '1' : '0') + changed.slice(10)
  for (const bad of [
    `No-Pending-jsRef: ${changed.slice(0, 9)} domain\n`,
    `Pending-jsRef: ${changed.slice(0, 9)} domain\n`,
    `Pending-jsRef: x${changed.slice(0, 9)}x main\n`,
    `Pending-jsRef: ${otherFullSha} moves to app main\n`,
    `Pending-jsRef:\n${changed.slice(0, 9)} moves to app main\n`,
    `Example error: "Pending-jsRef: ${changed.slice(0, 9)} moves to app main"\n`
  ]) {
    const res = checkJustified(bad, '--pr', base)
    assert.equal(res.status, 1, `should reject ${JSON.stringify(bad)}: ${res.stdout}${res.stderr}`)
  }

  const justified = checkJustified(
    `Pending-jsRef: ${changed.slice(0, 9)} is an unmerged app commit; it moves to app main when this change lands.\n`,
    '--pr',
    base
  )
  assert.equal(justified.status, 0, justified.stdout + justified.stderr)

  // A CRLF-terminated justification line in the pull request body is as valid as an LF one: `\r` is
  // the line separator, not part of the line. This regression is red on the immediate parent
  // ff1f0b34a, which added the parser - only the CRLF body was rejected there, the LF body passed;
  // the merge base ad5de161 predates the parser and is not a baseline for it.
  const justifiedCrlf = checkJustified(
    `Pending-jsRef: ${changed.slice(0, 9)} is an unmerged app commit; it moves to app main when this change lands.\r\nDetails\r\n`,
    '--pr',
    base
  )
  assert.equal(justifiedCrlf.status, 0, justifiedCrlf.stdout + justifiedCrlf.stderr)
})

test('a lock-only PR that sets an off-main or invalid pending JS_REF fails without justification', (t) => {
  const { git, commit, lock, port, checkJustified, first, base } = fixture(t)
  git('checkout', '-q', '-b', 'side')
  const offMain = commit({ 'src/a.js': 'a2\n' }, 'off main')
  git('checkout', '-q', 'main')
  git('checkout', '-q', '-b', 'lock-only')

  port(NATIVE_COMMIT, offMain)
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pending-only lock change'
  )
  const bare = checkJustified('', '--pr', base)
  assert.equal(bare.status, 1, bare.stdout + bare.stderr)

  const ok = checkJustified(
    `Pending-jsRef: ${offMain.slice(0, 9)} is an unmerged app commit; it moves to app main when this change lands.\n`,
    '--pr',
    base
  )
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)

  port(NATIVE_COMMIT, 'not-a-commit')
  const badRef = checkJustified('', '--pr', base)
  assert.equal(badRef.status, 1, badRef.stdout + badRef.stderr)

  port(NATIVE_COMMIT, 'f'.repeat(40))
  const absent = checkJustified('', '--pr', base)
  assert.equal(absent.status, 1, absent.stdout + absent.stderr)
})

test('a pending JS_REF that is not an app commit fails', (t) => {
  const { git, commit, lock, port, check, first, base } = fixture(t)
  git('checkout', '-q', '-b', 'feature')
  commit({ 'src/a.js': 'a2\n' }, 'change a')
  port(NATIVE_COMMIT, 'not-a-commit')
  commit(
    { 'native.lock': lock({ jsRef: first, pending: { commit: NATIVE_COMMIT, pr: 1 } }) },
    'pair with a branch name'
  )
  const res = check('--pr', base)
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(res.stderr, /JS_REF is not a full app commit hash: 'not-a-commit'/)
})

test('a jsRef off app main fails in every mode, naming the field, the commit and app main', (t) => {
  const { git, commit, lock, check, base } = fixture(t)
  git('checkout', '-q', '-b', 'side')
  const side = commit({ 'src/a.js': 'a2\n' }, 'off main')
  git('checkout', '-q', 'main')
  commit({ 'native.lock': lock({ jsRef: side }) }, 'pin a commit off main')
  const message = new RegExp(
    `native\\.lock jsRef ${side.slice(0, 9)} is not an ancestor of app main`
  )
  for (const args of [[], ['--strict'], ['--main'], ['--pr', base]]) {
    const res = check(...args)
    assert.equal(res.status, 1, `${args.join(' ')}: ${res.stdout}${res.stderr}`)
    assert.match(res.stderr, message)
  }
})

test('a jsRef missing from history is a clear error', (t) => {
  const { commit, lock, check, base } = fixture(t)
  const missing = 'f'.repeat(40)
  commit(
    { 'src/a.js': 'a2\n', 'native.lock': lock({ jsRef: missing }) },
    'pin a commit this repo lacks'
  )
  // Every mode fails: a check must not pass when the pin it checks is absent, plain mode included.
  for (const args of [[], ['--strict'], ['--main'], ['--pr', base]]) {
    const res = check(...args)
    assert.equal(res.status, 1, res.stdout + res.stderr)
    assert.match(
      res.stderr,
      new RegExp(`native\\.lock jsRef ${missing} is not in this checkout's history`)
    )
  }
})

test('a present jsRef on app main with no contract change passes in plain mode', (t) => {
  const { check } = fixture(t)
  const res = check()
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /engine contract unchanged since jsRef/)
})
