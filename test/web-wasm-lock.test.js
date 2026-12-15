// The browser ships the committed web/assets WASM, not a build from web/Cargo.lock. A decoder fix pinned in the lock
// reaches no browser until `sh web/build.sh` rebuilds the assets, so a lock change without a rebuild must fail CI.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url))

test('web/assets WASM was built from the current web/Cargo.lock', () => {
  const lock = createHash('sha256').update(read('web/Cargo.lock')).digest('hex')
  const built = read('web/assets/peartube_web.lock.sha256').toString().trim()
  assert.equal(
    built,
    lock,
    'web/assets/peartube_web*.wasm is older than web/Cargo.lock: run sh web/build.sh and commit web/assets'
  )
})
