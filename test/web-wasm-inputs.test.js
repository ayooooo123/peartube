// The browser ships the committed web/assets WASM, not a build from source. A decoder pin in web/Cargo.lock or a fix in
// web/src reaches no browser until `sh web/build.sh` rebuilds the assets, so any input change without a rebuild fails.
// The stamp also holds the hash of the WASM that build wrote: a binary taken from another branch (a merge conflict on
// web/assets) or edited by hand fails even when the inputs line matches.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const files = (dir) =>
  readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(root, join(e.parentPath, e.name)).split('\\').join('/'))

// Same format as web/build.sh: sha256 over "<sha256>  <path>\n" per file, paths sorted bytewise.
function digest(paths) {
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256(paths.map((p) => `${sha256(readFileSync(join(root, p)))}  ${p}\n`).join(''))
}

const inputs = () => [
  ...files('web/src'),
  ...files('web/.cargo'),
  'web/Cargo.toml',
  'web/Cargo.lock',
  'web/build.sh'
]
const outputs = () =>
  [
    'peartube_web',
    'peartube_web_lite',
    'peartube_web_h264',
    'peartube_web_h265',
    'peartube_web_vp9',
    'peartube_web_av1'
  ].flatMap((t) => ['', '.br', '.gz'].map((s) => `web/assets/${t}.wasm${s}`))

function stamp() {
  const path = join(root, 'web/assets/peartube_web.inputs.sha256')
  const lines = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
  return Object.fromEntries(lines.map((l) => l.split(/ +/).reverse()))
}

test('web/assets WASM was built from the current web sources and pins', () => {
  assert.equal(
    stamp().inputs ?? 'missing',
    digest(inputs()),
    'web/assets/peartube_web*.wasm is older than web/src, web/Cargo.* or web/build.sh: run sh web/build.sh and commit web/assets'
  )
})

// Without binaryen, build.sh used to copy the raw cargo output: the committed WASM grew ~8-11% unnoticed.
test('web/build.sh refuses to write WASM without wasm-opt or a Brotli encoder', (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'build-sh-path-'))
  t.after(() => rmSync(bin, { recursive: true, force: true }))
  // Only the tools build.sh needs before its tool checks; no cargo, rustc, wasm-opt, brotli or node.
  for (const tool of ['dirname', 'mkdir']) {
    const path = ['/usr/bin', '/bin'].map((d) => join(d, tool)).find((p) => existsSync(p))
    symlinkSync(path, join(bin, tool))
  }
  const build = () =>
    spawnSync('/bin/sh', [join(root, 'web/build.sh')], {
      env: { PATH: bin, HOME: bin },
      encoding: 'utf8',
      timeout: 30_000
    })
  let run = build()
  assert.match(
    run.stderr,
    /wasm-opt \(binaryen\) not found/,
    'build.sh must name the missing wasm-opt'
  )
  assert.notEqual(run.status, 0)

  writeFileSync(join(bin, 'wasm-opt'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  run = build()
  assert.match(
    run.stderr,
    /neither brotli nor node found/,
    'build.sh must name the missing Brotli encoder'
  )
  assert.notEqual(run.status, 0)
})

test('web/assets WASM files are the ones that build wrote', () => {
  for (const p of outputs()) {
    assert.ok(
      existsSync(join(root, p)),
      `${p} is missing: run sh web/build.sh and commit web/assets`
    )
  }
  assert.equal(
    stamp().outputs ?? 'missing',
    digest(outputs()),
    'web/assets/peartube_web*.wasm* differ from the files web/build.sh wrote: run sh web/build.sh and commit web/assets'
  )
})
