import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE_SH = join(ROOT, 'desktop/bundle.sh')
const BUILD_RS = join(ROOT, 'desktop/build.rs')
const BUILD_NATIVE_RS = join(ROOT, 'desktop/build_native.rs')

function makeStubCargo(dir) {
  const binDir = join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  const logFile = join(dir, 'cargo-stub.log')
  const cargoPath = join(binDir, 'cargo')
  writeFileSync(
    cargoPath,
    [
      '#!/bin/sh',
      'set -eu',
      `printf 'PREBUILT=%s\\nARGS=%s\\n' "\${PEARTUBE_NATIVE_PREBUILT:-}" "$*" >> "${logFile}"`,
      'exit 42',
      ''
    ].join('\n')
  )
  chmodSync(cargoPath, 0o755)
  return { binDir, logFile }
}

function runBundle(args, { cwd = ROOT, env = {} } = {}) {
  const cleanEnv = { ...process.env }
  delete cleanEnv.PEARTUBE_ENGINE
  delete cleanEnv.PEARTUBE_NATIVE_STACK
  delete cleanEnv.PEARTUBE_NATIVE_PREBUILT
  delete cleanEnv.PEARTUBE_NATIVE_LOCAL
  delete cleanEnv.PEARTUBE_NIGHTLY_SIZE
  return spawnSync('sh', [BUNDLE_SH, ...args], {
    cwd,
    env: { ...cleanEnv, ...env },
    encoding: 'utf8'
  })
}

test('desktop/bundle.sh validates --native-prebuilt arguments and mutual exclusions', () => {
  const temp = mkdtempSync(join(tmpdir(), 'desktop-bundle-prebuilt-'))
  try {
    const { binDir, logFile } = makeStubCargo(temp)
    const envWithStub = { PATH: `${binDir}:${process.env.PATH}` }
    const prebuiltDir = join(temp, 'prebuilt')
    const stackDir = join(temp, 'stack')
    const localDir = join(temp, 'local')
    mkdirSync(prebuiltDir, { recursive: true })
    mkdirSync(stackDir, { recursive: true })
    mkdirSync(localDir, { recursive: true })

    const missingArg = runBundle(['--engine', 'rust', '--native-prebuilt'], { env: envWithStub })
    assert.equal(missingArg.status, 2, 'missing --native-prebuilt value must exit 2')
    assert.match(missingArg.stderr, /--native-prebuilt needs/)

    const emptyArg = runBundle(['--engine', 'rust', '--native-prebuilt', ''], { env: envWithStub })
    assert.equal(emptyArg.status, 2, 'empty --native-prebuilt value must exit 2')
    assert.match(emptyArg.stderr, /--native-prebuilt needs/)

    const withStatic = runBundle(
      ['--engine', 'rust', '--native-prebuilt', prebuiltDir, '--static', stackDir],
      { env: envWithStub }
    )
    assert.equal(withStatic.status, 2, '--native-prebuilt + --static must exit 2')
    assert.match(withStatic.stderr, /cannot be combined with --static/)

    const envStaticConflict = runBundle(['--engine', 'rust'], {
      env: {
        ...envWithStub,
        PEARTUBE_NATIVE_PREBUILT: prebuiltDir,
        PEARTUBE_NATIVE_STACK: stackDir
      }
    })
    assert.equal(
      envStaticConflict.status,
      2,
      'PEARTUBE_NATIVE_PREBUILT + PEARTUBE_NATIVE_STACK must exit 2'
    )
    assert.match(envStaticConflict.stderr, /cannot be combined with --static/)

    const withLocal = runBundle(['--engine', 'rust', '--native-prebuilt', prebuiltDir], {
      env: { ...envWithStub, PEARTUBE_NATIVE_LOCAL: localDir }
    })
    assert.equal(withLocal.status, 2, '--native-prebuilt + PEARTUBE_NATIVE_LOCAL must exit 2')
    assert.match(withLocal.stderr, /cannot be combined with PEARTUBE_NATIVE_LOCAL/)

    const envLocalConflict = runBundle(['--engine', 'rust'], {
      env: {
        ...envWithStub,
        PEARTUBE_NATIVE_PREBUILT: prebuiltDir,
        PEARTUBE_NATIVE_LOCAL: localDir
      }
    })
    assert.equal(
      envLocalConflict.status,
      2,
      'PEARTUBE_NATIVE_PREBUILT + PEARTUBE_NATIVE_LOCAL must exit 2'
    )
    assert.match(envLocalConflict.stderr, /cannot be combined with PEARTUBE_NATIVE_LOCAL/)

    const bothConflict = runBundle(
      ['--engine', 'both', '--native-prebuilt', prebuiltDir, '--static', stackDir],
      { env: envWithStub }
    )
    assert.equal(
      bothConflict.status,
      2,
      '--engine both must reject --native-prebuilt + --static before invoking cargo'
    )
    assert.match(bothConflict.stderr, /cannot be combined with --static/)

    const missingPath = runBundle(
      ['--engine', 'rust', '--native-prebuilt', join(temp, 'no-such-prebuilt')],
      { env: envWithStub }
    )
    assert.equal(missingPath.status, 2, 'non-existent --native-prebuilt path must exit 2')
    assert.match(missingPath.stderr, /--native-prebuilt path not found/)

    assert.equal(existsSync(logFile), false, 'cargo must never run when validation fails')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('desktop/bundle.sh resolves literal ~/ in native prebuilt paths', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-bundle-home-')))
  try {
    const { binDir, logFile } = makeStubCargo(temp)
    const prebuiltDir = join(temp, 'prebuilt')
    mkdirSync(prebuiltDir)
    writeFileSync(join(prebuiltDir, 'libpeartube_native_ffi.dylib'), 'fake-dylib')
    const envWithStub = { HOME: temp, PATH: `${binDir}:${process.env.PATH}` }

    for (const [args, extraEnv] of [
      [['--engine', 'rust', '--native-prebuilt', '~/prebuilt'], {}],
      [['--engine', 'rust'], { PEARTUBE_NATIVE_PREBUILT: '~/prebuilt' }]
    ]) {
      const result = runBundle(args, { env: { ...envWithStub, ...extraEnv } })
      assert.equal(result.status, 42, `expected stub cargo exit 42, stderr: ${result.stderr}`)
      assert.equal(readFileSync(logFile, 'utf8').split('\n')[0], `PREBUILT=${prebuiltDir}`)
      rmSync(logFile)
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('desktop/bundle.sh passes resolved PEARTUBE_NATIVE_PREBUILT to cargo and forwards it in --engine both', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-bundle-forward-')))
  try {
    const { binDir, logFile } = makeStubCargo(temp)
    const envWithStub = { PATH: `${binDir}:${process.env.PATH}` }
    const prebuiltFile = join(temp, 'peartube_native_ffi-darwin-arm64.dylib')
    writeFileSync(prebuiltFile, 'fake-dylib')

    const relPrebuilt = relative(temp, prebuiltFile)
    const viaFlag = runBundle(['--engine', 'rust', '--native-prebuilt', relPrebuilt], {
      cwd: temp,
      env: envWithStub
    })
    assert.equal(viaFlag.status, 42, `expected stub cargo exit 42, stderr: ${viaFlag.stderr}`)
    const flagLog = readFileSync(logFile, 'utf8')
    assert.match(
      flagLog,
      new RegExp(`^PREBUILT=${prebuiltFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
    )
    assert.match(flagLog, /--features engine-rust/)

    rmSync(logFile)
    const viaEnv = runBundle(['--engine', 'rust'], {
      cwd: temp,
      env: { ...envWithStub, PEARTUBE_NATIVE_PREBUILT: relPrebuilt }
    })
    assert.equal(viaEnv.status, 42, `expected stub cargo exit 42, stderr: ${viaEnv.stderr}`)
    const envLog = readFileSync(logFile, 'utf8')
    assert.match(
      envLog,
      new RegExp(`^PREBUILT=${prebuiltFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm')
    )

    rmSync(logFile)
    const viaBoth = runBundle(['--engine', 'both', '--native-prebuilt', prebuiltFile], {
      cwd: temp,
      env: envWithStub
    })
    assert.equal(
      viaBoth.status,
      42,
      `expected stub cargo exit 42 on js leg, stderr: ${viaBoth.stderr}`
    )
    const bothLog = readFileSync(logFile, 'utf8')
    assert.match(
      bothLog,
      /^PREBUILT=$/m,
      '--engine both must clear PEARTUBE_NATIVE_PREBUILT for the js build'
    )

    const src = readFileSync(BUNDLE_SH, 'utf8')
    assert.match(
      src,
      /sh "\$self" \$rec_arg --engine rust --native-prebuilt "\$native_prebuilt"/,
      '--engine both must forward --native-prebuilt to the rust build'
    )
    assert.equal(
      (src.match(/PEARTUBE_NATIVE_PREBUILT="\$native_prebuilt"/g) ?? []).length,
      2,
      'both stable and nightly --engine rust cargo builds must pass PEARTUBE_NATIVE_PREBUILT'
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('desktop/build.rs wires PEARTUBE_NATIVE_PREBUILT and desktop/build_native.rs unit tests pass', () => {
  const buildRs = readFileSync(BUILD_RS, 'utf8')
  assert.match(
    buildRs,
    /cargo:rerun-if-env-changed=PEARTUBE_NATIVE_PREBUILT/,
    'desktop/build.rs must rerun when PEARTUBE_NATIVE_PREBUILT changes'
  )
  assert.match(
    buildRs,
    /build_native::resolve_native_source/,
    'desktop/build.rs must delegate native source resolution to build_native'
  )
  assert.ok(existsSync(BUILD_NATIVE_RS), 'desktop/build_native.rs must exist')

  const temp = mkdtempSync(join(tmpdir(), 'desktop-build-native-test-'))
  try {
    const testBin = join(temp, 'build_native_tests')
    const compile = spawnSync(
      'rustc',
      ['--edition', '2021', '--test', BUILD_NATIVE_RS, '-o', testBin],
      { cwd: ROOT, encoding: 'utf8' }
    )
    assert.equal(
      compile.status,
      0,
      `rustc --test desktop/build_native.rs failed:\n${compile.stdout}\n${compile.stderr}`
    )
    const run = spawnSync(testBin, [], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(run.status, 0, `build_native unit tests failed:\n${run.stdout}\n${run.stderr}`)
    assert.match(run.stdout, /test result: ok\./)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
