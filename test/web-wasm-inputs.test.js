// The browser ships the committed web/assets WASM, not a build from source. A decoder pin in web/Cargo.lock or a fix in
// web/src reaches no browser until `sh web/build.sh` rebuilds the assets, so any input change without a rebuild fails.
// The stamp also holds the hash of the WASM that build wrote: a binary taken from another branch (a merge conflict on
// web/assets) or edited by hand fails even when the inputs line matches.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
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
  ['peartube_web', 'peartube_web_lite'].flatMap((t) =>
    ['', '.br', '.gz'].map((s) => `web/assets/${t}.wasm${s}`)
  )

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

test('web/assets WASM files are the ones that build wrote', () => {
  assert.equal(
    stamp().outputs ?? 'missing',
    digest(outputs()),
    'web/assets/peartube_web*.wasm* differ from the files web/build.sh wrote: run sh web/build.sh and commit web/assets'
  )
})
