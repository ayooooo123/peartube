// "Create channel" with the settings that each app really sends. An app that left out the `found` mark got a channel
// that nobody founded, and a mark that counts too often gives the creator's log a second history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeOptions, normalizeAppSettings } from '../src/app-settings.js'
import { createNode } from '../src/index.js'
import { deriveIdentity } from '../src/mnemonic.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const OTHER = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
const identityOf = (phrase) => {
  const id = deriveIdentity(phrase)
  return { channelKey: id.channelKey, masterSeed: id.masterSeedHex() }
}
const { channelKey, masterSeed } = identityOf(PHRASE)

// `create`: the first start. `later`: every start after it, from the saved settings.
const APPS = {
  // ios/App/AppModel.swift confirmNewChannelPhraseAndStart
  iphone: { create: { settings: { found: true }, masterSeed }, later: { settings: {} } },
  // android/.../AppModel.kt and desktop/src/app.rs (start_founding)
  'android and mac': {
    create: { settings: { tracker: channelKey, mnemonic: PHRASE, found: true } },
    later: { settings: { tracker: channelKey } }
  }
}

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-create-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// The options of worklet/worker.js `start` for what an app sends.
function startOptions(storage, { settings, masterSeed: seed = null }) {
  const opts = nodeOptions(
    { ...normalizeAppSettings(settings), masterSeed: seed },
    { trackersDir: storage, defaultFolder: 'node' }
  )
  return { ...opts, storage, found: Boolean(settings.found), bootstrap: [], lan: false }
}

async function session(storage, sent, fn, extra = {}) {
  const node = await createNode({ ...startOptions(storage, sent), ...extra })
  try {
    return await fn(node)
  } finally {
    await node.close()
  }
}

const row = (id) => ({ id, positionMs: 1, durationMs: 9, updatedAt: 9 })

async function assertCanWrite(node, id) {
  const status = node.status()
  assert.equal(status.channel, channelKey)
  assert.equal(status.writer, channelKey, 'writes in the log of the creator')
  assert.equal(status.writable, true)
  assert.equal(status.channelProblem, '')
  const account = await node.accountSyncStatus()
  assert.equal(account.problem, '')
  assert.equal(account.writable, true, 'the account status agrees: a write lands on this device')
  await node.accountPut(`watch:${id}`, row(id))
  assert.ok(await node.accountGet(`watch:${id}`))
}

async function assertWaits(node) {
  const status = node.status()
  assert.notEqual(status.writer, status.channel, 'never writes in the log of the creator')
  assert.equal(status.writable, false)
  assert.equal(status.channelProblem, 'waits-for-channel-copy')
  const account = await node.accountSyncStatus()
  assert.equal(account.problem, 'waits-for-device')
  assert.equal(account.writable, false, 'a device that waits for its first record cannot save')
}

for (const [app, { create, later }] of Object.entries(APPS)) {
  test(`${app}: a created channel takes writes at once and after a restart`, async (t) => {
    const storage = folder(t)
    await session(storage, create, (node) => assertCanWrite(node, 'first'))
    await session(storage, later, (node) => assertCanWrite(node, 'second'))
    await session(storage, later, (node) => assertCanWrite(node, 'third'))
  })

  test(`${app}: the mark founds nothing on a device that already holds the words`, async (t) => {
    const storage = folder(t)
    await session(storage, { settings: { mnemonic: PHRASE } }, assertWaits)
    await session(storage, create, assertWaits)
    await session(storage, later, assertWaits)
  })
}

// A channel this store only joined must not be founded later, not even when its words come back with the mark: the join
// is the record of the person following the channel, and founding it again makes this device a second writer of it.
test('a channel this store joined is not founded again when its words return with the mark', async (t) => {
  const creator = folder(t)
  const linked = folder(t)
  const other = identityOf(OTHER)
  // Another device founds and publishes the channel.
  await session(creator, { settings: { found: true }, masterSeed }, (node) =>
    assertCanWrite(node, 'a1')
  )
  // This device links the channel with no peer and no blocks, then creates its own.
  await session(linked, { settings: { tracker: channelKey, mnemonic: PHRASE } }, assertWaits, {
    join: true
  })
  const asked = { replaceAccount: true }
  const own = { settings: { found: true }, masterSeed: other.masterSeed }
  const foundsOwn = (node) => {
    assert.equal(node.status().channel, other.channelKey)
    assert.equal(node.status().writer, other.channelKey, 'this device founded its own channel')
  }
  await session(linked, own, foundsOwn, asked)
  // The linked words come back with the mark: they must not found the channel this store only joined.
  const back = { settings: { tracker: channelKey, found: true }, masterSeed }
  const foundsNothing = (node) => {
    assert.equal(node.status().channel, channelKey)
    assert.notEqual(
      node.status().writer,
      channelKey,
      'never a second writer of a channel this store joined'
    )
    assert.equal(node.status().writable, false)
  }
  await session(linked, back, foundsNothing, asked)
})

test('a mark without words founds nothing', async (t) => {
  const storage = folder(t)
  await session(storage, { settings: { mnemonic: PHRASE } }, assertWaits)
  await session(storage, { settings: { found: true } }, assertWaits)
})

test('a mark counts for the words sent with it, not for another channel', async (t) => {
  const storage = folder(t)
  const other = identityOf(OTHER)
  const sent = { settings: { tracker: channelKey, found: true }, masterSeed: other.masterSeed }
  await session(storage, sent, (node) => {
    assert.equal(node.status().channel, channelKey)
    assert.notEqual(node.status().writer, channelKey)
  })
  const saved = JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8'))
  assert.notEqual(saved.founded, channelKey)
})

test('a follower of another channel has no problem to report', async (t) => {
  const storage = folder(t)
  const sent = { settings: { tracker: identityOf(OTHER).channelKey } }
  await session(storage, sent, (node) => {
    assert.equal(node.status().writable, false)
    assert.equal(node.status().channelProblem, '')
  })
})
