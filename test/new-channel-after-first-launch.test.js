// "Create channel" on a fresh install: the first launch already opened a node that founded a channel of a random seed.
// createNode dropped `found`, so the phrase's channel opened as a stranger: no init, no meta/owner, a claim that apply
// refuses forever, and a `founded` record still naming the first launch's channel (Pixel 5a and 9 Pro, 2026-12-15).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { deriveIdentity } from '../src/mnemonic.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const { channelKey } = deriveIdentity(PHRASE)

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms)
    )
  ])

// First launch (no phrase), then "Create channel" with the phrase, as AppModel.confirmNewChannelPhraseAndStart does.
async function createChannelAfterFirstLaunch() {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-new-channel-'))
  dirs.push(storage)
  const first = await createNode({ storage, bootstrap: [] })
  assert.notEqual(first.status().channel, channelKey)
  await first.close()

  const created = await createNode({
    storage,
    bootstrap: [],
    tracker: channelKey,
    mnemonic: PHRASE,
    found: true
  })
  try {
    assert.equal(created.status().channel, channelKey)
    assert.equal(
      created.status().writer,
      channelKey,
      'Create opens the channel as its genesis writer'
    )
    await within(created.claimWithMnemonic(PHRASE, { alias: 'Phone' }), 10_000, 'the device claim')
  } finally {
    await created.close()
  }
  return storage
}

async function assertWritable(storage) {
  const node = await within(
    createNode({ storage, bootstrap: [], tracker: channelKey }),
    20_000,
    'the next start'
  )
  try {
    assert.equal(
      node.status().writer,
      channelKey,
      'the next start opens it as its genesis writer again'
    )
    const op = await node.put(
      { id: 'yt:newchannel1:s01e01', title: 'First save' },
      Readable.from([Buffer.alloc(1000, 7)])
    )
    await within(node.append(op, { unadmittedWaitMs: 500 }), 10_000, 'the write')
    const [hit] = await node.search('yt:newchannel1:s01e01')
    assert.equal(hit?.title, 'First save', 'the write landed in the library')
  } finally {
    await node.close()
  }
}

test('a channel created after the first launch stays writable on the next start and takes a write', async () => {
  const storage = await createChannelAfterFirstLaunch()
  assertFounded(storage, channelKey)
  await assertWritable(storage)
})

function assertFounded(storage, key) {
  const { founded } = JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8'))
  assert.equal(founded, key, 'identity.json records the channel this device founded')
}
