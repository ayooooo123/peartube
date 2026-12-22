import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { createNodeMethods } from '../worklet/node-methods.js'

function startNode(storage, seed) {
  const masterSeed = seed.repeat(32)
  const identity = deriveIdentityFromSeed(masterSeed)
  const tracker = identity.channelKey
  identity.zeroize()
  return createNode({
    storage,
    bootstrap: [],
    tracker,
    found: true,
    masterSeed,
    streamServer: false
  })
}

test('Import from a linked Mac ignores phone uploads on the first attempt and retry', async (t) => {
  const net = await createTestnet(3)
  const root = mkdtempSync(join(tmpdir(), 'pt-writers-'))
  const storage = join(root, 'mac')
  const masterSeed = 'a1'.repeat(32)
  const opts = { masterSeed, bootstrap: net.bootstrap, streamServer: false }
  let phone, mac
  t.after(async () => {
    await mac?.close()
    await phone?.close()
    await net.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  phone = await createNode({ ...opts, storage: join(root, 'phone') })
  const sourceChannel = phone.status().channel
  const upload = async (node, id) =>
    node.append(await node.put({ id, title: id }, Readable.from([Buffer.alloc(1024, 7)])))
  await upload(phone, 'imdb:tt0816691')
  mac = await createNode({ ...opts, storage, tracker: sourceChannel, join: true })
  assert.equal((await mac.claimWithSeed(masterSeed, { alias: 'Mac' })).claimed, true)
  await t.waitFor(async () => assert.equal((await mac.search('imdb:tt0816691')).length, 1), {
    timeout: 20000
  })
  await upload(mac, 'imdb:tt0816692')
  await t.waitFor(async () => assert.equal((await phone.search('imdb:tt0816692')).length, 1), {
    timeout: 20000
  })
  await mac.close()
  mac = await startNode(storage, 'b2')
  const methods = createNodeMethods({ current: () => mac, update: () => {} })
  const report = await methods.migrateLocalLibrary({ sourceChannel })
  assert.equal(report.failed, 0)
  assert.equal(report.importedChannel, sourceChannel)
  assert.equal(report.migrated, 1)
  assert.equal((await mac.search('imdb:tt0816691')).length, 0)
  assert.equal((await mac.search('imdb:tt0816692')).length, 1)
  await mac.close()
  mac = await startNode(storage, 'b2')
  const retried = await methods.migrateLocalLibrary({ sourceChannel })
  assert.equal(retried.failed, 0)
  assert.equal(retried.migrated, 0)
  assert.equal(retried.importedChannel, sourceChannel)
})

test('Replace A with B then Import B into C publishes only B uploads', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-explicit-import-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  let sourceChannel
  for (const [seed, id] of [
    ['a1', 'imdb:tt0816691'],
    ['b2', 'imdb:tt0816692']
  ]) {
    const node = await startNode(storage, seed)
    try {
      await node.append(await node.put({ id, title: id }, Readable.from([Buffer.alloc(1024, 7)])))
      sourceChannel = node.status().channel
    } finally {
      await node.close()
    }
  }
  const c = await startNode(storage, 'c3')
  t.after(() => c.close())
  const methods = createNodeMethods({ current: () => c, update: () => {} })
  const report = await methods.migrateLocalLibrary({ sourceChannel })
  assert.equal(report.migrated, 1)
  assert.equal(report.importedChannel, sourceChannel)
  assert.equal((await c.search('imdb:tt0816691')).length, 0)
  assert.equal((await c.search('imdb:tt0816692')).length, 1)
})

for (const kind of ['private', 'missing', 'duplicate', 'linked', 'linked missing']) {
  test(`switching accounts counts ${kind} uploads correctly on retry`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-upload-switch-'))
    const start = (seed) => startNode(storage, seed)
    let node = await start('a1')
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const op = await node.put(
      { id: 'imdb:tt0816692', title: 'First upload', private: kind === 'private' },
      Readable.from([Buffer.alloc(1024, 7)])
    )
    if (kind.endsWith('missing')) op.blobs = '77'.repeat(32)
    await node.append(op)
    const sourceChannel = node.status().channel
    await node.close()
    const linked = kind.startsWith('linked')
    if (linked) {
      // A linked Mac has a local writer and blob but no record of founding this channel.
      const file = join(storage, 'identity.json')
      const identity = JSON.parse(readFileSync(file, 'utf8'))
      writeFileSync(file, JSON.stringify({ ...identity, founded: '', formerFounded: [] }))
    }
    node = await start('b2')
    const methods = createNodeMethods({ current: () => node, update: () => {} })
    const run = () => methods.migrateLocalLibrary(linked ? { sourceChannel } : {})
    const first = await run()
    const duplicate = kind === 'duplicate' || kind === 'linked'
    assert.equal(first.migrated, duplicate ? 1 : 0)
    assert.equal(
      first.failed,
      duplicate ? 0 : 1,
      'a skipped private or unavailable upload is not success'
    )
    await node.close()
    node = await start('b2')
    const retry = await run()
    if (kind === 'linked missing') {
      assert.ok(!first.importedChannel && !retry.importedChannel)
    } else if (linked) {
      assert.equal(first.importedChannel, sourceChannel)
      assert.equal(retry.importedChannel, sourceChannel)
      const unknown = await methods.migrateLocalLibrary({ sourceChannel: 'ff'.repeat(32) })
      assert.ok(
        unknown.failed > 0 && !unknown.importedChannel,
        'missing source must not look imported'
      )
    }
    assert.equal(retry.migrated, 0)
    assert.equal(retry.failed, duplicate ? 0 : 1, 'reopening must not retire an incomplete upload')
    assert.equal(retry.skipped, duplicate ? 1 : 0, 'only a genuine duplicate is a successful skip')
  })
}
