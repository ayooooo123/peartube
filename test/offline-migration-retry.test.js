import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { createNodeMethods } from '../worklet/node-methods.js'

async function publish(node, id, bytes) {
  await node.append(await node.put({ id, title: id }, Readable.from([bytes])))
}

for (const mode of ['desktop', 'switch', 'account', 'close', 'android']) {
  test(`offline migration after applied history: ${mode}`, { timeout: 20000 }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'pt-retry-'))
    const masterSeed = randomBytes(32).toString('hex')
    const open = async (dir, opts = {}) => {
      const n = await createNode({
        storage: join(root, dir),
        worklet: true,
        bootstrap: [],
        ...opts
      })
      t.after(() => n.close())
      return n
    }
    const founder = await open('owner', { masterSeed })
    const tracker = founder.status().channel
    const legacy = await open('legacy')
    const bytes = randomBytes(4096)
    const id = 'imdb:tt9905131'
    await publish(legacy, id, bytes)
    await legacy.close()
    await publish(founder, 'imdb:tt9905132', randomBytes(1024))
    const original = await open('joined', { masterSeed, tracker })
    let current = original
    let lookups = 0
    const methods = createNodeMethods({
      current: async () => {
        lookups++
        return current
      },
      isCurrentDesktopNode: mode === 'android' ? null : (n) => n === current,
      update: () => {}
    })
    const dir = join(root, 'legacy')
    const marker = join(dir, `.migrated-to-${tracker.slice(0, 16)}`)
    const result = await methods.migrateLocalLibrary({ legacyDirs: [dir], force: true })
    assert.equal(result.failed, 1)
    assert.equal(result.dirs[0].complete, false)
    assert.equal(existsSync(marker), false)
    if (mode === 'switch') current = await open('different')
    if (mode === 'account') {
      const claim = await original.claimWithSeed(randomBytes(32).toString('hex'))
      assert.equal(claim.reopenNeeded, true)
    }
    if (mode === 'close') {
      await original.close()
      current = await open('joined', { masterSeed, tracker })
    }
    const receiver = mode === 'close' ? current : original
    const a = founder.store.replicate(true)
    const b = receiver.store.replicate(false)
    a.pipe(b).pipe(a)
    t.after(() => {
      a.destroy()
      b.destroy()
    })
    const synced = async (key) => {
      await t.waitFor(async () => {
        await receiver.channel.update()
        assert.equal((await receiver.search(key)).length, 1)
      })
      await receiver.channel.updated()
    }
    await synced('imdb:tt9905132')
    if (mode === 'desktop') {
      await t.waitFor(() => assert.ok(existsSync(marker)))
      const [row] = await receiver.search(id)
      assert.equal(row.local, true)
      assert.deepEqual(Buffer.from(await (await fetch(row.streamUrl)).arrayBuffer()), bytes)
      // A second real update must not re-run the forced scan and import later additions.
      const later = await open('legacy')
      await publish(later, 'imdb:tt9905134', randomBytes(1024))
      await later.close()
    }
    const before = receiver.channel.local.length
    await publish(founder, 'imdb:tt9905133', randomBytes(1024))
    await synced('imdb:tt9905133')
    assert.equal(lookups, 1)
    assert.equal(receiver.channel.local.length, before)
    assert.equal((await receiver.search('imdb:tt9905134')).length, 0)
    assert.equal(existsSync(marker), mode === 'desktop')
    if (mode !== 'desktop') {
      assert.equal((await receiver.search(id)).length, 0)
      assert.equal((await current.search(id)).length, 0)
    }
  })
}
