import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { createNodeMethods } from '../worklet/node-methods.js'

for (const kind of ['private', 'missing', 'duplicate', 'linked']) {
  test(`switching accounts counts ${kind} uploads correctly on retry`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-upload-switch-'))
    const start = (seed) => {
      const masterSeed = seed.repeat(32)
      const identity = deriveIdentityFromSeed(masterSeed)
      const tracker = identity.channelKey
      identity.zeroize()
      return createNode({ storage, bootstrap: [], tracker, found: true, masterSeed, streamServer: false })
    }
    let node = await start('a1')
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const op = await node.put(
      { id: 'imdb:tt0816692', title: 'First upload', private: kind === 'private' },
      Readable.from([Buffer.alloc(1024, 7)])
    )
    if (kind === 'missing') op.blobs = '77'.repeat(32)
    await node.append(op)
    const sourceChannel = node.status().channel
    await node.close()
    const linked = kind === 'linked'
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
    const duplicate = kind === 'duplicate' || linked
    assert.equal(first.migrated, duplicate ? 1 : 0)
    assert.equal(first.failed, duplicate ? 0 : 1, 'a skipped private or unavailable upload is not success')
    await node.close()
    node = await start('b2')
    const retry = await run()
    if (linked) {
      assert.equal(first.importedChannel, sourceChannel)
      assert.equal(retry.importedChannel, sourceChannel)
      const unknown = await methods.migrateLocalLibrary({ sourceChannel: 'ff'.repeat(32) })
      assert.ok(unknown.failed > 0 && !unknown.importedChannel, 'missing source must not look imported')
    }
    assert.equal(retry.migrated, 0)
    assert.equal(retry.failed, duplicate ? 0 : 1, 'reopening must not retire an incomplete upload')
    assert.equal(retry.skipped, duplicate ? 1 : 0, 'only a genuine duplicate is a successful skip')
  })
}
