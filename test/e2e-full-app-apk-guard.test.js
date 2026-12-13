import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../android/e2e-full-app.mjs', import.meta.url))
const PKG = 'com.peartube.app.dev.firstrun'
const VALID = [
  `package: name='${PKG}' versionCode='1' versionName='0.5.0'`,
  'application-debuggable'
]

const COMPONENT = `${PKG}/dev.dioxus.main.MainActivity`
const sh = (lines) => `printf '%s\\n' ${lines.map((line) => `"${line}"`).join(' ')}`

// Runs the script with fake aapt and adb only. By default the fake adb logs its arguments and fails, so no device is reached.
function run(t, badging, { aaptExit = 0, adb = 'exit 1' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-e2e-apk-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  const out = join(dir, 'out')
  mkdirSync(bin)
  mkdirSync(out)
  writeFileSync(join(out, 'keep'), '')
  const fake = (name, body) => {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, `${name}.log`)}"\n${body}\n`
    )
    chmodSync(join(bin, name), 0o755)
  }
  if (badging) fake('aapt', `${sh(badging)}\nexit ${aaptExit}`)
  fake('adb', adb)
  const apk = join(dir, 'app.apk')
  const res = spawnSync(
    process.execPath,
    [SCRIPT, '--serial', 'SERIAL1', '--apk', apk, '--out', out],
    {
      env: { PATH: bin },
      encoding: 'utf8',
      timeout: 30_000
    }
  )
  const log = (name) =>
    existsSync(join(dir, `${name}.log`))
      ? readFileSync(join(dir, `${name}.log`), 'utf8')
          .trim()
          .split('\n')
      : []
  const resultFile = join(out, 'result.json')
  const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null
  return {
    res,
    apk,
    aapt: log('aapt'),
    adb: log('adb'),
    outKept: existsSync(join(out, 'keep')),
    result
  }
}

// A fake device that installs, resolves the launcher as given, and then fails the first UI dump to end the run.
function launch(t, resolved, started = ['Status: ok']) {
  const r = run(t, VALID, {
    adb: `case "$*" in\n*resolve-activity*) ${sh(resolved)} ;;\n*"am start"*) ${sh(started)} ;;\n*"uiautomator dump"*) exit 1 ;;\nesac\nexit 0`
  })
  assert.ok(
    r.adb.some((line) =>
      line.endsWith(
        `resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${PKG}`
      )
    )
  )
  assert.ok(!r.adb.some((line) => line.includes('monkey')), 'monkey must never run')
  assert.ok(r.result, 'the run must record its result')
  return r
}

const amStarts = (r) => r.adb.filter((line) => line.includes(' am start'))

test('the launch starts the resolved launcher activity of the test package with am start -n', (t) => {
  const r = launch(t, [
    'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
    COMPONENT
  ])
  assert.deepEqual(amStarts(r), [`-s SERIAL1 shell am start -W -n ${COMPONENT}`])
  assert.ok(
    r.adb.findIndex((line) => line.includes('resolve-activity')) <
      r.adb.findIndex((line) => line.includes(' am start'))
  )
  assert.doesNotMatch(r.result.error, /Refusing to launch|am start failed/)
})

test('a missing launcher activity stops the run without am start', (t) => {
  const r = launch(t, ['No activity found'])
  assert.deepEqual(amStarts(r), [])
  assert.match(r.result.error, /Refusing to launch.*No activity found/)
})

test('a launcher of another package or an unsafe component stops the run without am start', (t) => {
  for (const component of [
    'android/com.android.internal.app.ResolverActivity',
    'com.peartube.app.dev/dev.dioxus.main.MainActivity',
    `${PKG}x/dev.dioxus.main.MainActivity`,
    `${PKG}/.Main; reboot`
  ]) {
    const r = launch(t, [component])
    assert.deepEqual(amStarts(r), [], component)
    assert.match(r.result.error, /Refusing to launch/, component)
  }
})

test('an am start error stops the run', (t) => {
  const r = launch(t, [COMPONENT], [`Error: Activity class {${COMPONENT}} does not exist.`])
  assert.equal(amStarts(r).length, 1)
  assert.match(r.result.error, /am start failed/)
})

function assertRefused(r, message) {
  assert.notEqual(r.res.status, 0)
  assert.match(r.res.stderr, message)
  assert.deepEqual(r.adb, [], 'no adb command may run')
  assert.ok(r.outKept, 'the output folder must stay untouched')
}

test('a debuggable isolated test APK passes the check before the first device command', (t) => {
  const r = run(t, VALID)
  assert.deepEqual(r.aapt, [`dump badging ${r.apk}`])
  assert.doesNotMatch(r.res.stderr, /Refusing/)
  assert.equal(r.adb[0], '-s SERIAL1 shell getprop ro.product.model')
  assert.equal(r.outKept, false, 'the run clears its output folder after the check')
})

test('a missing aapt refuses the run before any device command', (t) => {
  assertRefused(run(t, null), /aapt/)
})

test('an aapt failure refuses the run before any device command', (t) => {
  assertRefused(run(t, ['ERROR: dump failed'], { aaptExit: 1 }), /aapt/)
})

test('another package refuses the run before any device command', (t) => {
  assertRefused(
    run(t, ["package: name='com.peartube.app.dev' versionCode='1'", 'application-debuggable']),
    /found com\.peartube\.app\.dev\./
  )
})

test('a test APK without the debuggable flag refuses the run', (t) => {
  assertRefused(run(t, [VALID[0]]), /expected one debuggable/)
})

test('an APK with no package line or with two package lines refuses the run', (t) => {
  assertRefused(run(t, ['application-debuggable']), /found none/)
  assertRefused(
    run(t, [...VALID, "package: name='com.peartube.app.dev'"]),
    /found com\.peartube\.app\.dev\.firstrun, com\.peartube\.app\.dev\./
  )
})
