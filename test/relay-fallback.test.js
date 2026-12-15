import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'

test('configured relays are available on randomized networks before a forced retry', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-relay-fallback-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const opts = { storage, bootstrap: [], streamServer: false }
  const keys = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)]
  const node = await createNode({ ...opts, relayThrough: [keys[0].toString('hex'), keys[1]] })
  try {
    const choose = node.swarm.relayThrough
    assert.equal(choose(false, { dht: { randomized: false } }), null)
    assert.deepEqual(choose(true, { dht: { randomized: false } }), keys)
    assert.deepEqual(choose(false, { dht: { randomized: true } }), keys)
  } finally {
    await node.close()
  }
  const direct = await createNode({ ...opts, relayThrough: [] })
  try {
    assert.equal(direct.swarm.relayThrough, null)
  } finally {
    await direct.close()
  }
})
