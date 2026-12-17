import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createDevicePairing } from '../src/node/pairing.js'
import {
  createPairCandidateInvite,
  createPairInvite,
  derivePairCandidateKeys,
  derivePairKeys
} from '../src/pairing.js'

const PHRASE_OWNER =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
// An inviter no one runs: a join or an accept dialing it fails at its timeout.
const NOWHERE = 'ab'.repeat(32)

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
  const pairing = createDevicePairing({
    identity: {
      idVault: { channelKey: 'c'.repeat(64) },
      isVaultLocked: () => false,
      onVaultLock: () => () => {}
    },
    net: {
      swarm: { join: session, joinPeer: () => {}, keyPair: { publicKey: Buffer.alloc(32, 1) } },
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
