// After a read moves to another copy of the same file, the health of the entry checks peer ranges against the topic
// of the copy that serves, not the listed copy's topic. A peer that joins the serving copy's topic and never opens
// its core keeps the ranges unknown. On a local testnet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import Hyperswarm from 'hyperswarm'
import hypercoreCrypto from 'hypercore-crypto'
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
  'after a failover, a silent peer on the serving copy topic keeps the ranges unknown',
  { timeout: 300_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const a = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const c = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const silent = new Hyperswarm({ bootstrap: testnet.bootstrap })
    silent.on('connection', (conn) => conn.on('error', () => {}))
    let aClosed = false
    t.after(async () => {
      await silent.destroy()
      await c.close()
      if (!aClosed) await a.close()
      await testnet.destroy()
    })

    const bytes = randomBytes(3 * 1024 * 1024 + 11)
    const id = 'imdb:tt0062622'
    const pubA = await a.publish({ id, title: 'Same File' }, Readable.from([bytes]))
    const pubC = await c.publish({ id, title: 'Same File' }, Readable.from([bytes]))
    assert.notEqual(pubA.blobs, pubC.blobs, 'two uploads of one file are two cores')

    const v = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    t.after(() => v.close())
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
    assert.equal(
      (await v.findEntry(hit.key)).blobs,
      pubA.blobs,
      "the first followed channel's copy is listed"
    )

    // The viewer reads the first and last bytes while the listed copy's publisher is online.
    const head = await fetch(hit.streamUrl, { headers: { Range: 'bytes=0-65535' } })
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), bytes.subarray(0, 65536))
    const tail = await fetch(hit.streamUrl, { headers: { Range: 'bytes=-4096' } })
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(bytes.length - 4096))

    // The silent peer joins only the other copy's topic. Then the listed copy's publisher leaves.
    await silent
      .join(hypercoreCrypto.discoveryKey(Buffer.from(pubC.blobs, 'hex')), {
        server: true,
        client: false
      })
      .flushed()
    aClosed = true
    await a.close()

    const full = Buffer.from(await (await fetch(hit.streamUrl)).arrayBuffer())
    assert.equal(sha(full), sha(bytes), 'exact bytes from the other copy')
    const after = await info(hit.key)
    assert.equal(after.health.usingOtherCopy, true, 'health reports the copy that serves')
    assert.equal(
      after.health.rangesKnown,
      false,
      "a peer on the serving copy's topic that has not opened its core keeps the ranges unknown"
    )
  }
)
