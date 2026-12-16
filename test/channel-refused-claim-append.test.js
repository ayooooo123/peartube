import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'

const SEED = b4a.toString(
  mnemonicToMasterSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  ),
  'hex'
)

const dirs = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-refused-claim-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const settle = (write, ms) =>
  Promise.race([
    write.then(
      () => 'landed',
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'))
  ])

// A device that holds the channel's seed but is not a writer yet signs a claim into its write. Its apply admits that
// claim only against the owner key in its own view; with no owner record there (no peer has served it), the claim is
// refused and the write never lands. Unbounded, the acquirer's announce hung there for good.
test('a bounded write whose claim this device cannot get admitted fails instead of hanging', async (t) => {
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
  // Not the founder's writer: the channel shows as writable here only because the seed can claim it.
  assert.notEqual(node.status().writer, channel)
  const op = await node.put(
    { id: 'yt:refusedclm1:s01e01', title: 'Refused claim' },
    Readable.from([Buffer.alloc(1000, 1)])
  )
  const outcome = await settle(node.append(op, { unadmittedWaitMs: 500 }), 5_000)
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})

// The owner record of a sparse view (after a fast-forward) arrives from a peer, here 5.5 s after it is asked for. A read
// with a timeout under that fails as hypercore's does.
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

async function seedHolder(t) {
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
  const op = await node.put(
    { id: `yt:slowowner${dirs.length}:s01e01`, title: 'Slow owner record' },
    Readable.from([Buffer.alloc(1000, 2)])
  )
  return { node, op }
}

// A write without a bound (publish, a watch-folder import, a claim) waits for the owner record however long it takes;
// failing on the read left a pairing claim half done and an import's new core unrecorded.
test('a write without a bound does not fail while the owner record is slow to arrive', async (t) => {
  const { node, op } = await seedHolder(t)
  const reads = slowOwnerRecord(t)
  const outcome = await settle(node.append(op), 7_000)
  assert.ok(reads() > 0, 'the write read the owner record')
  assert.equal(outcome, 'still waiting', `the write ended as: ${outcome?.message ?? outcome}`)
})

// The bound covers every await of the write, the owner read included, so the acquirer shows the reason after 20 s.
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

// The acquirer's own bound (20 s) is longer than the owner read takes here. The read ending the write first (a 5 s
// timeout) never sent the claim and gave the job a generic error instead of the reason.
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
