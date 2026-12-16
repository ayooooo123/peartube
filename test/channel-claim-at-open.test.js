// A device that holds the channel's seed but is not a writer claims its writer when the node opens. That claim ran
// before the network existed, threw on `ctx.net.joinOverlayTopic`, and an empty catch hid it: the device stayed
// unwritable until something else sent a claim, and its acquisitions failed with CHANNEL_NOT_WRITABLE.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'

const SEED = b4a.toString(
  mnemonicToMasterSeed(
    'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  ),
  'hex'
)

test('a device with the channel seed is admitted by its claim at open, with no other step', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-claim-at-open-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }
  const owner = await createNode({ storage: tmp(), masterSeed: SEED, bootstrap: testnet.bootstrap })
  t.after(() => owner.close())
  const channel = owner.status().channel

  const device = await createNode({
    storage: tmp(),
    tracker: channel,
    masterSeed: SEED,
    join: true,
    bootstrap: testnet.bootstrap
  })
  t.after(() => device.close())
  assert.equal(device.status().channel, channel)
  assert.notEqual(device.status().writer, channel, 'the device has its own writer core')

  const end = Date.now() + 15_000
  while (!device.channel.writable && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(device.channel.writable, true, 'the claim sent at open was admitted')
})
