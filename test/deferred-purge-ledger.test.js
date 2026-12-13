// deferred-purge.json as a node reads it at boot: valid entries survive a restart, malformed entries drop,
// and an unreadable file is kept aside and never replaced, so it can only keep cores on disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const LEDGER = 'deferred-purge.json'

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

async function harness(t, prefix) {
  const temp = mkdtempSync(join(tmpdir(), prefix))
  const testnet = await createTestnet(3)
  const nodes = new Set()
  t.after(async () => {
    for (const node of nodes) await node.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(temp, { recursive: true, force: true })
  })
  return {
    temp,
    async open(dir) {
      const node = await createNode({ storage: dir, bootstrap: testnet.bootstrap })
      nodes.add(node)
      return node
    },
    async close(node) {
      nodes.delete(node)
      await node.close()
    }
  }
}

test(
  'a node keeps valid ledger entries across a restart and drops malformed ones',
  { timeout: 120_000 },
  async (t) => {
    const h = await harness(t, 'peartube-ledger-entries-')
    const aDir = join(h.temp, 'a')
    let a = await h.open(aDir)
    const co = await h.open(join(h.temp, 'co'))
    // A granted co-writer keeps every retry blocked, so the entry stays listed.
    await a.grantWriter(co.status().writer, { role: 'writer', alias: 'co-writer' })
    await h.close(a)

    const valid = randomBytes(32).toString('hex')
    writeFileSync(
      join(aDir, LEDGER),
      JSON.stringify({
        [valid]: 5,
        [randomBytes(32).toString('hex').toUpperCase()]: 6,
        short: 7,
        [randomBytes(32).toString('hex')]: 'later',
        [randomBytes(32).toString('hex')]: null
      })
    )
    a = await h.open(aDir)
    const first = await a.storageBreakdown()
    assert.equal(first.deferredPurgeLedgerReadable, true, 'the ledger loads')
    assert.deepEqual(
      first.deferredPurges.map((d) => [d.key, d.removedAt]),
      [[valid.slice(0, 12), 5]],
      'only a lowercase key with a numeric time loads'
    )
    const report = await until(
      async () => {
        const r = await a.storageBreakdown()
        return r.deferredPurges[0]?.blocker ? r : null
      },
      30_000,
      'the boot retry to record its blocker'
    )
    assert.deepEqual(report.deferredPurges, [
      { key: valid.slice(0, 12), removedAt: 5, blocker: 'remote-writers' }
    ])
  }
)

for (const [label, content] of [
  ['corrupt JSON', '{"broken'],
  ['an array', '[]'],
  ['a bare value', '42']
]) {
  test(
    `a node with a ledger holding ${label} lists nothing and never overwrites it`,
    { timeout: 120_000 },
    async (t) => {
      const h = await harness(t, 'peartube-ledger-unreadable-')
      const aDir = join(h.temp, 'a')
      mkdirSync(aDir, { recursive: true })
      writeFileSync(join(aDir, LEDGER), content)

      let a = await h.open(aDir)
      const report = await a.storageBreakdown()
      assert.equal(
        report.deferredPurgeLedgerReadable,
        false,
        'Inspect Storage flags the unreadable ledger'
      )
      assert.deepEqual(report.deferredPurges, [], 'nothing is named for deletion')
      const aside = readdirSync(aDir).filter((n) => n.startsWith(`${LEDGER}.corrupt-`))
      assert.equal(aside.length, 1, 'the unreadable file is kept aside')
      assert.equal(readFileSync(join(aDir, aside[0]), 'utf8'), content, 'its bytes are unchanged')
      assert.equal(existsSync(join(aDir, LEDGER)), false, 'no new ledger replaces it')

      await h.close(a)
      a = await h.open(aDir)
      assert.equal(
        (await a.storageBreakdown()).deferredPurgeLedgerReadable,
        false,
        'it stays unreadable until someone recovers it'
      )
      assert.equal(existsSync(join(aDir, LEDGER)), false)
    }
  )
}
