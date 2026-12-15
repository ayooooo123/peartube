// The browser ships the committed web/assets WASM, not a build from source. A decoder pin in web/Cargo.lock or a fix in
// web/src reaches no browser until `sh web/build.sh` rebuilds the assets, so any input change without a rebuild fails.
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

// Same inputs and format as web/build.sh: "<sha256>  <path>\n" per file, paths sorted bytewise.
function inputsHash() {
  const paths = [
    ...files('web/src'),
    ...files('web/.cargo'),
    'web/Cargo.toml',
    'web/Cargo.lock',
    'web/build.sh'
  ]
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return sha256(paths.map((p) => `${sha256(readFileSync(join(root, p)))}  ${p}\n`).join(''))
}

test('web/assets WASM was built from the current web sources and pins', () => {
  const stamp = join(root, 'web/assets/peartube_web.inputs.sha256')
  const built = existsSync(stamp) ? readFileSync(stamp, 'utf8').trim() : 'missing'
  assert.equal(
    built,
    inputsHash(),
    'web/assets/peartube_web*.wasm is older than web/src, web/Cargo.* or web/build.sh: run sh web/build.sh and commit web/assets'
  )
})
