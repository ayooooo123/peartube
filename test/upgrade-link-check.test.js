import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import id from 'hypercore-id-encoding'

const script = fileURLToPath(new URL('../desktop/check-upgrade-link.mjs', import.meta.url))
const SENTINEL = 'private-sentinel-5c1e'

function check(link) {
  return spawnSync(process.execPath, [script], {
    env: { ...process.env, PEARTUBE_UPGRADE_LINK: link },
    encoding: 'utf8'
  })
}

test('the upgrade link check accepts a drive link', () => {
  const result = check(`pear://${id.encode(randomBytes(32))}`)
  assert.equal(result.status, 0, result.stderr)
})

test('the upgrade link check rejects other links without printing them', () => {
  for (const link of [`file:///Users/${SENTINEL}/app`, `pear://${SENTINEL}`, SENTINEL]) {
    const result = check(link)
    assert.equal(result.status, 1)
    assert.equal(result.stdout + result.stderr, '')
  }
})
