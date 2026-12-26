// Executable checks for repository invariants previously documented only in prose.
// Zero network, zero relays, runs in milliseconds.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as protocols from '../spec/protocols.js'
import { ID, MEDIA_FILE } from '../src/protocol.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const require = createRequire(import.meta.url)

test('package.json pins autobee exactly and keeps udx-native >= 1.22.1', () => {
  const pkg = JSON.parse(read('package.json'))
  const autobee = pkg.dependencies?.autobee || ''
  assert.ok(autobee.length > 0, 'autobee dependency must exist')
  assert.ok(!/^[~^*]/.test(autobee), `autobee must be pinned exactly (no ^/~/*): ${autobee}`)
  if (autobee.startsWith('github:')) {
    assert.match(
      autobee,
      /#[0-9a-f]{40}$/,
      `github autobee pin must specify a 40-char commit SHA: ${autobee}`
    )
  }

  const udx = pkg.dependencies?.['udx-native'] || ''
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(udx)
  assert.ok(m, `udx-native must be a direct dependency with a semver floor: ${udx}`)
  const [major, minor, patch] = m.slice(1).map(Number)
  const ok = major > 1 || (major === 1 && (minor > 22 || (minor === 22 && patch >= 1)))
  assert.ok(ok, `udx-native must stay >= 1.22.1 (got ${udx})`)
})

test('worklet QuickJS-NG deferred-release patch is present and applied by bare-kit.sh', () => {
  const patchPath = 'worklet/patches/libqjsng-deferred-release.patch'
  assert.ok(existsSync(join(ROOT, patchPath)), `${patchPath} must exist`)
  const script = read('worklet/bare-kit.sh')
  assert.ok(
    script.includes('libqjsng-*.patch') || script.includes('libqjsng-"*.patch'),
    'worklet/bare-kit.sh must apply libqjsng patches'
  )
})

test('worklet-reachable JS files only import Bare-mapped node:* builtins and supported worklet crypto symbols', () => {
  const pkg = JSON.parse(read('package.json'))
  const importMap = pkg.imports || {}
  const workletCryptoExports = new Set(Object.keys(require(join(ROOT, 'worklet/crypto/index.js'))))

  const files = [
    'src/index.js',
    'src/protocol.js',
    'src/apply.js',
    'src/account-apply.js',
    'src/mnemonic.js',
    'src/app-settings.js',
    'worklet/worker.js',
    'worklet/helpers.js',
    ...readdirSync(join(ROOT, 'src/node'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => `src/node/${f}`)
  ]

  const importRe = /^\s*import\s+((?:(?!\bfrom\b)[\s\S])*?)\s+from\s+['"](node:[^'"]+)['"]/gm
  for (const rel of files) {
    const src = read(rel)
    for (const m of src.matchAll(importRe)) {
      const clause = m[1]
      const mod = m[2]
      assert.ok(
        importMap[mod] && importMap[mod].bare,
        `${rel} imports ${mod}, which has no Bare mapping in package.json imports`
      )
      assert.notEqual(
        mod,
        'node:child_process',
        `${rel} must not import node:child_process in worklet-reachable code`
      )
      if (mod === 'node:crypto') {
        const named = /\{([^}]+)\}/.exec(clause)
        assert.ok(
          named,
          `${rel} must use named imports from node:crypto so worklet/crypto coverage can be checked`
        )
        for (const item of named[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)) {
          const sym = item.split(/\s+as\s+/)[0].trim()
          assert.ok(
            workletCryptoExports.has(sym),
            `${rel} imports ${sym} from node:crypto, which worklet/crypto/index.js does not export`
          )
        }
      }
    }
  }
})

test('Android and Desktop build invariants stay intact (minSdk, jniLibs, mimalloc, gpui-kit pin)', () => {
  const gradle = read('android/app/build.gradle.kts')
  assert.match(gradle, /\bminSdk\s*=\s*29\b/, 'android/app/build.gradle.kts must keep minSdk = 29')
  assert.match(
    gradle,
    /jniLibs\.useLegacyPackaging\s*=\s*false/,
    'android/app/build.gradle.kts must keep jniLibs.useLegacyPackaging = false'
  )

  const androidLib = read('android/native/src/lib.rs')
  assert.match(
    androidLib,
    /#\[global_allocator\][\s\S]*MiMalloc/,
    'android/native/src/lib.rs must keep mimalloc as global allocator'
  )

  const desktopCargo = read('desktop/Cargo.toml')
  assert.match(
    desktopCargo,
    /^\s*gpui-kit\s*=\s*"=\d+\.\d+\.\d+"/m,
    'desktop/Cargo.toml must pin gpui-kit with an exact "=" version'
  )
})

test('spec/protocols.js ops match spec/hyperschema/schema.json and place bounded arrays first', () => {
  const schema = JSON.parse(read('spec/hyperschema/schema.json'))
  const structs = new Map(schema.schema.map((s) => [`@${s.namespace}/${s.name}`, s]))

  for (const [protoName, proto] of Object.entries(protocols)) {
    assert.ok(Array.isArray(proto.ops) && proto.ops.length > 0, `${protoName} must define ops`)
    for (const op of proto.ops) {
      const refs = op.kind === 'request' ? [op.request, op.response] : [op.event]
      for (const ref of refs) {
        assert.ok(
          structs.has(ref),
          `${protoName}.${op.name} references missing Hyperschema struct ${ref}`
        )
      }
      if (op.maxItems !== undefined) {
        const targetRef = op.kind === 'request' ? op.response : op.event
        const target = structs.get(targetRef)
        const firstField = target.fields?.[0]
        assert.ok(
          firstField && firstField.array === true,
          `${protoName}.${op.name} sets maxItems=${op.maxItems}, so ${targetRef}'s first field must be an array`
        )
      }
    }
  }
})

test('headless browser E2E tests pass macOS Keychain-free Chromium flags', () => {
  const requiredFlags = [
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-sync',
    '--disable-features=BraveWallet,BraveRewards,BraveNews'
  ]
  const e2eFiles = readdirSync(join(ROOT, 'test')).filter((f) => f.endsWith('.e2e.js'))
  let checked = 0
  for (const f of e2eFiles) {
    const src = read(`test/${f}`)
    if (!src.includes('PUPPETEER_EXECUTABLE_PATH')) continue
    checked++
    for (const flag of requiredFlags) {
      assert.ok(src.includes(flag), `test/${f} launches a headless browser without ${flag}`)
    }
  }
  assert.ok(checked >= 3, `expected at least 3 browser E2E files, found ${checked}`)
})

test('no stale bootstrap1..3.hyperdht.org hosts appear in app or core sources', () => {
  const staleRe = /bootstrap[1-3]\.hyperdht\.org/
  const roots = ['src', 'bin', 'worklet', 'android/app/src/main', 'ios/App', 'desktop/src']
  const walk = (relDir) => {
    const full = join(ROOT, relDir)
    if (!existsSync(full)) return
    for (const ent of readdirSync(full, { withFileTypes: true })) {
      const rel = `${relDir}/${ent.name}`
      if (ent.isDirectory()) walk(rel)
      else if (/\.(js|mjs|cjs|kt|swift|rs)$/.test(ent.name)) {
        assert.ok(
          !staleRe.test(read(rel)),
          `${rel} must not hardcode stale bootstrap1..3.hyperdht.org hosts`
        )
      }
    }
  }
  for (const r of roots) walk(r)
})

test('relay UI never embeds direct YouTube URLs or hides native <summary> markers with flex', () => {
  const ui = read('src/ui.js')
  assert.ok(
    !/ytimg\.com/i.test(ui),
    'src/ui.js must proxy thumbnails through the relay, never request ytimg.com directly'
  )
  assert.ok(
    !/(?:href|src)\s*=\s*['"][^'"]*youtube\.com/i.test(ui),
    'src/ui.js must not link or load youtube.com directly'
  )
  const flexSummary =
    ui.match(/(?:^|\n)[^\n]*(?<![-.\w])summary\s*\{[^}]*\bdisplay\s*:\s*flex\b[^}]*\}/i)?.[0] || ''
  assert.equal(
    flexSummary,
    '',
    'summary elements must not use display: flex (hides the native <details> disclosure marker)'
  )
})

test('protocol accepts yt:<20hex> and m4a while Soulseek parseRelease rejects yt: IDs', () => {
  assert.ok(ID.test('yt:0123456789abcdef0123:s01e01'), 'protocol ID must accept yt:<20hex>:sNNeMM')
  assert.ok(MEDIA_FILE.test('01 - Track.m4a'), 'MEDIA_FILE must accept .m4a audio files')
  const slsk = read('src/providers/soulseek.js')
  const m = /function parseRelease\s*\(raw\) \{[\s\S]*?\n\}/.exec(slsk)
  assert.ok(m, 'src/providers/soulseek.js must define parseRelease')
  const parseRelease = new Function(`${m[0]}\nreturn parseRelease`)()
  assert.equal(
    parseRelease('yt:0123456789abcdef0123'),
    null,
    'Soulseek parseRelease must reject yt: IDs'
  )
  assert.equal(
    parseRelease('yt:0123456789abcdef0123:s01e01'),
    null,
    'Soulseek parseRelease must reject yt: track IDs'
  )
  assert.equal(parseRelease('album:0123456789abcdef0123:s01e01'), 'album:0123456789abcdef0123')
})

test('Android CargoTask links with clang++, --no-undefined, static libc++, and bounds JNI local refs', () => {
  const appGradle = read('android/app/build.gradle.kts')
  assert.match(
    appGradle,
    /CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER",\s*"\$clang\+\+"/,
    'android/app/build.gradle.kts must use clang++ as the Rust linker'
  )
  assert.match(
    appGradle,
    /--no-undefined/,
    'android/app/build.gradle.kts must pass -Wl,--no-undefined so unresolved symbols fail at link time'
  )
  assert.match(
    appGradle,
    /-lc\+\+_static,-lc\+\+abi/,
    'android/app/build.gradle.kts must link libc++_static and libc++abi statically for merged builds'
  )

  const tvGradle = read('android/tv/build.gradle.kts')
  assert.match(
    tvGradle,
    /CARGO_TARGET_\$\{tripleUpper\}_LINKER",\s*"\$clang\+\+"/,
    'android/tv/build.gradle.kts must use clang++ as the Rust linker'
  )
  assert.match(
    tvGradle,
    /--no-undefined/,
    'android/tv/build.gradle.kts must pass -Wl,--no-undefined'
  )

  const engineJni = read('android/native/src/engine_jni.rs')
  assert.match(
    engineJni,
    /with_local_frame/,
    'android/native/src/engine_jni.rs must wrap daemon thread deliveries in with_local_frame'
  )
  assert.match(
    engineJni,
    /delete_local_ref/,
    'android/native/src/engine_jni.rs must explicitly release JNI local refs'
  )
})
