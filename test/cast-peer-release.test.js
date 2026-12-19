// Every way a sender opens a cast channel joins the receiver's peer on the node. Each failure or cancel on the way
// must leave that peer again: a peer left joined keeps the swarm dialing a TV that no session uses.
// Fails before: a channel open that failed or timed out, a failed call, a stopped or closed open and a dropped
// session all kept the receiver's peer joined.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import SecretStream from '@hyperswarm/secret-stream'
import { createCastController, idleCastState } from '../src/cast.js'
import { pairedToWire, serveControl, stateToWire } from '../src/cast-control.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TV = randomBytes(32).toString('hex')

// A node whose peer joins are counted by owner, as src/node/peer-refs.js keeps them, and whose connections reach a
// TV that answers with `answer`. The `faulted`-th connection (1-based) meets `fault`.
function fakeNode(t, { fault, faulted, answer }) {
  const owners = new Set()
  const conns = []
  let dials = 0
  const node = {
    joined: () => owners.size,
    dials: () => dials,
    conns,
    joinLanTopic() {},
    isLanConnection: () => false,
    leavePeer(key, { owner }) {
      owners.delete(`${key}/${owner}`)
    },
    async connectPeer(key, { owner }) {
      const n = ++dials
      owners.add(`${key}/${owner}`)
      // As the node's own connectPeer: a peer that never connects is left before the dial rejects.
      if (n === faulted && fault === 'connect timeout') {
        await sleep(20)
        owners.delete(`${key}/${owner}`)
        throw new Error('The peer did not connect')
      }
      const a = new SecretStream(true)
      const b = new SecretStream(false)
      a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
      a.on('error', () => {})
      b.on('error', () => {})
      t.after(() => {
        a.destroy()
        b.destroy()
      })
      conns.push(a)
      // A TV that serves no cast channel: the open waits out its 10 s timeout.
      if (n !== faulted || fault !== 'open times out') {
        serveControl(b, {
          handlers: {
            pair: () =>
              answer(n, () =>
                pairedToWire({ deviceId: 'tv', name: 'TV', publicKey: TV, token: 't' })
              ),
            subscribe: () => stateToWire(idleCastState()),
            command: () => answer(n, () => stateToWire(idleCastState()))
          }
        })
      }
      return a
    }
  }
  return node
}

// Each place a sender opens a channel: `run` starts it, then (for a dropped session) opens the faulted one.
const SITES = {
  pair: { faulted: 1, run: (cast) => cast.pairReceiver({ address: TV, code: 'ABC234' }) },
  cast: {
    faulted: 1,
    run: (cast) => cast.castPlay({ receiverId: 'tv', streamUrl: 'https://media.example/film.mp4' })
  },
  attach: { faulted: 1, run: (cast) => cast.castAttach({ receiverId: 'tv' }) },
  // The TV's link drops under a live session, and the sender takes the remote back on a new channel.
  reattach: {
    faulted: 2,
    run: async (cast, node) => {
      await cast.castAttach({ receiverId: 'tv' })
      node.conns[0].destroy()
    }
  }
}

const FAULTS = [
  'open times out',
  'connect timeout',
  'call fails',
  'stop during open',
  'close during open'
]

// Concurrent, so the open timeouts run side by side.
describe(
  'a cast channel that never becomes a session leaves its peer',
  { concurrency: true },
  () => {
    for (const [site, { faulted, run }] of Object.entries(SITES)) {
      for (const fault of FAULTS) {
        test(`${site} × ${fault} leaves no peer joined`, async (t) => {
          const storage = mkdtempSync(join(tmpdir(), 'peartube-cast-peer-release-'))
          t.after(() => rmSync(storage, { recursive: true, force: true }))
          writeFileSync(
            join(storage, 'cast-receivers.json'),
            JSON.stringify([{ id: 'tv', name: 'TV', publicKey: TV, token: 't' }])
          )
          const cast = createCastController({ storage, getNode: () => node })
          t.after(() => cast.close())
          // The TV's answer on the faulted channel: a refusal, or a stop or close of the sender before it answers.
          const answer = async (n, reply) => {
            if (n === faulted && fault === 'call fails') throw new Error('No')
            if (n === faulted && fault === 'stop during open')
              await cast.castStop({ stopPlayback: false })
            if (n === faulted && fault === 'close during open') await cast.close()
            return reply()
          }
          const node = fakeNode(t, { fault, faulted, answer })

          await run(cast, node).catch(() => {})
          // A reattach runs on its own once the link drops: wait for its dial, then for the peer to be left.
          for (let i = 0; i < 750 && (node.dials() < faulted || node.joined() > 0); i++)
            await sleep(20)
          await sleep(100)
          assert.equal(node.dials(), faulted, `${site} × ${fault}: the faulted channel was opened`)
          assert.equal(node.joined(), 0, `${site} × ${fault}: the receiver's peer is still joined`)
        })
      }
    }
  }
)
