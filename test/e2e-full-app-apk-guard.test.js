import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../android/e2e-full-app.mjs', import.meta.url))
const PKG = 'com.peartube.app.dev.firstrun'
const VALID = [`package: name='${PKG}' versionCode='1' versionName='0.5.0'`, 'application-debuggable']

// Runs the script with fake aapt and adb only. The fake adb logs its arguments and fails, so no device is reached.
function run (t, badging, { aaptExit = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-e2e-apk-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  const out = join(dir, 'out')
  mkdirSync(bin)
  mkdirSync(out)
  writeFileSync(join(out, 'keep'), '')
  const fake = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, `${name}.log`)}"\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  if (badging) fake('aapt', `printf '%s\\n' ${badging.map(line => `"${line}"`).join(' ')}\nexit ${aaptExit}`)
  fake('adb', 'exit 1')
  const apk = join(dir, 'app.apk')
  const res = spawnSync(process.execPath, [SCRIPT, '--serial', 'SERIAL1', '--apk', apk, '--out', out], {
    env: { PATH: bin },
    encoding: 'utf8',
    timeout: 30_000
  })
  const log = name => existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), 'utf8').trim().split('\n') : []
  return { res, apk, aapt: log('aapt'), adb: log('adb'), outKept: existsSync(join(out, 'keep')) }
}

function assertRefused (r, message) {
  assert.notEqual(r.res.status, 0)
  assert.match(r.res.stderr, message)
  assert.deepEqual(r.adb, [], 'no adb command may run')
  assert.ok(r.outKept, 'the output folder must stay untouched')
}

test('a debuggable isolated test APK passes the check before the first device command', t => {
  const r = run(t, VALID)
  assert.deepEqual(r.aapt, [`dump badging ${r.apk}`])
  assert.doesNotMatch(r.res.stderr, /Refusing/)
  assert.equal(r.adb[0], '-s SERIAL1 shell getprop ro.product.model')
  assert.equal(r.outKept, false, 'the run clears its output folder after the check')
})

test('a missing aapt refuses the run before any device command', t => {
  assertRefused(run(t, null), /aapt/)
})

test('an aapt failure refuses the run before any device command', t => {
  assertRefused(run(t, ['ERROR: dump failed'], { aaptExit: 1 }), /aapt/)
})

test('another package refuses the run before any device command', t => {
  assertRefused(run(t, ["package: name='com.peartube.app.dev' versionCode='1'", 'application-debuggable']), /found com\.peartube\.app\.dev\./)
})

test('a test APK without the debuggable flag refuses the run', t => {
  assertRefused(run(t, [VALID[0]]), /expected one debuggable/)
})

test('an APK with no package line or with two package lines refuses the run', t => {
  assertRefused(run(t, ['application-debuggable']), /found none/)
  assertRefused(run(t, [...VALID, "package: name='com.peartube.app.dev'"]), /found com\.peartube\.app\.dev\.firstrun, com\.peartube\.app\.dev\./)
})
