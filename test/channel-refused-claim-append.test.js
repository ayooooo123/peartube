import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
