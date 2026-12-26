import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import Protomux from 'protomux'
import { Duplex } from 'streamx'
import { PAIR, PAIR_CANDIDATE } from '../spec/protocols.js'
import { openChannel, serveChannel } from '../src/control-channel.js'
import { createNode } from '../src/index.js'
import { createDevicePairing } from '../src/node/pairing.js'
import { createNodeRuntime } from '../src/node/runtime.js'
import {
  computePairRequestMac,
  createPairCandidateInvite,
  createPairInvite,
  derivePairCandidateKeys,
  derivePairKeys,
  parsePairInvite
} from '../src/pairing.js'
import { createQueue } from '../worklet/helpers.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const PHRASE_OWNER =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
// An inviter no one runs: a join or an accept dialing it fails at its timeout.
const NOWHERE = 'ab'.repeat(32)

// A swarm's peer names, as hyperswarm keeps them: `joinPeer` names a peer, `leavePeer` drops it.
function namingSwarm(fields) {
  const named = new Set()
  return {
    ...fields,
    named,
    peers: { get: (hex) => (named.has(hex) ? { explicit: true } : undefined) },
    joinPeer: (key) => named.add(b4a.toString(key, 'hex')),
    leavePeer: (key) => named.delete(b4a.toString(key, 'hex'))
  }
}

// The private overlay's swarm: it names the peers it joins in a map of its own and has no `peers`.
function privateSwarm(fields) {
  const named = new Set()
  return {
    ...fields,
    named,
    joinPeer: (key) => named.add(b4a.toString(key, 'hex')),
    leavePeer: (key) => named.delete(b4a.toString(key, 'hex'))
  }
}

// Two pairJoins or two pairAccepts run side by side (a retry while the first still looks for its
// peer). Each holds its pair topic on the LAN, and the first to end released the other's hold:
// the attempt still waiting could no longer be found on the LAN.
test('a failed dial keeps the LAN topic of the dial beside it', async (t) => {
  // The dials' timers do not hold the event loop open.
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  // As `network-topics.js` does: a join of a held name does nothing, and a leave deletes it.
  const lan = new Map()
  const session = () => ({ refresh: async () => {}, destroy: async () => {} })
  const swarm = namingSwarm({ join: session, keyPair: { publicKey: Buffer.alloc(32, 1) } })
  const pairing = createDevicePairing({
    identity: {
      idVault: { channelKey: 'c'.repeat(64) },
      isVaultLocked: () => false,
      onVaultLock: () => () => {},
      markAccountUsed: () => {}
    },
    net: {
      swarm,
      lan: null,
      peerConns: new Set(),
      connListeners: new Set(),
      joinLanTopic: (name, topic) => {
        if (!lan.has(name)) lan.set(name, topic)
      },
      leaveLanTopic: (name) => {
        lan.delete(name)
      }
    },
    channel: { primaryKey: 'c'.repeat(64), channel: { writable: false } },
    account: { open: async () => {}, claimDevice: async () => {} },
    life: { closing: false },
    update: () => {}
  })
  const holds = (topic) => [...lan.values()].some((held) => held.equals(topic))

  const waiting = createPairInvite({ peerKey: NOWHERE })
  const waitingJoin = pairing.join({ uri: waiting.uri, timeoutMs: 60_000 })
  waitingJoin.catch(() => {})
  const waitingTopic = derivePairKeys(waiting.inviteSecret).pairTopic
  assert.ok(holds(waitingTopic))
  const other = createPairInvite({ peerKey: NOWHERE })
  await assert.rejects(pairing.join({ uri: other.uri, timeoutMs: 200 }))
  assert.ok(holds(waitingTopic), 'the failed join released the LAN topic of the join beside it')

  const tv = createPairCandidateInvite({ peerKey: NOWHERE })
  const accepting = pairing.accept({ uri: tv.qrPayload, timeoutMs: 60_000 })
  accepting.catch(() => {})
  const tvTopic = derivePairCandidateKeys(tv.candidateSecret).pairTopic
  assert.ok(holds(tvTopic))
  const otherTv = createPairCandidateInvite({ peerKey: NOWHERE })
  await assert.rejects(pairing.accept({ uri: otherTv.qrPayload, timeoutMs: 200 }))
  assert.ok(holds(tvTopic), 'the failed accept released the LAN topic of the accept beside it')
  t.diagnostic('the waiting dials end at their 60 s timeout; the test exits without them')
})

// A pairing dial joins its peer directly. Its end leaves the peer only when pairing named it, and
// only with its last dial: a peer that another part of the node joined stays named.
test('a pairing dial leaves only the peer it named', async (t) => {
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  const session = () => ({ refresh: async () => {}, destroy: async () => {} })
  const swarm = namingSwarm({ join: session, keyPair: { publicKey: Buffer.alloc(32, 1) } })
  const pairing = createDevicePairing({
    identity: {
      idVault: { channelKey: 'c'.repeat(64) },
      isVaultLocked: () => false,
      onVaultLock: () => () => {},
      markAccountUsed: () => {}
    },
    net: {
      swarm,
      lan: null,
      peerConns: new Set(),
      connListeners: new Set(),
      joinLanTopic: () => {},
      leaveLanTopic: () => {}
    },
    channel: { primaryKey: 'c'.repeat(64), channel: { writable: false } },
    account: { open: async () => {}, claimDevice: async () => {} },
    life: { closing: false },
    update: () => {}
  })
  const node = createNodeRuntime({
    net: { swarm, lan: null, peerConns: new Set(), connListeners: new Set() },
    life: { closing: false }
  })
  const join = (peerKey, timeoutMs) =>
    pairing.join({ uri: createPairInvite({ peerKey }).uri, timeoutMs })

  const later = join(NOWHERE, 1_200)
  later.catch(() => {})
  await assert.rejects(join(NOWHERE, 200))
  assert.ok(swarm.named.has(NOWHERE), 'the dial beside it still holds the peer')
  await assert.rejects(later)
  assert.ok(!swarm.named.has(NOWHERE), 'the last dial end left the peer named')

  const known = 'cd'.repeat(32)
  node.joinPeer(known)
  await assert.rejects(join(known, 200))
  assert.ok(swarm.named.has(known), 'a peer named elsewhere stays named')
})

// Pairing and cast join the same peer directly (a phone that pairs with the TV it casts to). Each
// end leaves only its own join, whichever joined first: pairing's end left cast's join and so its
// connection to the TV. The private overlay keeps the peers it joins apart from `swarm.peers`, so
// pairing could not see that cast had joined the peer there at all.
test('pairing and cast each leave only their own join of a peer', async (t) => {
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  const failures = []
  for (const routing of ['public', 'private']) {
    const session = () => ({ refresh: async () => {}, destroy: async () => {} })
    const fields = { join: session, keyPair: { publicKey: Buffer.alloc(32, 1) } }
    const swarm = routing === 'public' ? namingSwarm(fields) : privateSwarm(fields)
    const net = {
      swarm,
      lan: null,
      peerConns: new Set(),
      connListeners: new Set(),
      joinLanTopic: () => {},
      leaveLanTopic: () => {},
      prefersLanWait: () => false,
      hasLanPeer: () => false
    }
    const life = { closing: false }
    const pairing = createDevicePairing({
      identity: {
        idVault: { channelKey: 'c'.repeat(64) },
        isVaultLocked: () => false,
        onVaultLock: () => () => {},
        markAccountUsed: () => {}
      },
      net,
      channel: { primaryKey: 'c'.repeat(64), channel: { writable: false } },
      account: { open: async () => {}, claimDevice: async () => {} },
      life,
      update: () => {}
    })
    const node = createNodeRuntime({ net, life })
    const tv = 'ef'.repeat(32)
    const join = (timeoutMs) =>
      pairing.join({ uri: createPairInvite({ peerKey: tv }).uri, timeoutMs })
    // Cast's dial to the TV: it waits for the connection while cast plays.
    const cast = () => node.connectPeer(tv, { owner: 'cast', timeoutMs: 60_000 }).catch(() => {})
    const check = (held, what) => {
      if (!held) failures.push(`${routing}: ${what}`)
    }

    const pairingFirst = join(300)
    pairingFirst.catch(() => {})
    cast()
    await assert.rejects(pairingFirst)
    check(swarm.named.has(tv), "pairing's end left cast's join (pairing first)")
    node.leavePeer(tv, { owner: 'cast' })
    check(!swarm.named.has(tv), "cast's end kept the peer joined (pairing first)")

    cast()
    await assert.rejects(join(200))
    check(swarm.named.has(tv), "pairing's end left cast's join (cast first)")
    node.leavePeer(tv, { owner: 'cast' })
    check(!swarm.named.has(tv), "cast's end kept the peer joined (cast first)")
    pairing.close()
  }
  assert.deepEqual(failures, [])
})

// A pairJoin that fails beside one waiting for the owner's approval cleared the verification code
// the device shows: the user had nothing to compare with the code on the owner's screen.
test('a failed join keeps the code of the join beside it', async (t) => {
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  const testnet = await createTestnet(3)
  const dirOwner = mkdtempSync(join(tmpdir(), 'peartube-pair-attempts-owner-'))
  const dirDevice = mkdtempSync(join(tmpdir(), 'peartube-pair-attempts-device-'))
  const owner = await createNode({
    storage: dirOwner,
    mnemonic: PHRASE_OWNER,
    bootstrap: testnet.bootstrap
  })
  const device = await createNode({ storage: dirDevice, bootstrap: testnet.bootstrap })
  t.after(async () => {
    await device.close()
    await owner.close()
    await testnet.destroy()
    rmSync(dirOwner, { recursive: true, force: true })
    rmSync(dirDevice, { recursive: true, force: true })
  })

  const started = owner.pairStart({ deviceName: 'Owner' })
  const joining = device.pairJoin({ uri: started.uri, deviceName: 'Phone', timeoutMs: 20_000 })
  joining.catch(() => {})
  // The request the owner holds, once the device shows its code. A request whose connection the
  // swarm dropped goes again with a new code, which replaces both.
  const shownRequest = async () => {
    for (let i = 0; i < 100; i++) {
      const request = owner.pairStatus()?.pendingRequest
      if (request && device.pairStatus()?.joining?.sasCode === request.sasCode) return request
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return null
  }
  while (!owner.pairStatus()?.pendingRequest) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(await shownRequest(), 'the device shows no code of its request')
  const nowhere = createPairInvite({ peerKey: NOWHERE })
  await assert.rejects(device.pairJoin({ uri: nowhere.uri, timeoutMs: 1_000 }))
  const request = await shownRequest()
  assert.ok(request, 'the failed join cleared the code of the join beside it')
  owner.pairDeny(request.requestId, 'denied')
  await assert.rejects(joining)
})

// --- Two overlapping attempts on one device, in every way the older one can end or stall ---
// (the Rust twin is `src/node/pair_matrix.rs` in peartube-native). Invariants:
//   P1: the code the device shows is the newest live attempt's. A TV accept that started before
//       another one never shows its code, however late its handshake ends.
//   P2: a retry after a closed connection is accepted by the inviter.
//   P3: every LAN hold, topic session, direct peer join and listener an attempt took is released
//       when it ends.
//   P4: the inviter holds at most one request, and it is the joining device's.
// The devices meet over in-memory connections, so each cell decides when a connection comes and
// goes. Attempt A starts first, attempt B second; B waits at its inviter while A's cell runs.

const STEP_MS = 15_000

async function eventually(probe) {
  const until = Date.now() + STEP_MS
  while (true) {
    if (probe()) return true
    if (Date.now() >= until) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// A device on a fake swarm: what its pairing holds is what the test reads. With `grants`, its
// channel is writable and each writer grant lands there once its append ends, in `inWriterOrder`.
function fakeDevice({ grants = null, inWriterOrder = undefined } = {}) {
  const keyPair = NoiseSecretStream.keyPair()
  const lan = new Map()
  const sessions = new Set()
  const peerConns = new Set()
  const connListeners = new Set()
  const hooks = { update: () => {} }
  const swarm = namingSwarm({
    keyPair,
    join(topic) {
      const session = {
        topic,
        refresh: async () => {},
        destroy: async () => {
          sessions.delete(session)
        }
      }
      sessions.add(session)
      return session
    }
  })
  // The vault: `lockVault` locks it as a suspend does, and its lock listeners hear it.
  const vault = { locked: false, listeners: new Set() }
  const ctx = {
    identity: {
      idVault: { channelKey: 'c'.repeat(64), masterSeedHex: () => 'd'.repeat(64) },
      isVaultLocked: () => vault.locked,
      markAccountUsed: () => {},
      onVaultLock: (fn) => {
        vault.listeners.add(fn)
        return () => vault.listeners.delete(fn)
      }
    },
    net: {
      swarm,
      lan: null,
      peerConns,
      connListeners,
      // As `network-topics.js` does: a join of a held name does nothing, and a leave deletes it.
      joinLanTopic: (name, topic) => {
        if (!lan.has(name)) lan.set(name, topic)
      },
      leaveLanTopic: (name) => {
        lan.delete(name)
      }
    },
    channel: {
      primaryKey: 'c'.repeat(64),
      channel: { writable: Boolean(grants) },
      grantWriter: async (writerKey) => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        grants.push(writerKey)
      }
    },
    account: { open: async () => {}, claimDevice: async () => {} },
    life: { closing: false },
    update: () => hooks.update()
  }
  const pairing = createDevicePairing(ctx, { inWriterOrder })
  return {
    keyPair,
    key: b4a.toString(keyPair.publicKey, 'hex'),
    lan,
    sessions,
    named: swarm.named,
    connListeners,
    hooks,
    pairing,
    lockVault() {
      vault.locked = true
      for (const fn of [...vault.listeners]) fn()
    },
    // The swarm's `connection`: the connection joins the list and the listeners see it.
    attach(conn) {
      peerConns.add(conn)
      conn.once('close', () => peerConns.delete(conn))
      for (const fn of [...connListeners]) fn(conn)
    }
  }
}

// Both ends of an in-memory Noise connection; `a` is the end `aKeyPair` holds.
async function noiseLink(aKeyPair, bKeyPair) {
  let toA = null
  let toB = null
  let heldFromB = null // what `b` sends while a test holds it
  const rawA = new Duplex({
    write(data, cb) {
      toB.push(data)
      cb(null)
    }
  })
  const rawB = new Duplex({
    write(data, cb) {
      if (heldFromB) heldFromB.push(data)
      else toA.push(data)
      cb(null)
    }
  })
  toA = rawA
  toB = rawB
  const a = new NoiseSecretStream(false, rawA, { keyPair: aKeyPair })
  const b = new NoiseSecretStream(true, rawB, { keyPair: bKeyPair })
  a.on('error', () => {})
  b.on('error', () => {})
  await Promise.all([a.opened, b.opened])
  return {
    a,
    b,
    holdB() {
      heldFromB = heldFromB || []
    },
    releaseB() {
      const held = heldFromB || []
      heldFromB = null
      for (const data of held) toA.push(data)
    },
    close() {
      a.destroy()
      b.destroy()
    }
  }
}

async function link(x, y) {
  const conn = await noiseLink(x.keyPair, y.keyPair)
  x.attach(conn.a)
  y.attach(conn.b)
  return conn
}

class Findings {
  constructor() {
    this.list = []
  }

  check(invariant, held, what) {
    if (!held) this.list.push([invariant, what])
  }

  broke(invariant) {
    return this.list.some(([broken]) => broken === invariant)
  }
}

// P1 for joins: the device shows the code of the request `inviter` holds from it.
function showsRequestOf(device, inviter) {
  return eventually(() => {
    const shown = device.pairing.status().joining?.sasCode
    return Boolean(shown) && shown === inviter.pairing.status().pendingRequest?.sasCode
  })
}

// P4: the inviter's request, when it holds one, is the device's.
function holdsOnlyDevice(inviter, device) {
  const request = inviter.pairing.status().pendingRequest
  return !request || request.peerKey === device.key
}

function hasPending(inviter) {
  return Boolean(inviter.pairing.status().pendingRequest)
}

// P3: nothing of the ended attempts to `peers` is held.
async function released(device, peers, listeners, found) {
  const attemptHolds = () =>
    [...device.lan.keys()].filter(
      (name) => name.startsWith('pair:join:') || name.startsWith('pair-cand:dial:')
    )
  found.check('P3', await eventually(() => attemptHolds().length === 0), 'a LAN hold stayed')
  found.check(
    'P3',
    await eventually(() => peers.every((peer) => !device.named.has(peer))),
    'a direct peer join stayed'
  )
  found.check('P3', await eventually(() => device.sessions.size === 0), 'a topic session stayed')
  found.check(
    'P3',
    await eventually(() => device.connListeners.size === listeners),
    `connection listeners: ${device.connListeners.size} after, ${listeners} before`
  )
}

async function settled(promise) {
  const timeout = new Promise((resolve) =>
    setTimeout(() => resolve({ error: 'still running' }), STEP_MS).unref()
  )
  return Promise.race([
    promise.then(
      (value) => ({ value }),
      (err) => ({ error: err.message })
    ),
    timeout
  ])
}

function denyHeld(inviter) {
  const request = inviter.pairing.status().pendingRequest
  if (request) inviter.pairing.deny(request.requestId, 'denied')
}

async function runJoinCell(cell) {
  const found = new Findings()
  const device = fakeDevice()
  const inviterA = fakeDevice()
  const inviterB = fakeDevice()
  const listeners = device.connListeners.size
  const uriA = inviterA.pairing.start({ deviceName: 'A' }).uri
  const uriB = inviterB.pairing.start({ deviceName: 'B' }).uri
  const topicA = derivePairKeys(parsePairInvite(uriA).inviteSecret).pairTopic
  const holdsA = () => [...device.lan.values()].some((held) => b4a.equals(held, topicA))

  // A looks for its inviter, which it cannot reach yet. A dropped caller's attempt ends at its
  // own timeout.
  const joinA = device.pairing.join({
    uri: uriA,
    deviceName: 'Device',
    timeoutMs: cell === 'CallerDropped' ? 1_500 : 60_000,
    applyNow: false
  })
  joinA.catch(() => {})
  found.check('P3', holdsA(), 'A holds no LAN topic while it looks')
  const joinB = device.pairing.join({
    uri: uriB,
    deviceName: 'Device',
    timeoutMs: 60_000,
    applyNow: false
  })
  joinB.catch(() => {})
  const linkB = await link(device, inviterB)
  found.check('P1', await showsRequestOf(device, inviterB), 'the device does not show B code')

  const links = [linkB]
  let aWaited = false
  if (cell === 'ConnectsLate' || cell === 'Rejected' || cell === 'InviterCancelled') {
    links.push(await link(device, inviterA))
    found.check('P2', await eventually(() => hasPending(inviterA)), 'A inviter got no request')
    found.check('P4', holdsOnlyDevice(inviterA, device), 'A inviter holds another request')
    found.check('P1', await showsRequestOf(device, inviterB), 'A late code replaced B code')
    if (cell === 'Rejected') denyHeld(inviterA)
    if (cell === 'InviterCancelled') inviterA.pairing.cancel('cancelled')
    if (cell !== 'ConnectsLate') {
      const end = await settled(joinA)
      aWaited = true
      found.check('P1', Boolean(end.error), `A did not fail: ${JSON.stringify(end)}`)
      found.check('P1', await showsRequestOf(device, inviterB), 'A end cleared B code')
    }
  } else if (cell === 'ClosedBeforeRequest') {
    // A's first answer sets its code and notifies before the request goes: the connection
    // closes right there, so the request never lands.
    const conn = await noiseLink(device.keyPair, inviterA.keyPair)
    let fired = false
    device.hooks.update = () => {
      if (fired) return
      fired = true
      conn.close()
    }
    inviterA.attach(conn.b)
    device.attach(conn.a)
    const closed = await eventually(() => fired && conn.a.destroyed)
    device.hooks.update = () => {}
    found.check('P2', closed, 'A never answered on its first connection')
    found.check('P2', !hasPending(inviterA), 'A inviter holds a request that never reached it')
    links.push(await link(device, inviterA))
    found.check('P2', await eventually(() => hasPending(inviterA)), 'A inviter refused the retry')
    found.check('P4', holdsOnlyDevice(inviterA, device), 'A inviter holds another request')
    found.check('P1', await showsRequestOf(device, inviterB), 'A retry replaced B code')
  } else if (cell === 'ClosedAfterRequest') {
    const first = await link(device, inviterA)
    found.check('P2', await eventually(() => hasPending(inviterA)), 'A inviter got no request')
    const firstId = inviterA.pairing.status().pendingRequest?.requestId
    let aEnded = false
    joinA.then(
      () => (aEnded = true),
      () => (aEnded = true)
    )
    first.close()
    links.push(await link(device, inviterA))
    const retried = await eventually(() => {
      const request = inviterA.pairing.status().pendingRequest
      return Boolean(request) && request.requestId !== firstId
    })
    found.check('P2', retried, 'A inviter did not take the retry')
    found.check('P2', !aEnded, 'A failed on its retry')
    found.check('P4', holdsOnlyDevice(inviterA, device), 'A inviter holds another request')
    found.check('P1', await showsRequestOf(device, inviterB), 'A retry replaced B code')
  } else if (cell === 'CallerDropped') {
    // The caller stops waiting for A (an HTTP request cut by suspend). The attempt runs on to
    // its timeout and lets go of its holds while B still waits.
    found.check('P3', await eventually(() => !holdsA()), 'the dropped attempt kept its holds')
    found.check('P1', await showsRequestOf(device, inviterB), 'the dropped attempt cleared B code')
  }

  denyHeld(inviterA)
  if (!aWaited) await settled(joinA)
  denyHeld(inviterB)
  const endB = await settled(joinB)
  found.check('P1', Boolean(endB.error), `B did not end on the deny: ${JSON.stringify(endB)}`)
  found.check('P1', !device.pairing.status().joining, 'a code stayed after both attempts ended')
  await released(device, [inviterA.key, inviterB.key], listeners, found)

  for (const conn of links) conn.close()
  device.pairing.close()
  inviterA.pairing.close()
  inviterB.pairing.close()
  return found
}

async function runAcceptCell() {
  const found = new Findings()
  const phone = fakeDevice()
  const tvB = fakeDevice()
  const listeners = phone.connListeners.size

  // TV A is played by hand: it takes the offer and never answers it, as a TV still deciding does.
  const tvA = NoiseSecretStream.keyPair()
  const qrA = createPairCandidateInvite({ peerKey: b4a.toString(tvA.publicKey, 'hex') }).qrPayload
  let offered = null
  const conn = await noiseLink(phone.keyPair, tvA)
  serveChannel(conn.b, {
    spec: PAIR_CANDIDATE,
    label: 'HandTv',
    handlers: {
      offer(_req, control) {
        offered = control
        return new Promise(() => {})
      }
    }
  })
  const acceptA = phone.pairing.accept({ uri: qrA, phoneName: 'Phone', timeoutMs: 3_000 })
  acceptA.catch(() => {})
  phone.attach(conn.a)
  found.check('P1', await eventually(() => offered), 'TV A got no offer')

  const qrB = tvB.pairing.start({ mode: 'candidate', deviceName: 'TV B' }).qrPayload
  const linkB = await link(phone, tvB)
  const acceptedB = await settled(
    phone.pairing.accept({ uri: qrB, phoneName: 'Phone', timeoutMs: 30_000 })
  )
  found.check('P1', !acceptedB.error, `B did not accept: ${acceptedB.error}`)
  const showsB = () => showsCodeOf(phone, tvB)
  found.check('P1', showsB(), 'the phone does not show B code')

  // TV A cancels on its own channel and, once the phone had time to read it, goes.
  offered?.emit('result', { linked: false, reason: 'cancelled', rolledBack: false })
  await new Promise((resolve) => setTimeout(resolve, 300))
  offered?.close()
  conn.close()
  const endA = await settled(acceptA)
  found.check('P1', Boolean(endA.error), 'A accept did not fail once its TV went')
  found.check('P1', showsB(), 'TV A cancel ended B session')

  phone.pairing.cancel('cancelled')
  await released(phone, [b4a.toString(tvA.publicKey, 'hex'), tvB.key], listeners, found)
  linkB.close()
  phone.pairing.close()
  tvB.pairing.close()
  return found
}

// P1 for accepts: the phone shows the code `tv` shows.
function showsCodeOf(phone, tv) {
  const shown = phone.pairing.status().accepting?.sasCode
  return Boolean(shown) && shown === tv.pairing.status().sasCode
}

// Two accepts of TV QRs, where A's TV is reached only once B showed its code (and, in
// 'ASucceedsLateAfterBFinishes', once B's session ended): A's handshake then succeeds late.
async function runLateAcceptCell(cell) {
  const found = new Findings()
  const phone = fakeDevice()
  const tvA = fakeDevice()
  const tvB = fakeDevice()
  const listeners = phone.connListeners.size
  const qrA = tvA.pairing.start({ mode: 'candidate', deviceName: 'TV A' }).qrPayload
  const qrB = tvB.pairing.start({ mode: 'candidate', deviceName: 'TV B' }).qrPayload

  const acceptA = phone.pairing.accept({ uri: qrA, phoneName: 'Phone', timeoutMs: 30_000 })
  acceptA.catch(() => {})
  const linkB = await link(phone, tvB)
  const acceptedB = await settled(
    phone.pairing.accept({ uri: qrB, phoneName: 'Phone', timeoutMs: 30_000 })
  )
  found.check('P1', !acceptedB.error, `B did not accept: ${acceptedB.error}`)
  found.check('P1', showsCodeOf(phone, tvB), 'the phone does not show B code')
  if (cell === 'ASucceedsLateAfterBFinishes') phone.pairing.deny('', 'denied')

  const linkA = await link(phone, tvA)
  const endA = await settled(acceptA)
  found.check(
    'P1',
    endA.error === 'replaced',
    `A late handshake was not refused as replaced: ${JSON.stringify(endA)}`
  )
  if (cell === 'ASucceedsLateAfterBFinishes') {
    found.check(
      'P1',
      !phone.pairing.status().accepting,
      'A late handshake shows its code after B ended'
    )
  } else {
    found.check('P1', showsCodeOf(phone, tvB), 'A late handshake replaced B code')
  }

  phone.pairing.cancel('cancelled')
  await released(phone, [tvA.key, tvB.key], listeners, found)
  linkA.close()
  linkB.close()
  phone.pairing.close()
  tvA.pairing.close()
  tvB.pairing.close()
  return found
}

// An accept that the phone cancels, the vault lock ends or the node's close ends while it still
// connects to its TV: the TV is reached only after that end. The handshake went on and showed
// its code, so a cancelled or locked phone asked the user to compare codes for a pairing no one
// wanted any more.
//
// The `AcceptThen…` cells send the accept through the worker and the end right behind it, with no
// wait for discovery or the LAN hold.
async function runEndedAcceptCell(cell) {
  const found = new Findings()
  const phone = fakeDevice()
  const tv = fakeDevice()
  const listeners = listenersAfter(cell, phone)
  const qr = tv.pairing.start({ mode: 'candidate', deviceName: 'TV' }).qrPayload

  let accepting = null
  let reason = 'node_closed'
  if (cell.startsWith('AcceptThen')) {
    const worker = workerOf(phone)
    accepting = worker.methods.pairAccept({ uri: qr, phoneName: 'Phone', timeoutMs: 30_000 })
    accepting.catch(() => {})
    reason = endRightBehind(cell, worker)
  } else {
    accepting = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 30_000 })
    accepting.catch(() => {})
    if (cell === 'CancelWhileConnecting') {
      phone.pairing.cancel('cancelled')
      reason = 'cancelled'
    } else if (cell === 'VaultLockWhileConnecting') {
      phone.lockVault()
      reason = 'vault_locked'
    } else {
      phone.pairing.close()
    }
  }

  const linked = await link(phone, tv)
  const end = await settled(accepting)
  found.check(
    'P1',
    end.error === reason,
    `the handshake after the end did not fail with ${reason}: ${JSON.stringify(end)}`
  )
  found.check('P1', !phone.pairing.status().accepting, 'the handshake after the end shows its code')

  await released(phone, [tv.key], listeners, found)
  linked.close()
  phone.pairing.close()
  tv.pairing.close()
  return found
}

// The worker around a device, as `worklet/worker.js` runs it: each method waits for `current()`
// first (worker.js `current`), and the close runs in `serial` (worker.js `close`), which drops the
// node first; the node then closes its network before its pairing (src/node/lifecycle.js).
function workerOf(device) {
  const serial = createQueue()
  let node = {
    pairCancel: device.pairing.cancel,
    pairApprove: device.pairing.approve,
    pairJoin: device.pairing.join,
    pairAccept: device.pairing.accept,
    lockVault: () => {
      device.lockVault()
      return { locked: true }
    },
    close: async () => {
      await Promise.resolve() // the network's close
      device.pairing.close()
    }
  }
  const current = async () => {
    await serial.idle()
    if (!node) throw new Error('Not started')
    return node
  }
  return {
    methods: createNodeMethods({ current, send: () => {}, update: () => {} }),
    close: () =>
      serial(async () => {
        const open = node
        node = null
        await open?.close()
      })
  }
}

// Sends the cell's end through `worker` right behind the call it sent: the reason an accept it
// ended fails with.
function endRightBehind(cell, worker) {
  if (cell.endsWith('Cancel')) {
    worker.methods.pairCancel({ reason: 'cancelled' }).catch(() => {})
    return 'cancelled'
  }
  if (cell.endsWith('VaultLock')) {
    worker.methods.vaultLock().catch(() => {})
    return 'vault_locked'
  }
  worker.close().catch(() => {})
  return 'node_closed'
}

// The connection listeners `device` keeps once the cell's end ran. A closed pairing holds no
// listeners of its own: what a closed idle device keeps is the mark.
function listenersAfter(cell, device) {
  if (!cell.endsWith('Close') && cell !== 'CloseWhileConnecting') return device.connListeners.size
  const idle = fakeDevice()
  idle.pairing.close()
  return idle.connListeners.size
}

// The TV took a delivery: only its deliver handler moves it to these stages or fails at these steps.
const DELIVER_STAGES = new Set(['reopening', 'verifying', 'refreshing', 'linked'])
const DELIVER_STEPS = new Set(['decrypt', 'verify', 'vault', 'switch'])
function tookDelivery(event) {
  return (
    DELIVER_STAGES.has(event.type) || (event.type === 'failed' && DELIVER_STEPS.has(event.step))
  )
}

// An approve of the TV whose code the phone shows, sent through the worker with a cancel, a vault
// lock or the close right behind it: the approve was sent first, so its delivery reaches the TV,
// and the end then leaves the phone showing no code and holding nothing.
async function runApproveThenEndCell(cell) {
  const found = new Findings()
  const phone = fakeDevice()
  const tv = fakeDevice()
  const listeners = listenersAfter(cell, phone)
  const qr = tv.pairing.start({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const linked = await link(phone, tv)
  const accepted = await settled(
    phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 30_000 })
  )
  found.check(
    'P1',
    !accepted.error && showsCodeOf(phone, tv),
    `the phone does not show the TV code: ${accepted.error}`
  )

  const tvEvents = []
  tv.pairing.onEvent((event) => tvEvents.push(event))
  const worker = workerOf(phone)
  const approving = worker.methods.pairApprove({ requestId: '' })
  approving.catch(() => {})
  endRightBehind(cell, worker)
  const approved = await settled(approving)
  found.check('P1', approved.error !== 'still running', 'the approve still runs after the end')
  found.check(
    'P1',
    await eventually(() => tvEvents.some(tookDelivery)),
    `the approve sent before the end did not reach the TV: ${JSON.stringify(approved)}`
  )
  found.check('P1', !phone.pairing.status().accepting, 'the phone shows a code after the end')

  await released(phone, [tv.key], listeners, found)
  linked.close()
  phone.pairing.close()
  tv.pairing.close()
  return found
}

// A pairing request sent through the worker with a cancel, a vault lock or the close right behind
// it. Those end the sessions this device hosts and its TV accepts, not its requests
// (src/node/pairing.js `cancel`, `onVaultLock`, `close`): the request goes on, shows the code its
// inviter holds, and releases what it held once its inviter denies it.
async function runJoinThenEndCell(cell) {
  const found = new Findings()
  const device = fakeDevice()
  const inviter = fakeDevice()
  const listeners = listenersAfter(cell, device)
  const uri = inviter.pairing.start({ deviceName: 'Inviter' }).uri

  const worker = workerOf(device)
  const joining = worker.methods.pairJoin({
    uri,
    deviceName: 'Device',
    timeoutMs: 60_000,
    applyNow: false
  })
  joining.catch(() => {})
  endRightBehind(cell, worker)

  const linked = await link(device, inviter)
  found.check(
    'P1',
    await showsRequestOf(device, inviter),
    'the request sent before the end does not show its code'
  )
  found.check('P4', holdsOnlyDevice(inviter, device), 'the inviter holds another device request')
  denyHeld(inviter)
  const end = await settled(joining)
  found.check(
    'P1',
    Boolean(end.error) && end.error !== 'still running',
    `the denied request did not end: ${JSON.stringify(end)}`
  )
  await released(device, [inviter.key], listeners, found)
  linked.close()
  device.pairing.close()
  inviter.pairing.close()
  return found
}

// A pairing request from a device that sends its own writer key (stock clients send zeros), then
// the inviter's approve through the worker with a cancel, a vault lock or the close right behind
// it, while an earlier writer change still runs. The approve was sent first: the device is
// approved, and the inviter grants its writer key and says it approved, all three or none.
async function runGrantThenEndCell(cell) {
  const found = new Findings()
  const grants = []
  // The node's order of writer changes: each starts once the one requested before it ended.
  let turn = Promise.resolve()
  const inWriterOrder = (fn) => {
    const run = turn.then(fn)
    turn = run.catch(() => {})
    return run
  }
  const inviter = fakeDevice({ grants, inWriterOrder })
  const uri = inviter.pairing.start({ deviceName: 'Inviter' }).uri
  const invite = parsePairInvite(uri)
  const keys = derivePairKeys(invite.inviteSecret)

  // The device is played by hand, so it can send a writer key of its own.
  const device = NoiseSecretStream.keyPair()
  const conn = await noiseLink(inviter.keyPair, device)
  inviter.attach(conn.a)
  const ctrl = await openChannel(
    conn.b,
    { spec: PAIR, label: 'HandDevice', refused: 'r', duplicate: 'd', timedOut: 't' },
    STEP_MS
  )
  const writerKey = 'e'.repeat(64)
  const nonceC = b4a.alloc(32, 7)
  const deciding = ctrl.call(
    'request',
    {
      sessionId: invite.sessionId,
      nonceC,
      mac: computePairRequestMac(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: device.publicKey,
        inviterPub: inviter.keyPair.publicKey,
        nonceC,
        deviceName: 'Device'
      }),
      deviceName: 'Device',
      channelWriterKey: b4a.from(writerKey, 'hex'),
      accountWriterKey: b4a.alloc(32)
    },
    STEP_MS
  )
  deciding.catch(() => {})
  const pending = inviter.pairing.status().pendingRequest
  found.check(
    'P4',
    await eventually(() => inviter.pairing.status().pendingRequest),
    'the inviter holds no request'
  )

  // An earlier writer change (a rename) still runs when the approve's grant queues behind it.
  inWriterOrder(() => new Promise((resolve) => setTimeout(resolve, 100))).catch(() => {})
  const worker = workerOf(inviter)
  const approving = worker.methods.pairApprove({
    requestId: (pending || inviter.pairing.status().pendingRequest)?.requestId || ''
  })
  approving.catch(() => {})
  endRightBehind(cell, worker)
  const decision = await settled(deciding)
  const approved = await settled(approving)
  await inWriterOrder(() => {}).catch(() => {})
  const granted = grants.includes(writerKey)
  const deviceApproved = decision.value?.approved === true
  found.check(
    'P5',
    granted === deviceApproved && Boolean(approved.value?.approved) === deviceApproved,
    `granted ${granted}, device approved ${deviceApproved}, approve said ${JSON.stringify(approved)}`
  )
  found.check(
    'P5',
    deviceApproved,
    `the approve sent before the end lost to it: ${decision.value?.error}`
  )
  found.check('P4', !inviter.pairing.status().pendingRequest, 'the inviter still holds the request')

  ctrl.close()
  conn.close()
  inviter.pairing.close()
  return found
}

test('a second scan of a TV QR whose accept still connects shows that TV code', async () => {
  const phone = fakeDevice()
  const tv = fakeDevice()
  const qr = tv.pairing.start({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const first = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 3_000 })
  const second = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 3_000 })
  const linked = await link(phone, tv)
  const [a, b] = [await settled(first), await settled(second)]
  assert.ok(showsCodeOf(phone, tv), `the phone shows no TV code: ${a.error}`)
  assert.equal(a.error || b.error, undefined, `a scan failed: ${a.error || b.error}`)
  phone.pairing.cancel('cancelled')
  linked.close()
  phone.pairing.close()
  tv.pairing.close()
})

test('a scan after a Cancel starts its own accept and shows the TV code', async () => {
  const phone = fakeDevice()
  const tv = fakeDevice()
  const qr = tv.pairing.start({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const first = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 3_000 })
  phone.pairing.cancel('cancelled')
  const second = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 3_000 })
  const linked = await link(phone, tv)
  const [a, b] = [await settled(first), await settled(second)]
  assert.equal(a.error, 'cancelled', 'the cancelled scan ends')
  assert.equal(b.error, undefined, `the new scan failed: ${b.error}`)
  assert.ok(showsCodeOf(phone, tv), 'the phone shows the TV code')
  phone.pairing.cancel('cancelled')
  linked.close()
  phone.pairing.close()
  tv.pairing.close()
})

// A phone scanning a TV QR whose answers the test holds: `opening()` resolves once the phone's
// pairing channel waits for the TV.
async function heldTvLink() {
  const phone = fakeDevice()
  const tv = fakeDevice()
  const tvEvents = []
  tv.pairing.onEvent((ev) => tvEvents.push(ev.type))
  const qr = tv.pairing.start({ mode: 'candidate', deviceName: 'TV' }).qrPayload
  const conn = await noiseLink(phone.keyPair, tv.keyPair)
  const scan = () => {
    const accept = phone.pairing.accept({ uri: qr, phoneName: 'Phone', timeoutMs: 5_000 })
    accept.catch(() => {})
    return accept
  }
  return {
    phone,
    tv,
    tvEvents,
    conn,
    scan,
    attach() {
      phone.attach(conn.a)
      tv.attach(conn.b)
    },
    opening: () =>
      eventually(() => Protomux.from(conn.a).opened({ protocol: PAIR_CANDIDATE.protocol })),
    close() {
      phone.pairing.cancel('cancelled')
      conn.close()
      phone.pairing.close()
      tv.pairing.close()
    }
  }
}

test('a scan after a Cancel while the TV channel opens shows the TV code', async () => {
  const run = await heldTvLink()
  run.conn.holdB()
  const first = run.scan()
  run.attach()
  assert.ok(await run.opening(), 'the phone opens the pairing channel')
  run.phone.pairing.cancel('cancelled')
  const second = run.scan()
  run.conn.releaseB()
  const [a, b] = [await settled(first), await settled(second)]
  assert.equal(a.error, 'cancelled', 'the cancelled scan ends with the cancel')
  assert.equal(b.error, undefined, `the new scan failed: ${b.error}`)
  assert.ok(showsCodeOf(run.phone, run.tv), 'the phone shows the TV code')
  assert.deepEqual(
    run.tvEvents.filter((type) => type === 'phoneConnected'),
    ['phoneConnected'],
    'the TV takes only the new offer'
  )
  run.close()
})

for (const end of ['cancel', 'lock', 'close']) {
  test(`a ${end} while the TV channel opens sends the TV no offer`, async () => {
    const run = await heldTvLink()
    run.conn.holdB()
    const first = run.scan()
    run.attach()
    assert.ok(await run.opening(), 'the phone opens the pairing channel')
    if (end === 'cancel') run.phone.pairing.cancel('cancelled')
    else if (end === 'lock') run.phone.lockVault()
    else run.phone.pairing.close()
    run.conn.releaseB()
    const a = await settled(first)
    assert.ok(a.error && a.error !== 'still running', `the ended scan did not fail: ${a.error}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.deepEqual(run.tvEvents, [], 'the TV hears no offer of the ended scan')
    run.close()
  })
}

test('a Cancel after the offer sends the TV no reveal', async () => {
  const run = await heldTvLink()
  // The TV's answer to the offer waits until the phone cancelled.
  run.tv.pairing.onEvent((ev) => {
    if (ev.type === 'phoneConnected') run.conn.holdB()
  })
  const first = run.scan()
  run.attach()
  assert.ok(
    await eventually(() => run.tvEvents.includes('phoneConnected')),
    'the TV takes the offer'
  )
  run.phone.pairing.cancel('cancelled')
  run.conn.releaseB()
  const a = await settled(first)
  assert.equal(a.error, 'cancelled', 'the cancelled scan ends with the cancel')
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(!run.tvEvents.includes('sas'), `the TV reached its code: ${run.tvEvents}`)
  run.close()
})

test('a single-use invite takes no second request while its approve grants the first', async () => {
  const grants = []
  // The grant waits for `release`.
  let release
  const granting = new Promise((resolve) => (release = resolve))
  const inviter = fakeDevice({ grants, inWriterOrder: (fn) => granting.then(fn) })
  const invite = parsePairInvite(inviter.pairing.start({ deviceName: 'Inviter' }).uri)
  const keys = derivePairKeys(invite.inviteSecret)
  const links = []
  // A device played by hand: its request, sent with the invite.
  async function request(byte) {
    const device = NoiseSecretStream.keyPair()
    const conn = await noiseLink(inviter.keyPair, device)
    inviter.attach(conn.a)
    const ctrl = await openChannel(
      conn.b,
      { spec: PAIR, label: 'HandDevice', refused: 'r', duplicate: 'd', timedOut: 't' },
      STEP_MS
    )
    links.push(ctrl, conn)
    const nonceC = b4a.alloc(32, byte)
    const answer = ctrl.call(
      'request',
      {
        sessionId: invite.sessionId,
        nonceC,
        mac: computePairRequestMac(keys.inviteAuthKey, {
          sessionId: invite.sessionId,
          candidatePub: device.publicKey,
          inviterPub: inviter.keyPair.publicKey,
          nonceC,
          deviceName: 'Device'
        }),
        deviceName: 'Device',
        channelWriterKey: b4a.alloc(32, byte),
        accountWriterKey: b4a.alloc(32)
      },
      STEP_MS
    )
    answer.catch(() => {})
    return answer
  }
  const first = request(1)
  assert.ok(
    await eventually(() => inviter.pairing.status().pendingRequest),
    'the first request waits'
  )
  const approving = inviter.pairing.approve(inviter.pairing.status().pendingRequest.requestId)
  // The second request comes while the grant runs.
  let answered = false
  const second = request(2).finally(() => (answered = true))
  await eventually(() => answered || inviter.pairing.status().pendingRequest)
  assert.equal(
    inviter.pairing.status().pendingRequest,
    null,
    'no second request waits on the used invite'
  )
  release()
  assert.equal((await first).approved, true, 'the first device is approved')
  assert.equal((await second).approved, false, 'the second device is not approved')
  await approving
  assert.deepEqual(
    grants,
    [b4a.toString(b4a.alloc(32, 1), 'hex')],
    'only the first writer is granted'
  )
  for (const l of links) l.close()
  inviter.pairing.close()
})

test('overlapping pairing attempts keep the pairing invariants', async (t) => {
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  const cells = [
    'ConnectsLate',
    'Rejected',
    'ClosedBeforeRequest',
    'ClosedAfterRequest',
    'InviterCancelled',
    'CallerDropped',
    'RemoteCancelWhileBAccepts',
    'ASucceedsLateAfterBShows',
    'ASucceedsLateAfterBFinishes',
    'CancelWhileConnecting',
    'VaultLockWhileConnecting',
    'CloseWhileConnecting',
    'AcceptThenCancel',
    'AcceptThenVaultLock',
    'AcceptThenClose',
    'ApproveThenCancel',
    'ApproveThenVaultLock',
    'ApproveThenClose',
    'JoinThenCancel',
    'JoinThenVaultLock',
    'JoinThenClose',
    'GrantThenCancel',
    'GrantThenVaultLock',
    'GrantThenClose'
  ]
  const rows = [`${'cell'.padEnd(28)} P1  P2  P3  P4  P5`]
  const failures = []
  for (const cell of cells) {
    const found =
      cell === 'RemoteCancelWhileBAccepts'
        ? await runAcceptCell()
        : cell.startsWith('ASucceedsLate')
          ? await runLateAcceptCell(cell)
          : cell.endsWith('WhileConnecting') || cell.startsWith('AcceptThen')
            ? await runEndedAcceptCell(cell)
            : cell.startsWith('ApproveThen')
              ? await runApproveThenEndCell(cell)
              : cell.startsWith('JoinThen')
                ? await runJoinThenEndCell(cell)
                : cell.startsWith('GrantThen')
                  ? await runGrantThenEndCell(cell)
                  : await runJoinCell(cell)
    const mark = (invariant) => (found.broke(invariant) ? 'X ' : 'ok')
    rows.push(
      `${cell.padEnd(28)} ${mark('P1')}  ${mark('P2')}  ${mark('P3')}  ${mark('P4')}  ${mark('P5')}`
    )
    for (const [invariant, what] of found.list) failures.push(`${cell} ${invariant}: ${what}`)
  }
  const table = rows.join('\n')
  t.diagnostic(`\n${table}`)
  assert.deepEqual(failures, [], table)
})
