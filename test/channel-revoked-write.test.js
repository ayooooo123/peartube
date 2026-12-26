import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import Hyperblobs from 'hyperblobs'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const dirs = []
const tmp = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-revoked-channel-${label}-`))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    if (await fn()) return
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

const publish = (node, id) =>
  node.publish({ id, title: `Film ${id}` }, Readable.from([randomBytes(512)]))

test(
  'a channel write from a removed device is refused, not reported as saved',
  { timeout: 180_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const masterSeed = randomBytes(32).toString('hex')
    const a = await createNode({ storage: tmp('a'), bootstrap: testnet.bootstrap, masterSeed })
    const tracker = (await a.identity()).channel
    const b = await createNode({
      storage: tmp('b'),
      bootstrap: testnet.bootstrap,
      tracker,
      masterSeed,
      join: true
    })
    t.after(async () => {
      await b.close()
      await a.close()
      await testnet.destroy()
    })
    const writer = b.status().writer
    const sees = async (node, id) => (await node.search(id)).length === 1
    const isRevoked = async () =>
      Boolean(await b.channel.view.get(b4a.from(`revoked/${writer}`), { timeout: 5_000 }))

    await a.grantWriter(writer, { role: 'owner', alias: 'Phone B', indexer: true })
    await until(() => b.channel.writable, 45_000, 'device B becomes an owner')

    // Control: before the removal B's write lands and reaches A. The second one sits in the old shared core, which
    // the rechunk job moves to a core of its own.
    await publish(b, 'imdb:tt0842001')
    const bytes = randomBytes(300 * 1024)
    const slot = b.store.get({ name: 'blobs' })
    await slot.ready()
    const blob = await new Hyperblobs(slot, { blockSize: 64 * 1024 }).put(bytes)
    await b.append({
      type: 'announce',
      id: 'imdb:tt0842002',
      title: 'Old Shared Core',
      size: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      blobs: b4a.toString(slot.key, 'hex'),
      blob
    })
    await until(() => sees(a, 'imdb:tt0842001'), 45_000, "A reads B's first write")
    await until(() => sees(a, 'imdb:tt0842002'), 45_000, "A reads B's second write")
    assert.equal((await b.rechunkLegacyBlobs({ limit: 0 })).total, 1, 'the job has work before')

    assert.equal((await a.revokeWriter(writer)).revoked, true)
    await until(isRevoked, 45_000, 'B reads its removal')

    const refused = (err) => err.code === 'CHANNEL_NOT_WRITABLE' && /was removed/.test(err.message)
    await assert.rejects(() => publish(b, 'imdb:tt0842003'), refused)
    const [{ key }] = await b.search('imdb:tt0842001')
    await assert.rejects(() => b.remove(key), refused)
    assert.equal(await sees(b, 'imdb:tt0842003'), false)
    assert.equal(await sees(b, 'imdb:tt0842001'), true, 'a refused remove keeps the entry')

    // The entry cannot move, so the bytes it names must stay.
    assert.equal((await b.rechunkLegacyBlobs({ foreground: true })).migrated, 0)
    assert.equal(
      await slot.has(blob.blockOffset, blob.blockOffset + blob.blockLength),
      true,
      'the rechunk job on a removed device keeps the only copy'
    )

    // Linking a device sends this claim before its grant arrives, so it must not fail. It restores nothing itself.
    await b.claimWithSeed(masterSeed)
    assert.equal(await isRevoked(), true)
    await assert.rejects(() => b.remove(key), refused)
    // A device its owner links again writes as before.
    await a.grantWriter(writer, { role: 'owner', alias: 'Phone B', indexer: true })
    await until(async () => !(await isRevoked()), 45_000, 'B reads its new grant')
    await publish(b, 'imdb:tt0842004')
    await until(() => sees(a, 'imdb:tt0842004'), 45_000, 'A reads the write after the new grant')
  }
)
