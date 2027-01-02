import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'
import { makeTempTracker, settleWrite as settle } from './helpers/p2p.mjs'

const SEED = b4a.toString(
  mnemonicToMasterSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  ),
  'hex'
)

const { dirs, tmp, cleanup } = makeTempTracker('peartube-refused-claim-')
after(cleanup)

const require = createRequire(import.meta.url)
const Hyperbee = createRequire(require.resolve('autobee'))('hyperbee2')
function slowOwnerRecord(t) {
  const get = Hyperbee.prototype.get
  let reads = 0
  t.mock.method(Hyperbee.prototype, 'get', function (key, opts) {
    if (!b4a.isBuffer(key) || b4a.toString(key) !== 'meta/owner') return get.call(this, key, opts)
    reads++
    return new Promise((resolve, reject) => {
      if (opts?.timeout < 5_500) {
        setTimeout(
          () => reject(Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT' })),
          opts.timeout
        )
      } else {
        setTimeout(() => resolve(get.call(this, key, opts)), 5_500)
      }
    })
  })
  return () => reads
}

async function seedHolder(
  t,
  { id = `yt:slowowner${dirs.length}:s01e01`, title = 'Slow owner record', fill = 2 } = {}
) {
  const owner = await createNode({ storage: tmp(), masterSeed: SEED, bootstrap: [] })
  const channel = owner.status().channel
  await owner.close()
  const node = await createNode({
    storage: tmp(),
    tracker: channel,
    masterSeed: SEED,
    join: true,
    bootstrap: []
  })
  t.after(() => node.close())
  const op = await node.put({ id, title }, Readable.from([Buffer.alloc(1000, fill)]))
  return { node, op, channel }
}

test('a bounded write whose claim this device cannot get admitted fails instead of hanging', async (t) => {
  const { node, op, channel } = await seedHolder(t, {
    id: 'yt:refusedclm1:s01e01',
    title: 'Refused claim',
    fill: 1
  })
  assert.notEqual(node.status().writer, channel)
  const outcome = await settle(node.append(op, { unadmittedWaitMs: 500 }), 5_000)
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})

test('a write without a bound does not fail while the owner record is slow to arrive', async (t) => {
  const { node, op } = await seedHolder(t)
  const reads = slowOwnerRecord(t)
  const outcome = await settle(node.append(op), 7_000)
  assert.ok(reads() > 0, 'the write read the owner record')
  assert.equal(outcome, 'still waiting', `the write ended as: ${outcome?.message ?? outcome}`)
})

test('a bounded write gives its reason on time while the owner record is slow to arrive', async (t) => {
  const { node, op } = await seedHolder(t)
  slowOwnerRecord(t)
  const outcome = await settle(node.append(op, { unadmittedWaitMs: 500 }), 2_000)
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})

test('a bounded write longer than a slow owner read ends with the reason, not the read', async (t) => {
  const { node, op } = await seedHolder(t)
  const reads = slowOwnerRecord(t)
  const outcome = await settle(node.append(op, { unadmittedWaitMs: 7_000 }), 9_000)
  assert.ok(reads() > 0, 'the write read the owner record')
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})
