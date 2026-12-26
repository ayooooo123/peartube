// Equal-owner paired device revocation (including founding device) and encrypted private device renaming.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { makeApply, makeIsTrusted } from '../src/apply.js'
import { makeAccountApply, makeAccountIsTrusted } from '../src/account-apply.js'

const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-eq-owner-${label}-`))

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

function fakeView() {
  const map = new Map()
  return {
    map,
    async get(k) {
      const key = b4a.toString(k)
      return map.has(key) ? { key: k, value: map.get(key) } : null
    },
    write() {
      const pending = []
      return {
        tryPut(k, v) {
          pending.push(['put', b4a.toString(k), v])
        },
        tryDelete(k) {
          pending.push(['del', b4a.toString(k)])
        },
        async flush() {
          for (const [op, k, v] of pending) {
            if (op === 'put') map.set(k, v)
            else map.delete(k)
          }
        }
      }
    },
    async *createReadStream() {
      for (const [k, v] of map.entries()) yield { key: b4a.from(k), value: v }
    }
  }
}

test('channel and account apply allow a paired owner to revoke the genesis founder and hand off indexer role', async () => {
  const chBuf = randomBytes(32)
  const chHex = b4a.toString(chBuf, 'hex')
  const peerBuf = randomBytes(32)
  const peerHex = b4a.toString(peerBuf, 'hex')

  // Channel apply
  const view = fakeView()
  const added = []
  const removed = []
  const host = {
    async addWriter(k, opts) {
      added.push({ key: b4a.toString(k, 'hex'), isIndexer: Boolean(opts?.isIndexer) })
    },
    async removeWriter(k) {
      removed.push(b4a.toString(k, 'hex'))
    }
  }
  const apply = makeApply(() => chHex)
  await apply(
    [
      { key: chBuf, value: b4a.from(JSON.stringify({ type: 'init', epoch: 1 })) },
      {
        key: chBuf,
        value: b4a.from(
          JSON.stringify({ type: 'grant', writer: peerHex, role: 'owner', alias: 'Pixel 9' })
        )
      },
      {
        key: peerBuf,
        value: b4a.from(JSON.stringify({ type: 'revoke', writer: chHex, purgeEntries: false }))
      },
      // Subsequent op from the revoked founder must be ignored.
      { key: chBuf, value: b4a.from(JSON.stringify({ type: 'epoch', epoch: 99 })) }
    ],
    view,
    host
  )

  assert.ok(
    added.some((a) => a.key === peerHex && a.isIndexer === true),
    'revoking founder promotes revoking owner to indexer'
  )
  assert.deepEqual(removed, [chHex], 'founder writer removed from Autobase')
  assert.equal(view.map.has(`revoked/${chHex}`), true, 'founder marked revoked in view')
  assert.equal(view.map.has(`writer/${chHex}`), false, 'founder removed from active writers')
  assert.equal(
    b4a.toString(view.map.get('meta/epoch')),
    '1',
    'revoked founder cannot advance epoch'
  )

  const isTrusted = makeIsTrusted(() => chHex)
  assert.equal(
    await isTrusted(chBuf, view),
    false,
    'revoked founder is no longer fast-forward trusted'
  )
  assert.equal(await isTrusted(peerBuf, view), true, 'remaining owner is fast-forward trusted')

  // Account apply
  const accView = fakeView()
  const accAdded = []
  const accRemoved = []
  const accHost = {
    async addWriter(k, opts) {
      accAdded.push({ key: b4a.toString(k, 'hex'), isIndexer: Boolean(opts?.isIndexer) })
    },
    async removeWriter(k) {
      accRemoved.push(b4a.toString(k, 'hex'))
    }
  }
  const accApply = makeAccountApply(() => chHex)
  await accView
    .write()
    .tryPut(
      b4a.from(`writer/${peerHex}`),
      b4a.from(JSON.stringify({ role: 'owner', alias: 'Pixel 9' }))
    )
  accView.map.set(
    `writer/${peerHex}`,
    b4a.from(JSON.stringify({ role: 'owner', alias: 'Pixel 9' }))
  )
  await accApply(
    [
      { key: chBuf, value: b4a.from(JSON.stringify({ type: 'init' })) },
      { key: peerBuf, value: b4a.from(JSON.stringify({ type: 'revoke', writer: chHex })) }
    ],
    accView,
    accHost
  )

  assert.ok(
    accAdded.some((a) => a.key === peerHex && a.isIndexer === true),
    'account apply promotes revoking owner to indexer'
  )
  assert.deepEqual(accRemoved, [chHex], 'founder account writer removed')
  assert.equal(accView.map.has(`revoked/${chHex}`), true, 'founder marked revoked in account view')
  const accTrusted = makeAccountIsTrusted(() => chHex)
  assert.equal(
    await accTrusted(chBuf, accView),
    false,
    'revoked founder is not trusted on account sync'
  )
  assert.equal(
    await accTrusted(peerBuf, accView),
    true,
    'remaining owner is trusted on account sync'
  )
})

test(
  'paired owner can rename devices privately via Account Sync and remove the founding device end-to-end',
  { timeout: 90_000 },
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

    // Simulate device pairing approval (grants owner + indexer=true on channel) + account claim on B.
    const bWriter = b.status().writer
    await a.grantWriter(bWriter, { role: 'owner', alias: 'Phone B', indexer: true })
    await b.claimWithSeed(masterSeed, { alias: 'Phone B' })
    await until(
      () => b.channel.writable && b.channel.isIndexer,
      45_000,
      'device B becomes equal owner indexer'
    )
    await until(
      async () => (await a.identity()).writers.length === 2,
      45_000,
      'device A sees B in writers'
    )

    const aWriter = a.status().writer

    // Device B renames both the founding device A and itself privately via encrypted Account Sync.
    assert.equal(typeof b.renameWriter, 'function', 'node must expose renameWriter')
    const r1 = await b.renameWriter(aWriter, 'Living Room Mac')
    assert.equal(r1.renamed, true)
    assert.equal(r1.alias, 'Living Room Mac')
    const r2 = await b.renameWriter(bWriter, 'Pixel 9 Pro')
    assert.equal(r2.alias, 'Pixel 9 Pro')

    // Names appear in identity().writers on BOTH devices, without overwriting the public channel writer record.
    await until(
      async () => {
        const w = (await a.identity()).writers
        return (
          w.find((x) => x.key === aWriter)?.alias === 'Living Room Mac' &&
          w.find((x) => x.key === bWriter)?.alias === 'Pixel 9 Pro'
        )
      },
      45_000,
      'private encrypted device names sync to device A'
    )

    const publicRec = await a.channel.view.get(b4a.from(`writer/${aWriter}`))
    assert.equal(
      JSON.parse(b4a.toString(publicRec.value)).alias,
      'primary',
      'public channel writer alias stays unchanged'
    )

    // Guard: a device cannot remove itself.
    await assert.rejects(() => b.revokeWriter(bWriter), /Cannot remove this device from itself/)

    // The founding device stays: the removal is refused on this device.
    await assert.rejects(() => b.revokeWriter(aWriter), {
      message: 'This device made the channel and cannot be removed yet.'
    })
    assert.equal((await b.identity()).writers.length, 2)

    // An older version could still remove it. Its operation, written directly, applies as before.
    await b.append({ type: 'revoke', writer: aWriter, purgeEntries: false })

    await until(
      async () => {
        const writers = (await b.identity()).writers
        return writers.length === 1 && writers[0].key === bWriter && b.channel.isIndexer === true
      },
      45_000,
      'device B becomes sole owner/indexer and founder A is removed'
    )

    // Device B continues publishing cleanly after removing the founding device.
    const pub = await b.publish(
      { id: 'imdb:tt0000911', title: 'After Founder Removal' },
      Readable.from([randomBytes(512)])
    )
    assert.ok(pub.key)
    assert.equal(
      (await b.search('imdb:tt0000911')).length,
      1,
      'remaining owner can still publish after founder removal'
    )

    // Last remaining owner cannot be removed.
    await assert.rejects(() => b.revokeWriter(bWriter), /Cannot remove/)
  }
)
