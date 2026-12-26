import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { junitVerdict } from '../scripts/ci-proof.mjs'

// Kotlin unit test proofs. test/ci-proof.test.js covers the Node test proofs with the same verdict rules.

const SCRIPT = fileURLToPath(new URL('../scripts/ci-proof.mjs', import.meta.url))
const ID = {
  GIT_AUTHOR_NAME: 'Proof Test',
  GIT_AUTHOR_EMAIL: 'proof@example.invalid',
  GIT_COMMITTER_NAME: 'Proof Test',
  GIT_COMMITTER_EMAIL: 'proof@example.invalid'
}
const row = (file, base, head, expected = 'fails by assertion') =>
  `${file} | ${expected} | ${base} | ${head}`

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-proof-test-'))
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

// Stands in for the fixture's Gradle wrapper. Like kotlinc, one unresolved key fails the whole module and writes no
// report. Each test class holds one case: `// expect key=value`, `// throws Type`, or `// ignored`.
// Like Gradle, buildSrc is its own build: only `-p buildSrc test` runs it, and its reports go to test-results/test.
const FAKE_GRADLE = `const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const p = args.indexOf('-p');
const mod = p >= 0 ? args[p + 1] : (args.find(a => a.startsWith(':')) || '::').split(':')[1];
const task = p >= 0 ? 'test' : 'testDebugUnitTest';
if (p < 0 ? mod === 'buildSrc' || !args.includes(':' + mod + ':testDebugUnitTest') : !args.includes('test')) { console.log('Task not found'); process.exit(1); }
const classes = args.filter((a, i) => args[i - 1] === '--tests');
const root = path.join(__dirname, mod);
const values = Object.fromEntries(fs.readFileSync(path.join(root, 'src/main/values.txt'), 'utf8').trim().split('\\n').map(l => l.split('=')));
const dir = path.join(root, 'src/test/kotlin');
const sources = fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.kt')).map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
for (const s of sources) for (const [, k] of s.matchAll(/^\\/\\/ expect (\\w+)=/gm)) if (!(k in values)) { console.log('e: Unresolved reference: ' + k); process.exit(1); }
if (values.noreport) { console.log('FAILURE: Build failed with an exception.'); process.exit(1); }
const out = path.join(root, 'build/test-results', task);
fs.mkdirSync(out, { recursive: true });
let ran = 0, failed = false;
for (const cls of classes) {
  const src = sources.find(s => cls === s.match(/^package (\\S+)/m)[1] + '.' + (s.match(/^class (\\w+)/m) || [])[1]);
  const step = src && src.match(/^\\/\\/ (expect|throws|ignored) ?(\\S*)/m);
  if (!step) continue;
  ran++;
  let body = '';
  if (step[1] === 'ignored') body = '<skipped/>';
  else if (step[1] === 'throws') body = '<failure message="boom" type="' + step[2] + '">' + step[2] + '</failure>';
  else if (values[step[2].split('=')[0]] !== step[2].split('=')[1]) body = '<failure message="expected" type="java.lang.AssertionError">java.lang.AssertionError</failure>';
  failed ||= body.startsWith('<failure');
  fs.writeFileSync(path.join(out, 'TEST-' + cls + '.xml'), '<testsuite><testcase name="t" classname="' + cls + '">' + body + '</testcase></testsuite>');
}
if (!ran) { console.log('No tests found for given includes'); process.exit(1); }
if (values.killed) process.kill(process.pid, 'SIGKILL');
if (values.flood) { process.stdout.write('x'.repeat(65 << 20), () => process.exit(1)); return; }
if (values.broken) { console.log('FAILURE: Build failed with an exception.'); process.exit(1); }
// Gradle's own text when selected tests fail, as printed on a Linux runner.
if (failed) { console.error("FAILURE: Build failed with an exception.\\n\\n* What went wrong:\\nExecution failed for task '" + (p >= 0 ? ':test' : ':' + mod + ':testDebugUnitTest') + "'.\\n> There were failing tests. See the report at: file:///x/index.html"); process.exit(1); }
process.exit(0);
`
const kt = (cls, step) => `package fx\n\n${step}\nclass ${cls} {\n}\n`
function gradleFixture(t, modules) {
  const files = {
    'android/gradlew': '#!/bin/sh\nexec node "$(dirname "$0")/fake-gradle.cjs" "$@"\n',
    'android/fake-gradle.cjs': FAKE_GRADLE
  }
  for (const [mod, values] of Object.entries(modules))
    files[`android/${mod}/src/main/values.txt`] = values
  const fixture = setup(t, files)
  fs.chmodSync(path.join(fixture.root, 'android/gradlew'), 0o755)
  git(fixture.root, ['update-index', '--chmod=+x', 'android/gradlew'])
  git(fixture.root, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'executable wrapper'])
  return { ...fixture, base: git(fixture.root, ['rev-parse', 'HEAD']).trim() }
}

test('Kotlin unit tests prove through Gradle: assertion on base, pass on head', (t) => {
  const { root, base } = gradleFixture(t, { app: 'v=1\n' })
  const headFiles = {
    'android/app/src/main/values.txt': 'v=2\n',
    'android/app/src/test/kotlin/fx/ProofTest.kt': kt('ProofTest', '// expect v=2'),
    'android/app/src/test/kotlin/fx/Fakes.kt': kt(
      'Fakes',
      '// throws java.lang.IllegalStateException'
    )
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  const r = run(root, [base, head])
  expect(r, 0, row('android/app/src/test/kotlin/fx/ProofTest.kt', 'assertion failure', 'pass'))
  assert.ok(!r.out.includes('Fakes.kt'), 'a helper without the Test.kt suffix is not a proof file')
})

test('Kotlin negative controls never prove; Passes-on-main still applies', (t) => {
  const { root } = gradleFixture(t, { app: 'v=1\nw=1\n', tv: 'v=1\n' })
  write(root, { 'android/app/src/test/kotlin/fx/OldTest.kt': kt('OldTest', '// expect v=1') })
  const before = commit(root, 'old test', ['android/app/src/test/kotlin/fx/OldTest.kt'])
  const headFiles = {
    'android/app/src/main/values.txt': 'v=2\nw=1\n',
    'android/app/src/test/kotlin/fx/BasePassTest.kt': kt('BasePassTest', '// expect w=1'),
    'android/app/src/test/kotlin/fx/HeadFailTest.kt': kt('HeadFailTest', '// expect v=3'),
    'android/app/src/test/kotlin/fx/ThrowsTest.kt': kt(
      'ThrowsTest',
      '// throws java.lang.IllegalStateException'
    ),
    'android/app/src/test/kotlin/fx/IgnoredTest.kt': kt('IgnoredTest', '// ignored'),
    'android/app/src/test/kotlin/fx/NoClassTest.kt': 'package fx\n\nfun helper() = 1\n',
    'android/tv/src/main/values.txt': 'v=1\nn=1\n',
    'android/tv/src/test/kotlin/fx/NewApiTest.kt': kt('NewApiTest', '// expect n=1')
  }
  write(root, headFiles)
  git(root, ['rm', '-q', '--', 'android/app/src/test/kotlin/fx/OldTest.kt'])
  const head = commit(root, 'head', Object.keys(headFiles))
  const removed =
    'Unrunnable: android/app/src/test/kotlin/fx/OldTest.kt -- removed with the fixture it duplicated\n'
  // The deletion is a change of its own: with no disposition the driver stops before the rows.
  expect(
    run(root, [], event(root, '', before, head)),
    1,
    'No disposition for android/app/src/test/kotlin/fx/OldTest.kt'
  )
  const r = run(root, [], event(root, removed, before, head))
  expect(
    r,
    1,
    row('android/app/src/test/kotlin/fx/BasePassTest.kt', 'pass', 'pass'),
    row('android/app/src/test/kotlin/fx/HeadFailTest.kt', 'assertion failure', 'assertion failure'),
    row('android/app/src/test/kotlin/fx/ThrowsTest.kt', 'other failure', 'other failure'),
    row('android/app/src/test/kotlin/fx/IgnoredTest.kt', 'no genuine pass', 'no genuine pass'),
    row('android/app/src/test/kotlin/fx/NoClassTest.kt', 'no genuine pass', 'no genuine pass'),
    row('android/tv/src/test/kotlin/fx/NewApiTest.kt', 'compile error', 'pass')
  )
  for (const name of ['BasePass', 'HeadFail', 'Throws', 'Ignored', 'NoClass']) {
    assert.ok(r.out.includes(`MISMATCH android/app/src/test/kotlin/fx/${name}Test.kt`), name)
  }
  assert.ok(r.out.includes('MISMATCH android/tv/src/test/kotlin/fx/NewApiTest.kt'))
  assert.ok(!r.out.includes('OldTest.kt |'), 'a deleted test is not a proof file')
  const exempt = run(
    root,
    [],
    event(
      root,
      removed + 'Passes-on-main: android/app/src/test/kotlin/fx/BasePassTest.kt -- guards w',
      before,
      head
    )
  )
  expect(
    exempt,
    1,
    row('android/app/src/test/kotlin/fx/BasePassTest.kt', 'pass', 'pass', 'passes (Passes-on-main)')
  )
  assert.ok(!exempt.out.includes('MISMATCH android/app/src/test/kotlin/fx/BasePassTest.kt'))
  const typo = run(
    root,
    [],
    event(
      root,
      removed +
        'Passes-on-main: android/app/src/test/kotlin/fx/BasePassTest.kt, android/app/src/test/kotlin/fx/TypoTest.kt',
      before,
      head
    )
  )
  expect(
    typo,
    1,
    'Ignoring invalid exception',
    'MISMATCH ' + row('android/app/src/test/kotlin/fx/BasePassTest.kt', 'pass', 'pass')
  )
})

test('JUnit reports: only assertion types prove a failure; skips never pass', () => {
  const report = (...cases) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="c" tests="${cases.length}">\n${cases.join('\n')}\n</testsuite>\n`
  const pass = '  <testcase name="ok" classname="c" time="0.01"/>'
  const fail = (type) =>
    `  <testcase name="f" classname="c" time="0.01">\n    <failure message="expected:&lt;1&gt;" type="${type}">${type}: x\n\tat c.f(C.kt:1)</failure>\n  </testcase>`
  const skip = '  <testcase name="s" classname="c" time="0.0">\n    <skipped/>\n  </testcase>'
  assert.equal(junitVerdict([report(pass)]), 'pass')
  assert.equal(
    junitVerdict([report(pass, fail('org.junit.ComparisonFailure'))]),
    'assertion failure'
  )
  assert.equal(
    junitVerdict([
      report(fail('java.lang.AssertionError')),
      report(fail('kotlin.UninitializedPropertyAccessException'))
    ]),
    'assertion failure + other failure'
  )
  assert.equal(
    junitVerdict([
      report(
        '  <testcase name="e" classname="c"><error type="java.io.IOException">x</error></testcase>'
      )
    ]),
    'other failure'
  )
  assert.equal(
    junitVerdict([
      report('  <testcase name="e" classname="c"><failure message="no type">x</failure></testcase>')
    ]),
    'other failure'
  )
  assert.equal(junitVerdict([report(skip)]), 'no genuine pass')
  assert.equal(junitVerdict([]), 'no genuine pass')
})

test('a failed base build never proves, even with clean or missing reports', (t) => {
  // App: Gradle writes passing reports, then fails. TV: Gradle fails before any test runs.
  const { root, base } = gradleFixture(t, { app: 'v=1\nbroken=1\n', tv: 'v=1\nnoreport=1\n' })
  const headFiles = {
    'android/app/src/main/values.txt': 'v=1\n',
    'android/app/src/test/kotlin/fx/CleanReportTest.kt': kt('CleanReportTest', '// expect v=1'),
    'android/tv/src/main/values.txt': 'v=1\n',
    'android/tv/src/test/kotlin/fx/NoRunTest.kt': kt('NoRunTest', '// expect v=1')
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [base, head]),
    1,
    'MISMATCH ' + row('android/app/src/test/kotlin/fx/CleanReportTest.kt', 'other failure', 'pass'),
    'MISMATCH ' + row('android/tv/src/test/kotlin/fx/NoRunTest.kt', 'incomplete run', 'pass')
  )
})

test('Gradle killed or failing after assertion reports never proves; its reports are not read', (t) => {
  // App: Gradle writes an assertion report, then dies by a signal. TV: it writes one, then overruns the
  // output buffer, which is a spawn error.
  const { root, base } = gradleFixture(t, { app: 'v=1\nkilled=1\n', tv: 'v=1\nflood=1\n' })
  const headFiles = {
    'android/app/src/main/values.txt': 'v=2\n',
    'android/app/src/test/kotlin/fx/KilledTest.kt': kt('KilledTest', '// expect v=2'),
    'android/tv/src/main/values.txt': 'v=2\n',
    'android/tv/src/test/kotlin/fx/FloodTest.kt': kt('FloodTest', '// expect v=2')
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [base, head]),
    1,
    'MISMATCH ' + row('android/app/src/test/kotlin/fx/KilledTest.kt', 'incomplete run', 'pass'),
    'MISMATCH ' + row('android/tv/src/test/kotlin/fx/FloodTest.kt', 'incomplete run', 'pass')
  )
})

test('a base Gradle that cannot start never proves, even with a committed assertion report', (t) => {
  // The spawn fails with EACCES: an error with no signal. The report in the tree is not from this run.
  const { root } = gradleFixture(t, { app: 'v=1\n' })
  const report = 'android/app/build/test-results/testDebugUnitTest/TEST-fx.StartTest.xml'
  write(root, {
    [report]:
      '<testsuite><testcase name="t" classname="fx.StartTest"><failure message="expected" type="java.lang.AssertionError">java.lang.AssertionError</failure></testcase></testsuite>'
  })
  fs.chmodSync(path.join(root, 'android/gradlew'), 0o644)
  git(root, ['update-index', '--chmod=-x', 'android/gradlew'])
  const base = commit(root, 'no runnable wrapper', [report, 'android/gradlew'])
  const headFiles = {
    'android/app/src/main/values.txt': 'v=2\n',
    'android/app/src/test/kotlin/fx/StartTest.kt': kt('StartTest', '// expect v=2')
  }
  write(root, headFiles)
  fs.chmodSync(path.join(root, 'android/gradlew'), 0o755)
  git(root, ['update-index', '--chmod=+x', 'android/gradlew'])
  const head = commit(root, 'head', [...Object.keys(headFiles), 'android/gradlew'])
  expect(
    run(root, [base, head]),
    1,
    'MISMATCH ' + row('android/app/src/test/kotlin/fx/StartTest.kt', 'incomplete run', 'pass')
  )
})

test('buildSrc tests run as -p buildSrc test and prove from test-results/test', (t) => {
  const { root, base } = gradleFixture(t, { buildSrc: 'v=1\nw=1\n' })
  const fix = {
    'android/buildSrc/src/main/values.txt': 'v=2\nw=1\n',
    'android/buildSrc/src/test/kotlin/fx/ProofTest.kt': kt('ProofTest', '// expect v=2')
  }
  write(root, fix)
  const head = commit(root, 'fix', Object.keys(fix))
  expect(
    run(root, [base, head]),
    0,
    row('android/buildSrc/src/test/kotlin/fx/ProofTest.kt', 'assertion failure', 'pass')
  )
  write(root, {
    'android/buildSrc/src/test/kotlin/fx/BasePassTest.kt': kt('BasePassTest', '// expect w=1')
  })
  const more = commit(root, 'base pass', ['android/buildSrc/src/test/kotlin/fx/BasePassTest.kt'])
  const r = run(root, [base, more])
  expect(
    r,
    1,
    row('android/buildSrc/src/test/kotlin/fx/ProofTest.kt', 'assertion failure', 'pass'),
    'MISMATCH ' + row('android/buildSrc/src/test/kotlin/fx/BasePassTest.kt', 'pass', 'pass')
  )
  assert.ok(!r.out.includes('MISMATCH android/buildSrc/src/test/kotlin/fx/ProofTest.kt'))
})

test('a Kotlin test that does not compile on base is never a proof', (t) => {
  const { root, base } = gradleFixture(t, { app: 'v=1\n' })
  const headFiles = {
    'android/app/src/main/values.txt': 'v=1\nnext=2\n',
    'android/app/src/test/kotlin/fx/NewApiTest.kt': kt('NewApiTest', '// expect next=2')
  }
  write(root, headFiles)
  const head = commit(root, 'head', Object.keys(headFiles))
  expect(
    run(root, [base, head]),
    1,
    'MISMATCH ' + row('android/app/src/test/kotlin/fx/NewApiTest.kt', 'compile error', 'pass')
  )
})
