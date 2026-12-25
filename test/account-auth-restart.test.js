// Account auth when a vault restarts on a live connection, and when both sides start it at once.
//
// A vault restart while account auth runs on a connection: the handshake begun under the earlier session attaches
// nothing, and the restart's own auth must still reach the peer once that handshake's channel closed.
import test from 'node:test'
import assert from 'node:assert/strict'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import b4a from 'b4a'
import { Duplex } from 'streamx'
import { ACCOUNT_AUTH } from '../spec/protocols.js'
import { openChannel } from '../src/control-channel.js'
import { createAccountAuth } from '../src/node/account-auth.js'

async function noiseLink(aKeyPair, bKeyPair) {
  let toA = null
  let toB = null
  const rawA = new Duplex({
    write(data, cb) {
      toB.push(data)
      cb(null)
    }
  })
  const rawB = new Duplex({
    write(data, cb) {
      toA.push(data)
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
  return { a, b }
}

// A device of the account: `session.accountStore` is its open account, and `attached` the stores its connections joined.
function device(keyPair, authKey, onAuthKey = () => {}) {
  const session = {
    accountStore: { name: 'first' },
    accountWakeup: { getSessions: () => [] },
    authKey
  }
  const attached = []
  const ctx = {
    net: { swarm: { keyPair } },
    replication: { attachSecondaryStore: (_conn, store) => attached.push(store) }
  }
  const auth = createAccountAuth(ctx, {
    getSession: () => session,
    authKeyForSession: () => {
      onAuthKey()
      return session.authKey
    },
    notifyChange: () => {}
  })
  return { session, attached, auth }
}

test('a vault restart during account auth still authenticates the connection under the new session', async () => {
  const authKey = b4a.alloc(32, 9)
  const aKeys = NoiseSecretStream.keyPair()
  const bKeys = NoiseSecretStream.keyPair()
  const { a: connA, b: connB } = await noiseLink(aKeys, bKeys)
  const a = device(aKeys, authKey)
  let calls = 0
  // B's vault restarts between A's hello and confirm: B opens its new account and starts auth on its connections, as
  // the account open does.
  const b = device(bKeys, authKey, () => {
    if (++calls !== 2) return
    b.session.accountStore = { name: 'restarted' }
    b.auth.initiateAuthOnConn(connB, true).catch(() => {})
  })
  a.auth.serveAuthOnConn(connA)
  b.auth.serveAuthOnConn(connB)
  await a.auth.initiateAuthOnConn(connA, true)
  const until = Date.now() + 5_000
  while (!b.attached.length && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(
    b.attached.map((store) => store.name),
    ['restarted'],
    'the connection joins the restarted account'
  )
  assert.ok(a.attached.length > 0, 'the peer joins the connection')
  connA.destroy()
  connB.destroy()
})

async function bothAttached(a, b) {
  const until = Date.now() + 2_000
  while (!(a.attached.length && b.attached.length) && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 20))
  return [a.attached.length, b.attached.length]
}

// An unlock starts auth on each live connection, and the peer can start it at the same moment. protomux joins two opens
// of one protocol into one channel, where each side is the asking half.
test('two devices that start account auth at the same time both join the connection', async () => {
  const authKey = b4a.alloc(32, 9)
  const aKeys = NoiseSecretStream.keyPair()
  const bKeys = NoiseSecretStream.keyPair()
  const { a: connA, b: connB } = await noiseLink(aKeys, bKeys)
  const a = device(aKeys, authKey)
  const b = device(bKeys, authKey)
  a.auth.serveAuthOnConn(connA)
  b.auth.serveAuthOnConn(connB)
  await Promise.all([
    a.auth.initiateAuthOnConn(connA, true),
    b.auth.initiateAuthOnConn(connB, true)
  ])
  assert.deepEqual(await bothAttached(a, b), [1, 1])
  connA.destroy()
  connB.destroy()
})

// A device of an earlier version answers no request on a channel that it opened, and does not try again.
test('account auth that meets the one of an earlier version still joins the connection', async () => {
  const authKey = b4a.alloc(32, 9)
  const aKeys = NoiseSecretStream.keyPair()
  const bKeys = NoiseSecretStream.keyPair()
  const { a: connA, b: connB } = await noiseLink(aKeys, bKeys)
  const a = device(aKeys, authKey)
  const b = device(bKeys, authKey)
  a.auth.serveAuthOnConn(connA)
  b.auth.serveAuthOnConn(connB)
  const earlier = async () => {
    const ctrl = await openChannel(connB, { spec: ACCOUNT_AUTH, label: 'AccountAuth' }, 5_000)
    await ctrl.call('hello', { nonce: b4a.alloc(32, 1) }, 5_000).catch(() => {})
    ctrl.close()
  }
  await Promise.all([a.auth.initiateAuthOnConn(connA, true), earlier()])
  assert.deepEqual(await bothAttached(a, b), [1, 1])
  connA.destroy()
  connB.destroy()
})

test('a handshake begun before a restart into another account never joins that account', async () => {
  const aKeys = NoiseSecretStream.keyPair()
  const bKeys = NoiseSecretStream.keyPair()
  const { a: connA, b: connB } = await noiseLink(aKeys, bKeys)
  let calls = 0
  // B's vault restarts into another account while A confirms B's handshake.
  const a = device(aKeys, b4a.alloc(32, 9), () => {
    if (++calls !== 2) return
    b.session.accountStore = { name: 'other account' }
    b.session.authKey = b4a.alloc(32, 8)
  })
  const b = device(bKeys, b4a.alloc(32, 9))
  a.auth.serveAuthOnConn(connA)
  b.auth.serveAuthOnConn(connB)
  await b.auth.initiateAuthOnConn(connB, true)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(b.attached, [], 'the other account takes no connection')
  connA.destroy()
  connB.destroy()
})
