import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SYNC_SCRIPT = join(ROOT, 'sync-native.py')

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

function runSync(args, { lockPath, repoUrl, cacheHome }) {
  const harness = `
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("sync_native", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.LOCK = pathlib.Path(sys.argv[2])
mod.REPO = sys.argv[3]
sys.exit(mod.main(sys.argv[4:]))
`
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('python3', ['-B', '-c', harness, SYNC_SCRIPT, lockPath, repoUrl, ...args], {
      cwd: ROOT,
      env: { ...process.env, XDG_CACHE_HOME: cacheHome }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', rejectRun)
    child.on('close', (status) => resolveRun({ status, stdout, stderr }))
  })
}

async function withReleaseServer(files, fn) {
  const server = createServer((req, res) => {
    const content = files[req.url]
    if (content === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200)
    res.end(content)
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose))
  }
}

test('sync-native.py pins and fetches android-armv7 alongside arm64 assets', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sync-native-armv7-'))
  try {
    const arm64Bytes = Buffer.from('elf-arm64-release')
    const arm64DevBytes = Buffer.from('elf-arm64-dev')
    const armv7Bytes = Buffer.from('elf-armv7-release')
    const darwinBytes = Buffer.from('macho-darwin-arm64')
    const headerBytes = Buffer.from('#define PT_ABI_VERSION 2u\n')
    const tag = 'ffi-123456789'

    const manifest = {
      commit: '1234567890abcdef1234567890abcdef12345678',
      jsRef: '90c5542d5f20670055fc090c47844b9cf72fc167',
      abiVersion: 2,
      assets: {
        'peartube_native_ffi-android-arm64.so': sha256(arm64Bytes),
        'peartube_native_ffi-android-arm64-dev.so': sha256(arm64DevBytes),
        'peartube_native_ffi-android-armv7.so': sha256(armv7Bytes),
        'peartube_native_ffi-darwin-arm64.dylib': sha256(darwinBytes),
        'peartube_native.h': sha256(headerBytes)
      }
    }

    const files = {
      [`/releases/download/${tag}/ffi-manifest.json`]: JSON.stringify(manifest),
      [`/releases/download/${tag}/peartube_native_ffi-android-arm64.so`]: arm64Bytes,
      [`/releases/download/${tag}/peartube_native_ffi-android-arm64-dev.so`]: arm64DevBytes,
      [`/releases/download/${tag}/peartube_native_ffi-android-armv7.so`]: armv7Bytes,
      [`/releases/download/${tag}/peartube_native_ffi-darwin-arm64.dylib`]: darwinBytes,
      [`/releases/download/${tag}/peartube_native.h`]: headerBytes
    }

    await withReleaseServer(files, async (repoUrl) => {
      const lockPath = join(temp, 'native.lock')
      const cacheHome = join(temp, 'cache')

      const pin = await runSync(['pin', tag], { lockPath, repoUrl, cacheHome })
      assert.equal(pin.status, 0, `pin should succeed: ${pin.stderr}`)

      const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
      assert.deepEqual(lock.assets['android-armv7'], {
        file: 'peartube_native_ffi-android-armv7.so',
        sha256: sha256(armv7Bytes)
      })
      assert.deepEqual(lock.assets['android-arm64'], {
        file: 'peartube_native_ffi-android-arm64.so',
        sha256: sha256(arm64Bytes)
      })
      assert.deepEqual(lock.assets['android-arm64-dev'], {
        file: 'peartube_native_ffi-android-arm64-dev.so',
        sha256: sha256(arm64DevBytes)
      })

      const armv7Out = join(temp, 'out-armv7')
      const fetchArmv7 = await runSync(['fetch', 'android-armv7', 'header', armv7Out], {
        lockPath,
        repoUrl,
        cacheHome
      })
      assert.equal(fetchArmv7.status, 0, `fetch android-armv7 should succeed: ${fetchArmv7.stderr}`)
      assert.deepEqual(
        readFileSync(join(armv7Out, 'peartube_native_ffi-android-armv7.so')),
        armv7Bytes
      )
      assert.deepEqual(readFileSync(join(armv7Out, 'peartube_native.h')), headerBytes)

      const arm64Out = join(temp, 'out-arm64')
      const fetchArm64 = await runSync(
        ['fetch', 'android-arm64', 'android-arm64-dev', 'header', arm64Out],
        {
          lockPath,
          repoUrl,
          cacheHome
        }
      )
      assert.equal(fetchArm64.status, 0, `fetch arm64 should succeed: ${fetchArm64.stderr}`)
      assert.deepEqual(
        readFileSync(join(arm64Out, 'peartube_native_ffi-android-arm64.so')),
        arm64Bytes
      )
      assert.deepEqual(
        readFileSync(join(arm64Out, 'peartube_native_ffi-android-arm64-dev.so')),
        arm64DevBytes
      )

      // Corrupt hash in lock must fail fetch verification
      lock.assets['android-armv7'].sha256 = '0'.repeat(64)
      writeFileSync(lockPath, JSON.stringify(lock, null, 2))
      const badFetch = await runSync(['fetch', 'android-armv7', join(temp, 'out-bad')], {
        lockPath,
        repoUrl,
        cacheHome
      })
      assert.notEqual(badFetch.status, 0, 'corrupt android-armv7 digest must fail fetch')
      assert.match(badFetch.stderr, /sha256 .* does not match/)
    })
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('sync-native.py stays backward-compatible with releases lacking android-armv7 and supports --local armv7', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'sync-native-legacy-'))
  try {
    const tag = 'ffi-56147dafd'
    const digest = 'a'.repeat(64)
    const legacyManifest = {
      commit: '56147dafde29f2c57ef77e7c12b7d8aaa2b371a1',
      jsRef: '90c5542d5f20670055fc090c47844b9cf72fc167',
      abiVersion: 2,
      assets: {
        'peartube_native_ffi-android-arm64.so': digest,
        'peartube_native_ffi-android-arm64-dev.so': digest,
        'peartube_native_ffi-darwin-arm64.dylib': digest,
        'peartube_native.h': digest
      }
    }

    await withReleaseServer(
      { [`/releases/download/${tag}/ffi-manifest.json`]: JSON.stringify(legacyManifest) },
      async (repoUrl) => {
        const lockPath = join(temp, 'native.lock')
        const cacheHome = join(temp, 'cache')

        const pin = await runSync(['pin', tag], { lockPath, repoUrl, cacheHome })
        assert.equal(
          pin.status,
          0,
          `legacy manifest without android-armv7 must pin cleanly: ${pin.stderr}`
        )

        const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
        assert.equal(lock.assets['android-armv7'], undefined)

        const fetchMissing = await runSync(['fetch', 'android-armv7', join(temp, 'out-missing')], {
          lockPath,
          repoUrl,
          cacheHome
        })
        assert.notEqual(fetchMissing.status, 0, 'fetching missing android-armv7 must fail')
        assert.match(fetchMissing.stderr, /native\.lock has no asset 'android-armv7'/)

        // --local build for android-armv7 must succeed even before native.lock records android-armv7
        const fakeCheckout = join(temp, 'peartube-native')
        mkdirSync(join(fakeCheckout, 'ffi', 'include'), { recursive: true })
        writeFileSync(
          join(fakeCheckout, 'ffi', 'include', 'peartube_native.h'),
          '#define PT_ABI_VERSION 2u\n'
        )
        const buildSh = join(fakeCheckout, 'ffi', 'build.sh')
        writeFileSync(
          buildSh,
          '#!/bin/sh\nset -eu\nprintf "built-%s" "$1" > "$2/peartube_native_ffi-$1.so"\n'
        )
        chmodSync(buildSh, 0o755)

        const localOut = join(temp, 'out-local')
        const fetchLocal = await runSync(
          ['fetch', '--local', fakeCheckout, 'android-armv7', 'header', localOut],
          { lockPath, repoUrl, cacheHome }
        )
        assert.equal(
          fetchLocal.status,
          0,
          `--local android-armv7 should succeed: ${fetchLocal.stderr}`
        )
        assert.ok(existsSync(join(localOut, 'peartube_native_ffi-android-armv7.so')))
        assert.equal(
          readFileSync(join(localOut, 'peartube_native_ffi-android-armv7.so'), 'utf8'),
          'built-android-armv7'
        )
      }
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('sync-native.py check passes on checked-in native.lock and NativeEngine.kt wires armeabi-v7a to android-armv7', () => {
  const check = spawnSync('python3', [SYNC_SCRIPT, 'check'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(
    check.status,
    0,
    `sync-native.py check must pass on current native.lock: ${check.stderr}`
  )

  const nativeEngine = readFileSync(
    join(ROOT, 'android/buildSrc/src/main/kotlin/peartube/buildlogic/NativeEngine.kt'),
    'utf8'
  )
  assert.match(
    nativeEngine,
    /"armeabi-v7a"\s*->\s*"android-armv7"/,
    'NativeEngine.kt must map armeabi-v7a to android-armv7'
  )
  assert.match(
    nativeEngine,
    /"arm64-v8a"\s*->\s*if\s*\(buildType == "debug"\)\s*"android-arm64-dev"\s*else\s*"android-arm64"/,
    'NativeEngine.kt must map arm64-v8a to android-arm64-dev (debug) or android-arm64 (release)'
  )
  assert.match(
    nativeEngine,
    /--native-prebuilt/,
    'NativeEngine.kt must mention --native-prebuilt in missing-asset guidance'
  )
})
