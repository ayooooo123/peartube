// A device claim must survive a connection that drops while the claim waits to reach the log.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import createTestnet from 'hyperdht/testnet.js'
import { decodeAccountOp } from '../src/account-apply.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

async function waitFor(fn, { timeoutMs = 15_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

// Hyperswarm closes one of two connections that two peers dial to each other at the same time, so a device can have no
// peer for a moment while its account write waits. The claim must go on, and one claim must be in the log.
test(
  'a device claim goes on when its only connection drops after the append',
  { timeout: 60_000 },
  async (t) => {
    const dht = await createTestnet(3)
    const dirA = mkdtempSync(join(tmpdir(), 'pt-acc-drop-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-acc-drop-b-'))
    let nodeA = null
    let nodeB = null
    t.after(async () => {
      await Promise.allSettled([nodeA?.close(), nodeB?.close(), dht.destroy()])
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })
    nodeA = await createNode({
      storage: dirA,
      mnemonic: PHRASE,
      found: true,
      bootstrap: dht.bootstrap
    })
    nodeB = await createNode({
      storage: dirB,
      mnemonic: PHRASE,
      join: true,
      bootstrap: dht.bootstrap
    })
    await nodeB.connectPeer(nodeA.peerKey)

    // Every connection of B closes right after the claim is appended, before the wait for it starts.
    const claims = []
    let peersAfterAppend = null
    const append = Autobee.prototype.append
    t.mock.method(Autobee.prototype, 'append', async function (value, opts) {
      const res = await append.call(this, value, opts)
      if (!opts?.optimistic || decodeAccountOp(value)?.type !== 'claim') return res
      claims.push(this)
      if (claims.length > 1) return res
      const conns = [...nodeB.swarm.connections]
      await Promise.all(
        conns.map(
          (conn) =>
            new Promise((resolve) => {
              conn.once('close', resolve)
              conn.destroy()
            })
        )
      )
      peersAfterAppend = nodeB.swarm.connections.size
      return res
    })

    const err = await nodeB.accountClaimDevice('Linked Phone').then(
      () => null,
      (e) => e
    )
    assert.equal(peersAfterAppend, 0, 'B had no peer when the wait started')
    assert.equal(err, null, `the claim goes on after the drop: ${err?.message}`)

    await nodeB.connectPeer(nodeA.peerKey)
    await waitFor(() => claims[0].writable, {
      timeoutMs: 30_000,
      label: 'the claim makes B a writer'
    })
    await nodeB.accountClaimDevice('Linked Phone')
    assert.equal(claims.length, 1, 'the claim was appended once')
  }
)
