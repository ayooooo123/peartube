import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const dirs = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-unclaimable-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const settle = (write, ms) =>
  Promise.race([
    write.then(
      () => 'landed',
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, ms, 'still waiting'))
  ])

const until = async (fn, ms = 20_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('timed out')
}

// Another identity follows that channel as its own, as a phone whose seed no longer matches the account.
async function unclaimableFollower(t) {
  const owner = await createNode({ storage: tmp(), bootstrap: [] })
  const channel = owner.status().channel
  await owner.close()
  const node = await createNode({ storage: tmp(), bootstrap: [], tracker: channel })
  t.after(() => node.close())
  assert.equal(node.status().writable, false)
  return node
}

test('a bounded write to a channel the device can neither write nor claim fails once no grant arrives', async (t) => {
  const node = await unclaimableFollower(t)
  const op = { type: 'announce', id: 'yt:unclaimable01:s01e01', title: 'Unclaimable' }
  const outcome = await settle(node.append(op, { unadmittedWaitMs: 500 }), 3_000)
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})

test('a write without a bound still waits for a grant, as publish does', async (t) => {
  const node = await unclaimableFollower(t)
  const op = { type: 'announce', id: 'yt:unclaimable02:s01e01', title: 'Waits' }
  assert.equal(await settle(node.append(op), 1_500), 'still waiting')
})

test('a bounded write that timed out still lands once the owner comes back and grants the device', async (t) => {
  const testnet = await createTestnet(3)
  const ownerStorage = tmp()
  let a = await createNode({ storage: ownerStorage, bootstrap: testnet.bootstrap })
  const channel = a.status().channel
  await a.close()
  const b = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap, tracker: channel })
  assert.equal(b.status().writable, false)
  t.after(async () => {
    await b.close()
    await a.close()
    await testnet.destroy()
  })
  const bytes = randomBytes(1000)
  const op = await b.put({ id: 'imdb:tt0000041', title: 'Held' }, Readable.from([bytes]))
  const outcome = await settle(b.append(op, { unadmittedWaitMs: 300 }), 3_000)
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )

  a = await createNode({ storage: ownerStorage, bootstrap: testnet.bootstrap })
  assert.equal(a.status().channel, channel)
  await a.grantWriter(b.status().writer, { role: 'writer' })
  const [hit] = await until(async () => {
    const hits = await a.search('imdb:tt0000041')
    return hits.length ? hits : null
  })
  assert.equal(hit.sha256, createHash('sha256').update(bytes).digest('hex'))
})
