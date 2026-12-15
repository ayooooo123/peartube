import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

import {
  SafetyRefusalError,
  assertSafeAdbArgs,
  createSafeAdbRunner,
  parseActivityState,
  parseAdbDevices,
  parseDiskstatsSnapshot,
  parsePackageMetadata,
  parseResolvedActivity,
  resolveAndVerifyTarget,
  runSmokeGate,
  scanLogcatForFatals,
  verifyApkArtifact,
  verifyApkSigner
} from '../scripts/ci/pixel5a-smoke.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/ci/pixel5a-smoke.mjs', import.meta.url))
const PIXEL5A_SERIAL = '10.0.10.237:38431'
const PIXEL9_MDNS = 'adb-4B061FDAP0001Q-V5eDRA (3)._adb-tls-connect._tcp'

const SAMPLE_DEVICES_BOTH = [
  'List of devices attached',
  `${PIXEL5A_SERIAL}      device product:barbet model:Pixel_5a device:barbet transport_id:252`,
  `${PIXEL9_MDNS} device product:caiman model:Pixel_9_Pro device:caiman transport_id:442`,
  ''
].join('\n')

const SAMPLE_DEVICES_PIXEL9_ONLY = [
  'List of devices attached',
  `${PIXEL9_MDNS} device product:caiman model:Pixel_9_Pro device:caiman transport_id:442`,
  ''
].join('\n')

const SAMPLE_DUMPSYS_PKG = [
  '  Package [com.peartube.app] (abc123):',
  '    versionCode=500 minSdk=29 targetSdk=34',
  '    versionName=0.5.0',
  '    flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]',
  '    firstInstallTime=2026-11-26 15:09:27',
  '    lastUpdateTime=2026-12-07 23:14:34'
].join('\n')

const SAMPLE_DISKSTATS = [
  'Data-Free: 87846136K / 114407404K total = 76% free',
  'Package Names: ["com.android.settings","com.peartube.app","com.peartube.app.dev"]',
  'App Sizes: [1000,70374912,95029760]',
  'App Data Sizes: [2000,544727040,27824128]',
  'Cache Sizes: [3000,28409856,196608]'
].join('\n')

const SAMPLE_ACTIVITIES_RESUMED = [
  '  topResumedActivity=ActivityRecord{494815f u0 com.peartube.app/dev.dioxus.main.MainActivity t1162}',
  '  mFocusedApp=ActivityRecord{494815f u0 com.peartube.app/dev.dioxus.main.MainActivity t1162}'
].join('\n')

const SAMPLE_SIGNER_SHA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

/** Build a real valid ZIP/APK buffer supporting both STORED (method 0) and DEFLATED (method 8). */
function buildZipBuffer(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data, method = 0 } of files) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const body = method === 8 ? deflateRawSync(raw) : raw
    const nameBuf = Buffer.from(name, 'utf8')

    const lh = Buffer.alloc(30 + nameBuf.length)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(method, 8)
    lh.writeUInt32LE(body.length, 18)
    lh.writeUInt32LE(raw.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(lh, 30)
    locals.push(lh, body)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    nameBuf.copy(cd, 46)
    centrals.push(cd)

    offset += lh.length + body.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

function createMockHarness(overrides = {}) {
  const calls = []
  const files = new Map(overrides.files || [])
  const dirs = new Map(overrides.dirs || [])
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], opts })
    if (cmd === 'apksigner' || cmd.endsWith('/apksigner')) {
      if (cmd === 'apksigner' && overrides.noApksigner) {
        return { status: 1, stdout: '', stderr: '', error: new Error('ENOENT') }
      }
      if (args[0] === '--version') return { status: 0, stdout: '0.9\n', stderr: '', error: null }
      if (overrides.signerFail) {
        return { status: 1, stdout: '', stderr: 'DOES NOT VERIFY', error: null }
      }
      const out = [
        'Signer #1 certificate DN: CN=PearTube Release',
        `Signer #1 certificate SHA-256 digest: ${SAMPLE_SIGNER_SHA}`
      ].join('\n')
      return { status: 0, stdout: out, stderr: '', error: null }
    }
    if (cmd === 'jarsigner') {
      if (overrides.noJarsigner) {
        return { status: 1, stdout: '', stderr: '', error: new Error('ENOENT') }
      }
      if (overrides.jarsignerUnsigned) {
        return { status: 16, stdout: 'jar is unsigned.\n', stderr: '', error: null }
      }
      if (overrides.jarsignerFail || overrides.signerFail) {
        return {
          status: 1,
          stdout: '',
          stderr: 'jarsigner: java.lang.SecurityException: SHA-256 digest error for classes.dex',
          error: null
        }
      }
      return { status: 0, stdout: 'jar verified.\n', stderr: '', error: null }
    }
    if (cmd === 'keytool') {
      if (overrides.keytoolJarFail && args.includes('-jarfile')) {
        return { status: 1, stdout: '', stderr: 'Not a signed jar file', error: null }
      }
      if (overrides.signerFail) {
        return { status: 1, stdout: '', stderr: 'keytool error', error: null }
      }
      const colonSha = SAMPLE_SIGNER_SHA.match(/../g).join(':').toUpperCase()
      return {
        status: 0,
        stdout: `Owner: CN=PearTube Release\nCertificate fingerprints:\n\t SHA256: ${colonSha}\n`,
        stderr: '',
        error: null
      }
    }
    if (cmd !== 'adb') {
      return { status: 1, stdout: '', stderr: `unexpected cmd ${cmd}`, error: null }
    }
    if (args[0] === 'devices') {
      return {
        status: 0,
        stdout: overrides.devicesOut ?? SAMPLE_DEVICES_BOTH,
        stderr: '',
        error: null
      }
    }
    const sub = args[2]
    if (sub === 'install') {
      return (
        overrides.installRes ?? {
          status: 0,
          stdout: 'Performing Streamed Install\nSuccess\n',
          stderr: '',
          error: null
        }
      )
    }
    if (sub === 'logcat' && args[3] === '-c') {
      return { status: 0, stdout: '', stderr: '', error: null }
    }
    if (sub === 'logcat' && args[3] === '-d') {
      return {
        status: 0,
        stdout: overrides.logcatOut ?? '12-11 16:00:00.000  1234  1234 I PearTube: ready\n',
        stderr: '',
        error: null
      }
    }
    if (sub === 'shell') {
      const sh = args.slice(3).join(' ')
      if (sh.includes('getprop ro.product.device')) {
        return {
          status: 0,
          stdout: overrides.propsOut ?? 'barbet\n---\nPixel 5a\n---\n17051JECB02490\n',
          stderr: '',
          error: null
        }
      }
      if (sh.startsWith('dumpsys package ')) {
        return {
          status: 0,
          stdout: overrides.pkgDumpOut ?? SAMPLE_DUMPSYS_PKG,
          stderr: '',
          error: null
        }
      }
      if (sh.includes('resolve-activity')) {
        return {
          status: 0,
          stdout:
            overrides.resolveOut ?? 'priority=0\ncom.peartube.app/dev.dioxus.main.MainActivity\n',
          stderr: '',
          error: null
        }
      }
      if (sh.startsWith('am start')) {
        return (
          overrides.launchRes ?? {
            status: 0,
            stdout: 'Starting: Intent\nStatus: ok\n',
            stderr: '',
            error: null
          }
        )
      }
      if (sh.startsWith('pidof ')) {
        return overrides.pidRes ?? { status: 0, stdout: '24680\n', stderr: '', error: null }
      }
      if (sh.startsWith('dumpsys activity activities')) {
        return {
          status: 0,
          stdout: overrides.activitiesOut ?? SAMPLE_ACTIVITIES_RESUMED,
          stderr: '',
          error: null
        }
      }
      if (sh.startsWith('dumpsys diskstats')) {
        return {
          status: 0,
          stdout: overrides.diskstatsOut ?? SAMPLE_DISKSTATS,
          stderr: '',
          error: null
        }
      }
      if (sh.startsWith('run-as ')) {
        return (
          overrides.runAsRes ?? {
            status: 1,
            stdout: '',
            stderr: 'run-as: package not debuggable',
            error: null
          }
        )
      }
    }
    return { status: 1, stdout: '', stderr: `unhandled adb ${args.join(' ')}`, error: null }
  }
  const fsMock = {
    existsSync: (p) => files.has(p) || dirs.has(p),
    readdirSync: (p) => dirs.get(p) || [],
    readFileSync: (p, enc) => {
      const v = files.get(p)
      if (v === undefined) throw new Error(`ENOENT: ${p}`)
      if (enc) return v.toString(enc)
      return Buffer.isBuffer(v) ? v : Buffer.from(v)
    }
  }
  const deps = {
    exec,
    fs: fsMock,
    sleep: async () => {},
    env: overrides.env || {},
    homedir: () => '/nonexistent'
  }
  return { calls, deps }
}

test('hard-refuses Pixel 9 Pro serials before running any adb command', async () => {
  for (const forbidden of ['4B061FDAP0001Q', PIXEL9_MDNS, 'caiman', 'Pixel_9_Pro', 'pixel-9']) {
    const { calls, deps } = createMockHarness()
    await assert.rejects(
      () => runSmokeGate({ serial: forbidden, waitSeconds: 0 }, deps),
      (err) => err instanceof SafetyRefusalError
    )
    assert.equal(calls.length, 0, `expected zero adb calls for forbidden serial ${forbidden}`)
  }
})

test('hard-refuses Pixel 9 Pro discovered via adb devices -l or getprop before any mutating adb call', async () => {
  // Case 1: IP:port serial that adb devices -l identifies as caiman / Pixel_9_Pro
  {
    const { calls, deps } = createMockHarness({
      devicesOut:
        'List of devices attached\n10.0.10.99:5555 device product:caiman model:Pixel_9_Pro device:caiman\n'
    })
    await assert.rejects(
      () => runSmokeGate({ serial: '10.0.10.99:5555', waitSeconds: 0 }, deps),
      SafetyRefusalError
    )
    assert.equal(calls.length, 1, 'should only run adb devices -l before rejecting listed caiman')
    assert.deepEqual(calls[0].args, ['devices', '-l'])
  }

  // Case 2: Innocent serial whose live getprop returns caiman
  {
    const { calls, deps } = createMockHarness({
      devicesOut: 'List of devices attached\n',
      propsOut: 'caiman\n---\nPixel 9 Pro\n---\n4B061FDAP0001Q\n'
    })
    await assert.rejects(
      () => runSmokeGate({ serial: '10.0.10.99:5555', apkPath: '/fake.apk', waitSeconds: 0 }, deps),
      SafetyRefusalError
    )
    assert.equal(calls.length, 2, 'only devices -l and read-only getprop may run')
    assert.equal(
      calls.some(
        (c) => c.args.includes('install') || c.args.includes('am') || c.args.includes('logcat')
      ),
      false
    )
  }

  // Case 3: Unknown non-barbet device is also refused before any mutating command
  {
    const { calls, deps } = createMockHarness({
      devicesOut: 'List of devices attached\n',
      propsOut: 'husky\n---\nPixel 8 Pro\n---\nOTHER123\n'
    })
    await assert.rejects(
      () => runSmokeGate({ serial: '10.0.10.88:5555', waitSeconds: 0 }, deps),
      SafetyRefusalError
    )
    assert.equal(calls.length, 2)
  }
})

test('auto-select picks ONLY Pixel 5a when both devices are connected, and refuses when only Pixel 9 Pro is attached', () => {
  const both = createMockHarness({ devicesOut: SAMPLE_DEVICES_BOTH })
  const target = resolveAndVerifyTarget({ serial: null, runAdb: createSafeAdbRunner(both.deps) })
  assert.equal(target.serial, PIXEL5A_SERIAL)
  assert.equal(target.device, 'barbet')
  assert.equal(
    both.calls.some((c) => c.args.includes(PIXEL9_MDNS)),
    false
  )

  const onlyP9 = createMockHarness({ devicesOut: SAMPLE_DEVICES_PIXEL9_ONLY })
  assert.throws(
    () => resolveAndVerifyTarget({ serial: null, runAdb: createSafeAdbRunner(onlyP9.deps) }),
    SafetyRefusalError
  )
  assert.equal(onlyP9.calls.length, 1)

  const twoP5a = createMockHarness({
    devicesOut: [
      'List of devices attached',
      '10.0.10.237:38431 device product:barbet model:Pixel_5a device:barbet',
      '17051JECB02490 device product:barbet model:Pixel_5a device:barbet'
    ].join('\n')
  })
  assert.throws(
    () => resolveAndVerifyTarget({ serial: null, runAdb: createSafeAdbRunner(twoP5a.deps) }),
    /Multiple Pixel 5a/
  )
})

test('safe ADB runner hard-refuses uninstall, pm clear, monkey, data deletion, and install without -r', () => {
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['uninstall', 'com.peartube.app']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['shell', 'pm', 'clear', 'com.peartube.app']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['shell', 'pm clear com.peartube.app']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['shell', 'pm uninstall com.peartube.app']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['shell', 'monkey -p com.peartube.app 1']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['shell', 'rm -rf /data/user/0/com.peartube.app']),
    SafetyRefusalError
  )
  assert.throws(
    () => assertSafeAdbArgs(PIXEL5A_SERIAL, ['install', '/tmp/app.apk']),
    SafetyRefusalError
  )
  assert.doesNotThrow(() => assertSafeAdbArgs(PIXEL5A_SERIAL, ['install', '-r', '/tmp/app.apk']))
})

test('parseAdbDevices handles mDNS serials with spaces', () => {
  const parsed = parseAdbDevices(SAMPLE_DEVICES_BOTH)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].serial, PIXEL5A_SERIAL)
  assert.equal(parsed[0].device, 'barbet')
  assert.equal(parsed[1].serial, PIXEL9_MDNS)
  assert.equal(parsed[1].device, 'caiman')
  assert.equal(parsed[1].model, 'Pixel_9_Pro')
})

test('APK verification validates native.lock FFI SHA-256 (stored & deflated) and signer fallback', () => {
  const ffiPayload = Buffer.from('fake-rust-ffi-arm64-binary-payload-v1')
  const ffiSha = createHash('sha256').update(ffiPayload).digest('hex')
  const wrongPayload = Buffer.from('tampered-or-stale-ffi-payload')
  const lockJson = JSON.stringify({
    release: 'ffi-test123',
    assets: {
      'android-arm64': { file: 'peartube_native_ffi-android-arm64.so', sha256: ffiSha },
      'android-arm64-dev': {
        file: 'peartube_native_ffi-android-arm64-dev.so',
        sha256: 'a'.repeat(64)
      }
    }
  })

  // Matching STORED FFI .so passes with apksigner
  const goodApk = buildZipBuffer([
    { name: 'lib/arm64-v8a/libpeartube_native_ffi.so', data: ffiPayload, method: 0 },
    { name: 'META-INF/CERT.RSA', data: Buffer.from('cert-bytes'), method: 8 }
  ])
  const okHarness = createMockHarness({
    files: [
      ['/tmp/good.apk', goodApk],
      ['/tmp/native.lock', lockJson]
    ]
  })
  const okRes = verifyApkArtifact(
    { apkPath: '/tmp/good.apk', expectEngine: 'rust', nativeLockPath: '/tmp/native.lock' },
    okHarness.deps
  )
  assert.equal(okRes.passed, true)
  assert.equal(okRes.signer.tool, 'apksigner')
  assert.equal(okRes.signer.signerSha256, SAMPLE_SIGNER_SHA)
  assert.equal(okRes.ffi.present, true)
  assert.equal(okRes.ffi.libraries[0].sha256, ffiSha)
  assert.equal(okRes.ffi.libraries[0].matchedLockKey, 'android-arm64')

  // Mismatched FFI SHA-256 fails
  const badApk = buildZipBuffer([
    { name: 'lib/arm64-v8a/libpeartube_native_ffi.so', data: wrongPayload, method: 8 }
  ])
  const badHarness = createMockHarness({
    files: [
      ['/tmp/bad.apk', badApk],
      ['/tmp/native.lock', lockJson]
    ]
  })
  const badRes = verifyApkArtifact(
    { apkPath: '/tmp/bad.apk', expectEngine: 'rust', nativeLockPath: '/tmp/native.lock' },
    badHarness.deps
  )
  assert.equal(badRes.passed, false)
  assert.match(badRes.errors.join('\n'), /FFI SHA-256 mismatch/)

  // Missing FFI .so fails when expecting rust, passes when expecting js
  const jsApk = buildZipBuffer([{ name: 'classes.dex', data: Buffer.from('dex'), method: 8 }])
  const jsHarness = createMockHarness({
    noApksigner: true,
    files: [
      ['/tmp/js.apk', jsApk],
      ['/tmp/native.lock', lockJson]
    ]
  })
  const rustFail = verifyApkArtifact(
    { apkPath: '/tmp/js.apk', expectEngine: 'rust', nativeLockPath: '/tmp/native.lock' },
    jsHarness.deps
  )
  assert.equal(rustFail.passed, false)
  const jsPass = verifyApkArtifact(
    { apkPath: '/tmp/js.apk', expectEngine: 'js', nativeLockPath: '/tmp/native.lock' },
    jsHarness.deps
  )
  assert.equal(jsPass.passed, true)
  assert.equal(jsPass.signer.tool, 'jarsigner+keytool')
  assert.equal(jsPass.signer.signerSha256, SAMPLE_SIGNER_SHA)
})

test('verifyApkSigner requires cryptographic verification and fails closed without a verifier', () => {
  const ffiPayload = Buffer.from('fake-rust-ffi-arm64-binary-payload-v1')
  const ffiSha = createHash('sha256').update(ffiPayload).digest('hex')
  const lockJson = JSON.stringify({
    release: 'ffi-test123',
    assets: { 'android-arm64': { file: 'peartube_native_ffi-android-arm64.so', sha256: ffiSha } }
  })
  const apkWithMetaInfCert = buildZipBuffer([
    { name: 'lib/arm64-v8a/libpeartube_native_ffi.so', data: ffiPayload, method: 0 },
    { name: 'META-INF/CERT.RSA', data: Buffer.from('copied-cert-bytes'), method: 8 }
  ])

  // (a) apksigner verify --print-certs on PATH passes and extracts SHA-256 + DN
  {
    const h = createMockHarness()
    const res = verifyApkSigner('/tmp/app.apk', h.deps)
    assert.equal(res.passed, true)
    assert.equal(res.tool, 'apksigner')
    assert.equal(res.signerSha256, SAMPLE_SIGNER_SHA)
    assert.equal(res.signerDn, 'CN=PearTube Release')
    assert.deepEqual(
      h.calls.map((c) => [c.cmd, c.args]),
      [
        ['apksigner', ['--version']],
        ['apksigner', ['verify', '--print-certs', '/tmp/app.apk']]
      ]
    )
  }

  // (a2) apksigner found under ANDROID_HOME/build-tools/*/apksigner when not on PATH
  {
    const sdkApksigner = '/opt/android-sdk/build-tools/35.0.0/apksigner'
    const h = createMockHarness({
      noApksigner: true,
      env: { ANDROID_HOME: '/opt/android-sdk' },
      dirs: [['/opt/android-sdk/build-tools', ['34.0.0', '35.0.0']]],
      files: [[sdkApksigner, '']]
    })
    const res = verifyApkSigner('/tmp/app.apk', h.deps)
    assert.equal(res.passed, true)
    assert.equal(res.tool, 'apksigner')
    assert.equal(res.signerSha256, SAMPLE_SIGNER_SHA)
    assert.equal(h.calls[1].cmd, sdkApksigner)
    assert.deepEqual(h.calls[1].args, ['verify', '--print-certs', '/tmp/app.apk'])
  }

  // (a3) apksigner failure fails closed and never falls back to jarsigner/keytool
  {
    const h = createMockHarness({ signerFail: true })
    const res = verifyApkSigner('/tmp/tampered.apk', h.deps)
    assert.equal(res.passed, false)
    assert.equal(res.tool, 'apksigner')
    assert.equal(res.signerSha256, null)
    assert.equal(
      h.calls.some((c) => c.cmd === 'jarsigner' || c.cmd === 'keytool'),
      false
    )
  }

  // (b1) When apksigner is missing, jarsigner -verify -strict MUST run and pass before keytool -printcert -jarfile
  {
    const h = createMockHarness({ noApksigner: true })
    const res = verifyApkSigner('/tmp/app.apk', h.deps)
    assert.equal(res.passed, true)
    assert.equal(res.tool, 'jarsigner+keytool')
    assert.equal(res.signerSha256, SAMPLE_SIGNER_SHA)
    assert.deepEqual(
      h.calls.map((c) => [c.cmd, c.args]),
      [
        ['apksigner', ['--version']],
        ['jarsigner', ['-verify', '-strict', '/tmp/app.apk']],
        ['keytool', ['-printcert', '-jarfile', '/tmp/app.apk']]
      ]
    )
  }

  // (b2) When apksigner is missing and jarsigner -verify -strict fails (tampered APK), fail closed without calling keytool
  {
    const h = createMockHarness({
      noApksigner: true,
      jarsignerFail: true,
      files: [
        ['/tmp/tampered.apk', apkWithMetaInfCert],
        ['/tmp/native.lock', lockJson]
      ]
    })
    const res = verifyApkArtifact(
      { apkPath: '/tmp/tampered.apk', expectEngine: 'rust', nativeLockPath: '/tmp/native.lock' },
      h.deps
    )
    assert.equal(res.passed, false)
    assert.equal(res.signer.passed, false)
    assert.equal(res.signer.signerSha256, null)
    assert.match(res.signer.error, /cryptographically verified/i)
    assert.equal(
      h.calls.some((c) => c.cmd === 'keytool'),
      false,
      'keytool must not run when jarsigner -verify -strict fails'
    )
  }

  // (c) When both apksigner and jarsigner are unavailable, fail closed even if META-INF/*.RSA exists and keytool is available
  {
    const h = createMockHarness({
      noApksigner: true,
      noJarsigner: true,
      files: [
        ['/tmp/unverified.apk', apkWithMetaInfCert],
        ['/tmp/native.lock', lockJson]
      ]
    })
    const res = verifyApkArtifact(
      { apkPath: '/tmp/unverified.apk', expectEngine: 'rust', nativeLockPath: '/tmp/native.lock' },
      h.deps
    )
    assert.equal(res.passed, false)
    assert.equal(res.signer.passed, false)
    assert.equal(res.signer.signerSha256, null)
    assert.match(res.signer.error, /cryptographically verified/i)
    assert.equal(
      h.calls.some((c) => c.cmd === 'keytool'),
      false,
      'keytool must never be used to pass an unverified APK from META-INF/*.RSA bytes'
    )
  }
})

test('runSmokeGate fails BEFORE adb install -r when APK FFI SHA-256 mismatches, and installs via -r when valid', async () => {
  const ffiPayload = Buffer.from('real-ffi-bytes')
  const ffiSha = createHash('sha256').update(ffiPayload).digest('hex')
  const lockJson = JSON.stringify({
    release: 'ffi-test',
    assets: { 'android-arm64': { file: 'peartube_native_ffi-android-arm64.so', sha256: ffiSha } }
  })

  // Mismatch must NOT invoke adb install
  const mismatchApk = buildZipBuffer([
    { name: 'lib/arm64-v8a/libpeartube_native_ffi.so', data: Buffer.from('wrong'), method: 0 }
  ])
  const bad = createMockHarness({
    files: [
      ['/tmp/bad.apk', mismatchApk],
      ['/tmp/native.lock', lockJson]
    ]
  })
  const badReport = await runSmokeGate(
    { apkPath: '/tmp/bad.apk', nativeLockPath: '/tmp/native.lock', waitSeconds: 0 },
    bad.deps
  )
  assert.equal(badReport.passed, false)
  assert.equal(badReport.checks.apkVerification.passed, false)
  assert.equal(
    bad.calls.some((c) => c.args.includes('install')),
    false
  )

  // Valid APK runs install -r and NEVER uninstall, pm clear, or monkey
  const validApk = buildZipBuffer([
    { name: 'lib/arm64-v8a/libpeartube_native_ffi.so', data: ffiPayload, method: 0 }
  ])
  const good = createMockHarness({
    files: [
      ['/tmp/good.apk', validApk],
      ['/tmp/native.lock', lockJson]
    ]
  })
  const goodReport = await runSmokeGate(
    { apkPath: '/tmp/good.apk', nativeLockPath: '/tmp/native.lock', waitSeconds: 0 },
    good.deps
  )
  assert.equal(goodReport.passed, true)
  assert.equal(goodReport.mode, 'install-and-smoke')
  assert.equal(goodReport.checks.apkInstall.passed, true)
  assert.equal(goodReport.checks.storageSnapshot.userDataBytes, 544727040)
  assert.equal(goodReport.checks.storageSnapshot.runAsStatus, 'skipped-non-debuggable')
  const adbCalls = good.calls.filter((c) => c.cmd === 'adb').map((c) => c.args.join(' '))
  assert.equal(
    adbCalls.some((s) => s.includes(`-s ${PIXEL5A_SERIAL} install -r /tmp/good.apk`)),
    true
  )
  assert.equal(
    adbCalls.some((s) => /\buninstall\b|\bpm\s+clear\b|\bmonkey\b/i.test(s)),
    false
  )
})

test('fatal logcat patterns fail the gate; clean logcat + alive PID passes in audit-installed mode', async () => {
  const fatalSamples = [
    [
      'ForegroundServiceDidNotStartInTimeException',
      '12-11 16:01:00.000 999 999 E AndroidRuntime: android.app.ForegroundServiceDidNotStartInTimeException: Context.startForegroundService()'
    ],
    [
      'UnsatisfiedLinkError',
      '12-11 16:01:00.000 999 999 E UnsatisfiedLinkError: dlopen failed: library "libpeartube_native_ffi.so" not found'
    ],
    ['FATAL EXCEPTION', '12-11 16:01:00.000 999 999 E AndroidRuntime: FATAL EXCEPTION: main'],
    ['AndroidRuntime: E', '12-11 16:01:00.000 999 999 AndroidRuntime: E Process: com.peartube.app'],
    ['SIGSEGV', '12-11 16:01:00.000 999 999 F libc    : Fatal signal 11 (SIGSEGV), code 1'],
    ['SIGABRT', '12-11 16:01:00.000 999 999 F libc    : Fatal signal 6 (SIGABRT), code -1']
  ]
  for (const [label, line] of fatalSamples) {
    assert.ok(scanLogcatForFatals(line).length > 0, `expected fatal hit for ${label}`)
    const h = createMockHarness({
      logcatOut: `${line}\n\tat com.peartube.app.Main.run(Main.kt:10)\n`
    })
    const report = await runSmokeGate({ auditInstalled: true, waitSeconds: 0 }, h.deps)
    assert.equal(report.passed, false, `expected gate failure for ${label}`)
    assert.equal(report.checks.logcatFatal.passed, false)
    assert.ok(report.checks.logcatFatal.hitCount >= 1)
  }

  // Clean audit-installed run passes with full metadata & storage snapshot
  const clean = createMockHarness()
  const report = await runSmokeGate({ auditInstalled: true, waitSeconds: 0 }, clean.deps)
  assert.equal(report.passed, true)
  assert.equal(report.mode, 'audit-installed')
  assert.equal(report.checks.packageMetadata.versionName, '0.5.0')
  assert.equal(report.checks.packageMetadata.versionCode, 500)
  assert.equal(report.checks.launchAndLiveness.passed, true)
  assert.deepEqual(report.checks.launchAndLiveness.pids, ['24680'])
  assert.equal(report.checks.activityState.resumed, true)
  assert.equal(report.checks.storageSnapshot.userDataBytes, 544727040)
  assert.ok(report.notChecked.some((s) => s.includes('apkInstall')))
  assert.equal(
    clean.calls.some((c) => c.args.includes('install')),
    false
  )
})

test('dead process or unresumed activity fails the gate; debuggable run-as handles ok and permission-denied gracefully', async () => {
  const dead = createMockHarness({ pidRes: { status: 1, stdout: '', stderr: '', error: null } })
  const deadReport = await runSmokeGate({ auditInstalled: true, waitSeconds: 0 }, dead.deps)
  assert.equal(deadReport.passed, false)
  assert.equal(deadReport.checks.launchAndLiveness.passed, false)

  const bg = createMockHarness({
    activitiesOut:
      '  topResumedActivity=ActivityRecord{123 u0 com.android.launcher3/.Launcher t1}\n'
  })
  const bgReport = await runSmokeGate({ auditInstalled: true, waitSeconds: 0 }, bg.deps)
  assert.equal(bgReport.passed, false)
  assert.equal(bgReport.checks.activityState.passed, false)

  const debugDump = SAMPLE_DUMPSYS_PKG.replace(
    'ALLOW_CLEAR_USER_DATA',
    'DEBUGGABLE ALLOW_CLEAR_USER_DATA'
  )
  const dbg = createMockHarness({
    pkgDumpOut: debugDump,
    runAsRes: { status: 0, stdout: '12345\t.\n', stderr: '', error: null }
  })
  const dbgReport = await runSmokeGate({ auditInstalled: true, waitSeconds: 0 }, dbg.deps)
  assert.equal(dbgReport.passed, true)
  assert.equal(dbgReport.checks.storageSnapshot.runAsStatus, 'ok')
  assert.equal(dbgReport.checks.storageSnapshot.runAsKb, 12345)
})

test('parsers extract metadata, activity, and diskstats accurately', () => {
  const meta = parsePackageMetadata(SAMPLE_DUMPSYS_PKG)
  assert.equal(meta.installed, true)
  assert.equal(meta.versionCode, 500)
  assert.equal(meta.versionName, '0.5.0')
  assert.equal(meta.lastUpdateTime, '2026-12-07 23:14:34')
  assert.equal(parsePackageMetadata('Unable to find package: com.peartube.app').installed, false)

  assert.equal(
    parseResolvedActivity(
      'priority=0 preferredOrder=0\ncom.peartube.app/dev.dioxus.main.MainActivity\n'
    ),
    'com.peartube.app/dev.dioxus.main.MainActivity'
  )
  assert.equal(parseActivityState(SAMPLE_ACTIVITIES_RESUMED, 'com.peartube.app').resumed, true)

  const disk = parseDiskstatsSnapshot(SAMPLE_DISKSTATS, 'com.peartube.app')
  assert.equal(disk.userDataBytes, 544727040)
  assert.equal(disk.cacheBytes, 28409856)
  assert.equal(disk.appSizeBytes, 70374912)
})

test('CLI exits with code 2 and writes refused JSON when passed Pixel 9 Pro serial', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p5a-smoke-test-'))
  try {
    const outPath = join(dir, 'report.json')
    const res = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--audit-installed', '--serial', '4B061FDAP0001Q', '--json-out', outPath],
      { encoding: 'utf8' }
    )
    assert.equal(res.status, 2)
    assert.match(res.stderr, /Pixel 9 Pro/i)
    const report = JSON.parse(readFileSync(outPath, 'utf8'))
    assert.equal(report.passed, false)
    assert.equal(report.refused, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI rejects invalid flag combinations without touching adb', () => {
  const res = spawnSync(process.execPath, [SCRIPT_PATH], { encoding: 'utf8' })
  assert.equal(res.status, 1)
  assert.match(res.stderr, /Specify --apk or --audit-installed/)

  const dir = mkdtempSync(join(tmpdir(), 'p5a-smoke-both-'))
  try {
    const fakeApk = join(dir, 'dummy.apk')
    writeFileSync(fakeApk, 'x')
    const both = spawnSync(process.execPath, [SCRIPT_PATH, '--audit-installed', '--apk', fakeApk], {
      encoding: 'utf8'
    })
    assert.equal(both.status, 1)
    assert.match(both.stderr, /Specify --apk or --audit-installed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
