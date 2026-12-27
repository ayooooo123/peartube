// "Create channel" on a fresh install: the first launch already opened a node that founded a channel of a random seed.
// createNode dropped `found`, so the phrase's channel opened as a stranger: no init, no meta/owner, a claim that apply
// refuses forever, and a `founded` record still naming the first launch's channel (Pixel 5a and 9 Pro, 2026-12-15).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { deriveIdentity, deriveIdentityFromSeed } from '../src/mnemonic.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const { channelKey, ownerPublicKey } = deriveIdentity(PHRASE)
const WATCH_KEY = 'watch:imdb:tt0894001'
const watch = (positionMs) => ({
  key: 'imdb:tt0894001',
  id: 'imdb:tt0894001',
  positionMs,
  durationMs: 600_000,
  updatedAt: 1_700_000_000_000 + positionMs
})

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

async function save(node, id, title) {
  const op = await node.put({ id, title }, Readable.from([Buffer.alloc(1000, 7)]))
  await within(node.append(op, { unadmittedWaitMs: 500 }), 10_000, 'the write')
}

// First launch (no phrase), optionally saving an item, then "Create channel" with the phrase, as
// AppModel.confirmNewChannelPhraseAndStart does. Returns the store and the first launch's channel; `use` runs on the
// node "Create channel" opened.
async function createChannelAfterFirstLaunch({ firstSave = null, use = null } = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-new-channel-'))
  dirs.push(storage)
  const first = await createNode({ storage, bootstrap: [] })
  const firstChannel = first.status().channel
  assert.notEqual(firstChannel, channelKey)
  if (firstSave) await save(first, firstSave.id, firstSave.title)
  await first.close()

  const created = await createNode({
    storage,
    bootstrap: [],
    tracker: channelKey,
    mnemonic: PHRASE,
    found: true,
    // A save makes the first launch's account a used one, which Create replaces only when the person said so.
    replaceAccount: Boolean(firstSave)
  })
  try {
    assert.equal(created.status().channel, channelKey)
    assert.equal(
      created.status().writer,
      channelKey,
      'Create opens the channel as its genesis writer'
    )
    await within(created.claimWithMnemonic(PHRASE, { alias: 'Phone' }), 10_000, 'the device claim')
    if (use) await use(created)
  } finally {
    await created.close()
  }
  return { storage, firstChannel }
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
    await save(node, 'yt:newchannel1:s01e01', 'First save')
    const [hit] = await node.search('yt:newchannel1:s01e01')
    assert.equal(hit?.title, 'First save', 'the write landed in the library')
  } finally {
    await node.close()
  }
}

function readIdentity(storage) {
  return JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8'))
}

test('a channel created after the first launch stays writable on the next start and takes a write', async () => {
  const { storage } = await createChannelAfterFirstLaunch()
  assert.equal(
    readIdentity(storage).founded,
    channelKey,
    'identity.json records the channel this device founded'
  )
  await assertWritable(storage)
})

test('Create channel founds the account too, so device sync takes writes now and on the next start', async () => {
  const { storage } = await createChannelAfterFirstLaunch({
    use: async (created) => {
      // Offline (no peers), only the account's genesis writer can index a write.
      await assert.doesNotReject(
        within(created.accountPut(WATCH_KEY, watch(1_000)), 10_000, 'the account write'),
        'this device founded the account, so it indexes its own write'
      )
      assert.equal((await created.accountGet(WATCH_KEY))?.value.positionMs, 1_000)
    }
  })
  const node = await createNode({ storage, bootstrap: [], tracker: channelKey })
  try {
    assert.equal((await node.accountGet(WATCH_KEY))?.value.positionMs, 1_000)
    await assert.doesNotReject(
      within(node.accountPut(WATCH_KEY, watch(2_000)), 10_000, 'the next account write')
    )
    assert.equal((await node.accountGet(WATCH_KEY))?.value.positionMs, 2_000)
  } finally {
    await node.close()
  }
})

test('Create channel keeps the first launch channel as a source for the local library import', async () => {
  const id = 'yt:firstlaunch1:s01e01'
  const { storage, firstChannel } = await createChannelAfterFirstLaunch({
    firstSave: { id, title: 'Saved on first launch' },
    use: async (created) => {
      const res = await created.migrateLocalLibrary()
      assert.equal(res.failed, 0, res.errors.join('; '))
      const [hit] = await created.search(id)
      assert.equal(hit?.title, 'Saved on first launch', 'the first launch item moved over')
    }
  })
  assert.deepEqual(readIdentity(storage).formerFounded, [firstChannel])
})

// The first attempt is a Create (the mark is on): its claim resolves in memory - a founder claims its own channel
// instead of waiting for a peer, and the channel is already writable, so claimChannel appends no claim record
// (src/node/devices.js). The app gives up on that attempt, and the retry has to found the account and claim again.
// The claim's outcome is asserted, so a change that stops exercising it fails here.
// (Without the mark on the first attempt the folder looks like a linked device: create-channel-starts.test.js.)
async function retryCreate({ firstLaunch }) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-new-channel-retry-'))
  const linked = mkdtempSync(join(tmpdir(), 'peartube-new-channel-linked-'))
  dirs.push(storage, linked)
  if (firstLaunch) await (await createNode({ storage, bootstrap: [] })).close()
  const abandoned = await createNode({
    storage,
    bootstrap: [],
    tracker: channelKey,
    mnemonic: PHRASE,
    found: true
  })
  const first = await within(
    abandoned.claimWithMnemonic(PHRASE, { alias: 'Phone' }),
    10_000,
    'the first claim'
  )
  assert.equal(
    first.claimed,
    true,
    'a founder claims its own channel instead of waiting for a peer'
  )
  assert.equal(
    first.reopenNeeded,
    false,
    'the channel is already open and writable, so the claim needs no reopen'
  )
  assert.equal(first.writer, channelKey, 'the first claim writes in the log of the creator')
  await abandoned.close()

  const testnet = await createTestnet(3)
  const { bootstrap } = testnet
  const retried = await createNode({
    storage,
    bootstrap,
    tracker: channelKey,
    mnemonic: PHRASE,
    found: true
  })
  let other = null
  try {
    assert.equal(retried.status().writer, channelKey, 'the retry opens the genesis writer')
    await retried.channel.update()
    const owner = await retried.channel.view.get(Buffer.from('meta/owner'))
    assert.equal(owner?.value.toString(), ownerPublicKey, 'the channel has its init and owner')
    await within(retried.claimWithMnemonic(PHRASE, { alias: 'Phone' }), 10_000, 'the device claim')
    await within(retried.accountPut(WATCH_KEY, watch(1_000)), 10_000, 'the account write')

    // A second device of the phrase claims into the account; apply admits it only against the account's owner.
    other = await createNode({ storage: linked, bootstrap, mnemonic: PHRASE, join: true })
    await other.connectPeer(retried.peerKey)
    await within(other.accountClaimDevice('Tablet'), 30_000, 'the second device claim')
    await assert.doesNotReject(
      within(other.accountPut(WATCH_KEY, watch(5_000)), 20_000, 'the second device write'),
      'the account has its init and owner, so apply admits the second device'
    )
    let synced = null
    for (let i = 0; i < 100 && synced !== 5_000; i++) {
      synced = (await retried.accountGet(WATCH_KEY))?.value.positionMs
      if (synced !== 5_000) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(synced, 5_000, 'the second device write reaches this device')
  } finally {
    await Promise.allSettled([retried.close(), other?.close()])
    await testnet.destroy()
  }
  assert.equal(readIdentity(storage).founded, channelKey, 'the retry records the founded channel')
  await assertWritable(storage)
  const next = await createNode({ storage, bootstrap: [], tracker: channelKey })
  try {
    await assert.doesNotReject(
      within(next.accountPut(WATCH_KEY, watch(9_000)), 10_000, 'the next account write'),
      'the account stays founded here on the next start'
    )
  } finally {
    await next.close()
  }
}

test('a Create whose first attempt is abandoned is retried and ends writable, with init, owner and the record', () =>
  retryCreate({ firstLaunch: true }))

test('a Create whose first attempt is abandoned on a fresh install founds the account with its owner', () =>
  retryCreate({ firstLaunch: false }))

test('a malformed formerFounded list stops the start and keeps its bytes, as a malformed founded does', async () => {
  const { storage } = await createChannelAfterFirstLaunch()
  const file = join(storage, 'identity.json')
  const identity = JSON.parse(readFileSync(file, 'utf8'))
  const malformed = JSON.stringify({ ...identity, formerFounded: identity.formerFounded[0] })
  writeFileSync(file, malformed)
  let node = null
  try {
    await assert.rejects(
      (async () => {
        node = await createNode({ storage, bootstrap: [], tracker: channelKey })
      })(),
      /Corrupt state file/,
      'the start refuses the list instead of dropping the older channel'
    )
  } finally {
    await node?.close()
  }
  const kept = readdirSync(storage).filter((name) => name.startsWith('identity.json'))
  assert.ok(
    kept.some((name) => readFileSync(join(storage, name), 'utf8') === malformed),
    'the malformed list is kept as written'
  )
})

test('a store folder left behind with a malformed formerFounded list is not marked complete', async () => {
  const { storage: left } = await createChannelAfterFirstLaunch()
  const file = join(left, 'identity.json')
  const identity = JSON.parse(readFileSync(file, 'utf8'))
  writeFileSync(file, JSON.stringify({ ...identity, formerFounded: identity.formerFounded[0] }))
  const storage = mkdtempSync(join(tmpdir(), 'peartube-new-channel-active-'))
  dirs.push(storage)
  const node = await createNode({ storage, bootstrap: [] })
  try {
    const res = await node.migrateLocalLibrary({ legacyDirs: [left] })
    assert.equal(res.dirs[0]?.complete, false, 'the folder may still hold an older channel')
    assert.ok(res.failed > 0, 'the malformed list is reported')
  } finally {
    await node.close()
  }
})

test('a store folder left behind keeps its first launch channel as an import source', async () => {
  const id = 'yt:firstlaunch2:s01e01'
  const { storage: left } = await createChannelAfterFirstLaunch({
    firstSave: { id, title: 'Saved before Create' }
  })
  const storage = mkdtempSync(join(tmpdir(), 'peartube-new-channel-active-'))
  dirs.push(storage)
  const node = await createNode({ storage, bootstrap: [] })
  try {
    const res = await node.migrateLocalLibrary({ legacyDirs: [left] })
    assert.equal(res.failed, 0, res.errors.join('; '))
    const [hit] = await node.search(id)
    assert.equal(hit?.title, 'Saved before Create', 'the first launch item moved over')
  } finally {
    await node.close()
  }
})

test('opening another channel keeps the founded record of the active identity', async () => {
  const { storage } = await createChannelAfterFirstLaunch()
  const other = deriveIdentityFromSeed('5a'.repeat(32)).channelKey
  const node = await createNode({ storage, bootstrap: [], tracker: other })
  try {
    assert.equal(node.status().channel, other)
    assert.equal(
      (await node.identity()).accessUri,
      undefined,
      'no subscriber pass from the active seed for a channel of another seed'
    )
  } finally {
    await node.close()
  }
  assert.equal(readIdentity(storage).founded, channelKey)
})
