// After a read moves to another copy of the same file, entry health reports whether the lookup of
// the serving copy's topic settled, not the listed copy's. On a local testnet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-failover-'))
const sha = (b) => createHash('sha256').update(b).digest('hex')

async function until(fn, ms = 180_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

test(
  'after a failover, entry health reports the discovery verdict of the serving copy topic',
  { timeout: 300_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const a = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const c = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    let aClosed = false
    t.after(async () => {
      await c.close()
      if (!aClosed) await a.close()
      await testnet.destroy()
    })

    const bytes = randomBytes(3 * 1024 * 1024 + 11)
    const id = 'imdb:tt0062622'
    const pubA = await a.publish({ id, title: 'Same File' }, Readable.from([bytes]))
    const pubC = await c.publish({ id, title: 'Same File' }, Readable.from([bytes]))
    assert.notEqual(pubA.blobs, pubC.blobs, 'two uploads of one file are two cores')

    // The teardown releases held flushes and restores the real flush before the viewer closes.
    const v = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const flushes = []
    t.after(async () => {
      delete v.swarm.flush
      for (const resolve of flushes) resolve(true)
      await v.close()
    })
    for (const p of [a, c]) await v.addSource({ key: p.status().channel, kind: 'channel' })
    const api = createApi({ node: v, acquirer: null })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    t.after(() => api.close())
    const base = `http://127.0.0.1:${api.address().port}`
    const info = (key) =>
      fetch(`${base}/v1/entries/info?key=${encodeURIComponent(key)}`).then((r) => r.json())
    const [hit] = await until(async () => {
      const list = await v.search(id)
      return list.length === 1 && (await info(list[0].key)).health?.otherCopies === 1 && list
    })
    const entry = await v.findEntry(hit.key)
    assert.equal(entry.blobs, pubA.blobs, "the first followed channel's copy is listed")

    // The viewer reads the first and last bytes while the listed copy's publisher is online.
    const head = await fetch(hit.streamUrl, { headers: { Range: 'bytes=0-65535' } })
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), bytes.subarray(0, 65536))
    const tail = await fetch(hit.streamUrl, { headers: { Range: 'bytes=-4096' } })
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(bytes.length - 4096))

    // The listed copy's publisher leaves, so the full read moves to the other copy.
    aClosed = true
    await a.close()
    const full = Buffer.from(await (await fetch(hit.streamUrl)).arrayBuffer())
    assert.equal(sha(full), sha(bytes), 'exact bytes from the other copy')

    // The lookup of the serving copy's own topic settles.
    const servingEntry = { blobs: pubC.blobs, blob: pubC.blob }
    await until(() => v.entryHealth(servingEntry).discoverySettled === true)
    assert.equal(v.entryHealth(entry).usingOtherCopy, true)

    // Every flush of the viewer's swarm is held. A new lookup round for the listed copy clears
    // its verdict at once and then waits at the held flush.
    v.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
    const realNow = Date.now
    const clock = t.mock.method(Date, 'now', () => realNow() + 6_000)
    v.lookupContent(pubA.blobs)
    clock.mock.restore()

    // Health follows the serving copy's verdict, not the listed copy's unsettled round.
    assert.equal(
      v.entryHealth(servingEntry).discoverySettled,
      true,
      "the serving copy's own lookup is settled"
    )
    const health = v.entryHealth(entry)
    assert.equal(health.usingOtherCopy, true, 'health reports the copy that serves')
    assert.equal(
      health.discoverySettled,
      true,
      "health reads the serving copy's lookup, not the listed copy's round that is still running"
    )
  }
)
