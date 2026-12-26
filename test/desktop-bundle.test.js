import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLE_SH = join(ROOT, 'desktop/bundle.sh')

test('desktop/bundle.sh has valid POSIX shell syntax', () => {
  execFileSync('sh', ['-n', BUNDLE_SH], { stdio: 'pipe' })
})

test('desktop/bundle.sh normalizes arm64 to aarch64 and isolates target deployment floor from host proc-macros', () => {
  const src = readFileSync(BUNDLE_SH, 'utf8')
  assert.match(
    src,
    /sed 's\/\^arm64\$\/aarch64\/'/,
    'must map uname -m arm64 to Rust target aarch64'
  )
  assert.doesNotMatch(
    src,
    /^\s*export\s+MACOSX_DEPLOYMENT_TARGET=/m,
    'must not export MACOSX_DEPLOYMENT_TARGET to host proc-macros'
  )
  assert.match(
    src,
    /env -u MACOSX_DEPLOYMENT_TARGET/,
    'must unset MACOSX_DEPLOYMENT_TARGET before invoking cargo'
  )
  assert.match(src, /-mmacosx-version-min=13\.0/, 'must pass macOS 13.0 floor on target link args')

  const cargoInvocations = src.match(/cargo (?:\+nightly )?build\b/g) ?? []
  const stripOverrides = src.match(/profile\.release\.build-override\.strip="none"/g) ?? []
  assert.ok(cargoInvocations.length >= 5, 'expected all bundle.sh cargo build branches')
  assert.equal(
    stripOverrides.length,
    cargoInvocations.length,
    'every cargo build branch must disable stripping on host build-override proc-macros'
  )
})

test('desktop/build.rs compiles macOS auth shim with 13.0 deployment floor', () => {
  const src = readFileSync(join(ROOT, 'desktop/build.rs'), 'utf8')
  assert.match(
    src,
    /-mmacosx-version-min=13\.0/,
    'macos_auth.m must match LSMinimumSystemVersion 13.0'
  )
})
