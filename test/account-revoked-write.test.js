import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const dirs = []
const tmp = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-revoked-write-${label}-`))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

const watch = (id, positionMs) => ({
  key: id,
  id,
  positionMs,
  durationMs: 600_000,
  updatedAt: Date.now()
})

test(
  'an account write from a removed device is refused, not reported as saved',
  { timeout: 120_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const masterSeed = randomBytes(32).toString('hex')
    const a = await createNode({ storage: tmp('a'), bootstrap: testnet.bootstrap, masterSeed })
    const tracker = (await a.identity()).channel
    const b = await createNode({
      storage: tmp('b'),
      bootstrap: testnet.bootstrap,
      tracker,
      masterSeed,
      join: true
    })
    t.after(async () => {
      await b.close()
      await a.close()
      await testnet.destroy()
    })

    await a.grantWriter(b.status().writer, { role: 'owner', alias: 'Phone B', indexer: true })
    await b.claimWithSeed(masterSeed, { alias: 'Phone B' })
    await until(
      () => b.channel.writable && b.channel.isIndexer,
      45_000,
      'device B becomes an owner'
    )

    // Control: before removal, B's write lands and reaches A. A also has B's `device:` record then, which names the
    // account writer to remove: B wrote it earlier, when it claimed.
    const before = await b.accountPut('watch:imdb:tt0841001', watch('imdb:tt0841001', 1_000))
    assert.equal(before.rev, 1)
    await until(
      async () => (await a.accountGet('watch:imdb:tt0841001'))?.value.positionMs === 1_000,
      45_000,
      "A reads B's write"
    )

    const removed = await a.revokeWriter(b.status().writer)
    assert.equal(removed.revoked, true)
    // A writes after the removal, so once B reads this record it has applied the removal too.
    await a.accountPut('watch:imdb:tt0841002', watch('imdb:tt0841002', 2_000))
    await until(
      async () => (await b.accountGet('watch:imdb:tt0841002'))?.value.positionMs === 2_000,
      45_000,
      "B reads A's write after the removal"
    )

    await assert.rejects(
      () => b.accountPut('watch:imdb:tt0841003', watch('imdb:tt0841003', 3_000)),
      (err) => err.code === 'ACCOUNT_WRITE_REJECTED',
      'a removed device cannot report an account write as saved'
    )
    assert.equal(await b.accountGet('watch:imdb:tt0841003'), null)
  }
)
