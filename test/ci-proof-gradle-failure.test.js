import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

// A Kotlin assertion report proves only when failed tests are the one failure of its Gradle run.
// test/ci-proof-kotlin.test.js covers the other Kotlin proof rules.

const SCRIPT = fileURLToPath(new URL('../scripts/ci-proof.mjs', import.meta.url))
const ID = {
  GIT_AUTHOR_NAME: 'Proof Test',
  GIT_AUTHOR_EMAIL: 'proof@example.invalid',
  GIT_COMMITTER_NAME: 'Proof Test',
  GIT_COMMITTER_EMAIL: 'proof@example.invalid'
}

// Stands in for Gradle: unless v=2, each selected class fails, by a runner error if its name has `Runner` and
// by assertion otherwise. Then the run ends as `mode` says. The failure texts are the ones Gradle 8.14 printed
// on a Linux runner, except `extra`, `liar` and `stray`, which no real run printed: they stand for output that
// only looks like a run where the selected tests failed.
const FAKE_GRADLE = `const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const mod = args.find(a => a.startsWith(':')).split(':')[1];
const root = path.join(__dirname, mod);
const values = Object.fromEntries(fs.readFileSync(path.join(root, 'src/main/values.txt'), 'utf8').trim().split('\\n').map(l => l.split('=')));
const out = path.join(root, 'build/test-results/testDebugUnitTest');
fs.mkdirSync(out, { recursive: true });
let failed = false;
for (const cls of args.filter((a, i) => args[i - 1] === '--tests')) {
  const type = cls.includes('Runner') ? 'java.lang.IllegalStateException' : 'java.lang.AssertionError';
  const body = values.v === '2' ? '' : '<failure message="expected" type="' + type + '">' + type + '</failure>';
  failed ||= body !== '';
  fs.writeFileSync(path.join(out, 'TEST-' + cls + '.xml'), '<testsuite><testcase name="t" classname="' + cls + '">' + body + '</testcase></testsuite>');
}
if (values.mode === 'stray') fs.writeFileSync(path.join(out, 'TEST-Gradle Test Executor 1.xml'), '<testsuite><testcase name="t" classname="Gradle Test Executor 1"><error type="org.gradle.api.internal.tasks.testing.TestSuiteExecutionException">Could not complete execution</error></testcase></testsuite>');
const wrong = (task, why) => "* What went wrong:\\nExecution failed for task '" + task + "'.\\n> " + why;
const tests = wrong(':' + mod + ':testDebugUnitTest', 'There were failing tests. See the report at: file:///x/index.html');
const crash = wrong(':' + mod + ':testDebugUnitTest', "Process 'Gradle Test Executor 1' finished with non-zero exit value 3");
const one = (block) => 'FAILURE: Build failed with an exception.\\n\\n' + block + '\\n\\nBUILD FAILED in 1s';
const rule = '\\n\\n==============================================================================\\n\\n';
const text = {
  crash: one(crash),
  second: 'FAILURE: Build completed with 2 failures.\\n\\n1: Task failed with an exception.\\n-----------\\n' + tests + rule + '2: Task failed with an exception.\\n-----------\\n' + crash + rule + 'BUILD FAILED in 1s',
  extra: one(tests) + '\\n\\n' + one(crash),
  liar: one(tests),
  stray: one(tests)
}[values.mode] ?? (failed ? one(tests) : '');
console.error(text);
process.exit(text ? 1 : 0);
`

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...ID }
  })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
function commit(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text, { mode: rel.endsWith('gradlew') ? 0o755 : 0o644 })
  }
  git(root, ['add', '--', ...Object.keys(files)])
  git(root, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'step'])
  return git(root, ['rev-parse', 'HEAD']).trim()
}

// Runs ci-proof on a PR that adds the given test classes in each module. On base every module has v=1 and its
// base mode; on head, v=2 and its head mode.
function proofRun(t, modules) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-proof-gradle-failure-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  git(root, ['init', '-q', '-b', 'main'])
  const entries = Object.entries(modules)
  const base = commit(root, {
    'android/fake-gradle.cjs': FAKE_GRADLE,
    'android/gradlew': '#!/bin/sh\nexec node "$(dirname "$0")/fake-gradle.cjs" "$@"\n',
    ...Object.fromEntries(
      entries.map(([mod, { base }]) => [
        `android/${mod}/src/main/values.txt`,
        `v=1\nmode=${base}\n`
      ])
    )
  })
  const head = commit(
    root,
    Object.fromEntries(
      entries.flatMap(([mod, { head, classes }]) => [
        [`android/${mod}/src/main/values.txt`, `v=2\nmode=${head}\n`],
        ...classes.map((cls) => [
          `android/${mod}/src/test/kotlin/fx/${cls}.kt`,
          `package fx\n\nclass ${cls} {\n}\n`
        ])
      ])
    )
  )
  const r = spawnSync(process.execPath, [SCRIPT, base, head], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  return { status: r.status, out, lines: out.split('\n') }
}
const row = (mod, cls, onBase, onHead) =>
  `android/${mod}/src/test/kotlin/fx/${cls}.kt | fails by assertion | ${onBase} | ${onHead}`

test('assertion reports prove only when failed tests are the one Gradle failure of the run', (t) => {
  const { status, out, lines } = proofRun(t, {
    // Only the failed tests: a genuine proof.
    app: { base: '', head: '', classes: ['AppTest'] },
    // The test JVM crashes after the assertion report is written.
    tv: { base: 'crash', head: '', classes: ['TvTest'] },
    // A second failed task, in Gradle's --continue format.
    wear: { base: 'second', head: '', classes: ['WearTest'] },
    // A second, separate failure block after the failed tests.
    auto: { base: 'extra', head: '', classes: ['AutoTest'] },
    // On head, the text says tests failed, but every report is clean.
    car: { base: '', head: 'liar', classes: ['CarTest'] }
  })
  assert.equal(status, 1, out)
  assert.ok(lines.includes(row('app', 'AppTest', 'assertion failure', 'pass')), out)
  assert.ok(lines.includes('MISMATCH ' + row('tv', 'TvTest', 'other failure', 'pass')), out)
  assert.ok(lines.includes('MISMATCH ' + row('wear', 'WearTest', 'other failure', 'pass')), out)
  assert.ok(lines.includes('MISMATCH ' + row('auto', 'AutoTest', 'other failure', 'pass')), out)
  assert.ok(
    lines.includes('MISMATCH ' + row('car', 'CarTest', 'assertion failure', 'other failure')),
    out
  )
})

test('a failed report that no selected class owns breaks the run; a selected class error does not', (t) => {
  const { status, out, lines } = proofRun(t, {
    // Beside the failed tests, Gradle writes a failed report for its test executor.
    app: { base: 'stray', head: '', classes: ['AppTest'] },
    // Another selected class fails by a runner error, as in a real Gradle run: the assertion still proves.
    tv: { base: '', head: '', classes: ['TvTest', 'TvRunnerTest'] }
  })
  assert.equal(status, 1, out)
  assert.ok(lines.includes('MISMATCH ' + row('app', 'AppTest', 'other failure', 'pass')), out)
  assert.ok(lines.includes(row('tv', 'TvTest', 'assertion failure', 'pass')), out)
  assert.ok(lines.includes('MISMATCH ' + row('tv', 'TvRunnerTest', 'other failure', 'pass')), out)
})
