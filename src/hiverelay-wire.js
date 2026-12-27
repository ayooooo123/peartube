import { logger } from '#logger'
import Protomux from 'protomux'
import c from 'compact-encoding'
import sodium from 'sodium-native'
import b4a from 'b4a'
import { guardedFrame } from './guarded-frame.js'

const SEED_PROTOCOL_NAME = 'hiverelay-seed'
const SEED_HANDSHAKE = b4a.from('{"major":1,"minor":0}')
const SEED_SIGNATURE_DOMAIN = b4a.from('hiverelay.seed-request.v3\0')
const MIN_BOUND_BYTES = 16 * 1024 * 1024
const BOUND_STEP_BYTES = 8 * 1024 * 1024
const MAX_SEED_CORES = 64
const P2P_PAGE_SIZE = 16
// A relay that denied a core is not offered it again for a day. `queued-for-review` waits on the relay's operator, an
// accept may follow on its own; an accept mode or a full disk rarely changes sooner. An accept clears the denial.
const DENY_RETRY_MS = 24 * 60 * 60 * 1000
// What this side reads of a HiveRelay message; a longer one, or one that does not decode, is dropped. An unseed
// request's fields allow no more than 137 bytes: two keys, a signature and one varint of at most 9 bytes.
const MAX_SEED_MESSAGE = 64 * 1024
const MAX_UNSEED_MESSAGE = 32 + 9 + 32 + 64

function blake2bTopic(text) {
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, b4a.from(text))
  return out
}

// Protobuf wire helpers for a tiny, zero-dependency classic Hyperbee v2 / Hyperdrive v11+ beacon:
// Block 0 = Header({ protocol: 'hyperbee', metadata: { contentFeed } }), Block N = 1-key YoloIndex root Node.
function pbVarint(n) {
  const out = []
  let v = n
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v & 0x7f)
  return b4a.from(out)
}

function pbBytes(field, data) {
  const buf = typeof data === 'string' ? b4a.from(data) : data
  return b4a.concat([pbVarint((field << 3) | 2), pbVarint(buf.byteLength), buf])
}

function encodeHyperdriveHeader(contentFeedKey) {
  return b4a.concat([pbBytes(1, 'hyperbee'), pbBytes(2, pbBytes(1, contentFeedKey))])
}

function encodeHyperdriveSingleRootNode(seq, path, blobId) {
  const index = pbBytes(1, pbBytes(1, pbVarint(seq)))
  const key = b4a.from(`files\0${path.startsWith('/') ? path : '/' + path}`)
  const value = b4a.from(
    JSON.stringify({ executable: false, linkname: null, blob: blobId, metadata: null })
  )
  return b4a.concat([pbBytes(1, index), pbBytes(2, key), pbBytes(3, value)])
}

// Compact-encoding frames matching p2p-hiverelay's `core/protocol/messages.js` byte for byte.
const seedRequestEncoding = {
  preencode(state, msg) {
    c.fixed32.preencode(state, msg.appKey)
    c.uint.preencode(state, msg.discoveryKeys.length)
    for (const dk of msg.discoveryKeys) c.fixed32.preencode(state, dk)
    c.uint.preencode(state, msg.replicationFactor)
    c.string.preencode(state, msg.geoPreference)
    c.uint.preencode(state, msg.maxStorageBytes)
    c.uint.preencode(state, msg.bountyRate)
    c.uint.preencode(state, msg.ttlSeconds)
    c.fixed32.preencode(state, msg.publisherPubkey)
    c.fixed64.preencode(state, msg.publisherSignature)
    c.uint.preencode(state, msg.revocable)
    c.uint.preencode(state, msg.unseedFreezeMs)
    c.uint.preencode(state, msg.durability)
  },
  encode(state, msg) {
    c.fixed32.encode(state, msg.appKey)
    c.uint.encode(state, msg.discoveryKeys.length)
    for (const dk of msg.discoveryKeys) c.fixed32.encode(state, dk)
    c.uint.encode(state, msg.replicationFactor)
    c.string.encode(state, msg.geoPreference)
    c.uint.encode(state, msg.maxStorageBytes)
    c.uint.encode(state, msg.bountyRate)
    c.uint.encode(state, msg.ttlSeconds)
    c.fixed32.encode(state, msg.publisherPubkey)
    c.fixed64.encode(state, msg.publisherSignature)
    c.uint.encode(state, msg.revocable)
    c.uint.encode(state, msg.unseedFreezeMs)
    c.uint.encode(state, msg.durability)
  },
  decode(state) {
    const appKey = c.fixed32.decode(state)
    const count = Math.min(MAX_SEED_CORES, c.uint.decode(state))
    const discoveryKeys = []
    for (let i = 0; i < count; i++) discoveryKeys.push(c.fixed32.decode(state))
    const replicationFactor = c.uint.decode(state)
    const geoPreference = c.string.decode(state)
    const maxStorageBytes = c.uint.decode(state)
    const bountyRate = c.uint.decode(state)
    const ttlSeconds = c.uint.decode(state)
    const publisherPubkey = c.fixed32.decode(state)
    const publisherSignature = c.fixed64.decode(state)
    const revocable = state.start < state.end ? c.uint.decode(state) : 1
    const unseedFreezeMs = state.start < state.end ? c.uint.decode(state) : 0
    const durability = state.start < state.end ? c.uint.decode(state) : 0
    return {
      appKey,
      discoveryKeys,
      replicationFactor,
      geoPreference,
      maxStorageBytes,
      bountyRate,
      ttlSeconds,
      publisherPubkey,
      publisherSignature,
      revocable,
      unseedFreezeMs,
      durability
    }
  }
}

const seedAcceptEncoding = {
  preencode(state, msg) {
    c.fixed32.preencode(state, msg.appKey)
    c.fixed32.preencode(state, msg.relayPubkey)
    c.string.preencode(state, msg.region)
    c.uint.preencode(state, msg.availableStorageBytes)
    c.fixed64.preencode(state, msg.relaySignature)
  },
  encode(state, msg) {
    c.fixed32.encode(state, msg.appKey)
    c.fixed32.encode(state, msg.relayPubkey)
    c.string.encode(state, msg.region)
    c.uint.encode(state, msg.availableStorageBytes)
    c.fixed64.encode(state, msg.relaySignature)
  },
  decode(state) {
    return {
      appKey: c.fixed32.decode(state),
      relayPubkey: c.fixed32.decode(state),
      region: c.string.decode(state),
      availableStorageBytes: c.uint.decode(state),
      relaySignature: c.fixed64.decode(state)
    }
  }
}

const unseedRequestEncoding = {
  preencode(state, msg) {
    c.fixed32.preencode(state, msg.appKey)
    c.uint.preencode(state, msg.timestamp)
    c.fixed32.preencode(state, msg.publisherPubkey)
    c.fixed64.preencode(state, msg.publisherSignature)
  },
  encode(state, msg) {
    c.fixed32.encode(state, msg.appKey)
    c.uint.encode(state, msg.timestamp)
    c.fixed32.encode(state, msg.publisherPubkey)
    c.fixed64.encode(state, msg.publisherSignature)
  },
  decode(state) {
    return {
      appKey: c.fixed32.decode(state),
      timestamp: c.uint.decode(state),
      publisherPubkey: c.fixed32.decode(state),
      publisherSignature: c.fixed64.decode(state)
    }
  }
}

const seedDenyEncoding = {
  preencode(state, msg) {
    c.fixed32.preencode(state, msg.appKey)
    c.fixed32.preencode(state, msg.relayPubkey)
    c.string.preencode(state, msg.reasonCode)
    c.string.preencode(state, msg.detail)
    c.fixed64.preencode(state, msg.relaySignature)
  },
  encode(state, msg) {
    c.fixed32.encode(state, msg.appKey)
    c.fixed32.encode(state, msg.relayPubkey)
    c.string.encode(state, msg.reasonCode)
    c.string.encode(state, msg.detail)
    c.fixed64.encode(state, msg.relaySignature)
  },
  decode(state) {
    return {
      appKey: c.fixed32.decode(state),
      relayPubkey: c.fixed32.decode(state),
      reasonCode: c.string.decode(state),
      detail: c.string.decode(state),
      relaySignature: c.fixed64.decode(state)
    }
  }
}

function signSeedRequest(msg, keyPair) {
  const dkHash = b4a.alloc(32)
  if (msg.discoveryKeys.length > 0) {
    sodium.crypto_generichash(dkHash, b4a.concat(msg.discoveryKeys))
  }
  const meta = b4a.alloc(40)
  const view = new DataView(meta.buffer, meta.byteOffset, 40)
  view.setUint8(0, msg.replicationFactor)
  view.setUint8(1, msg.revocable ? 1 : 0)
  view.setUint8(2, msg.durability || 0)
  view.setBigUint64(8, BigInt(msg.maxStorageBytes), false)
  view.setBigUint64(16, BigInt(msg.ttlSeconds), false)
  view.setUint32(24, msg.bountyRate || 0, false)
  view.setBigUint64(28, BigInt(msg.unseedFreezeMs || 0), false)
  const preimage = b4a.concat([SEED_SIGNATURE_DOMAIN, msg.appKey, dkHash, meta])
  const sig = b4a.alloc(64)
  sodium.crypto_sign_detached(sig, preimage, keyPair.secretKey)
  return sig
}

function isZeroBuf(buf) {
  if (!buf) return true
  for (let i = 0; i < buf.byteLength; i++) if (buf[i] !== 0) return false
  return true
}

function computeBoundBytes(byteLength) {
  const actual = Math.max(0, Number(byteLength) || 0)
  const headroom = Math.min(128 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.ceil(actual * 0.1)))
  const padded = Math.max(MIN_BOUND_BYTES, actual + headroom)
  return Math.ceil(padded / BOUND_STEP_BYTES) * BOUND_STEP_BYTES
}

export function createSeedTransport({
  node,
  traffic,
  urlPubkeys,
  beaconAppToCore,
  onchange,
  isClosed
}) {
  const seedChannels = new Map() // remotePubkeyHex -> { channel, sendMsg }
  const acceptedP2P = new Map() // relayPubkeyHex -> { region, availableStorageBytes, acceptedAt, cores: Set<coreKey> }
  const deniedP2P = new Map() // `${relayPubkeyHex}|${coreKey}` -> { pubkey, core, reasonCode, detail, at }
  let currentSeedRequests = [] // { coreKey, req }
  // Sends the offers this relay has not denied lately; returns how many went out.
  function sendOffers(remoteHex, sendMsg, offers) {
    let sent = 0
    const now = Date.now()
    for (const { coreKey, req } of offers) {
      const denial = deniedP2P.get(`${remoteHex}|${coreKey}`)
      if (denial && now - denial.at < DENY_RETRY_MS) continue
      if (sendMsg.send(req)) sent++
    }
    return sent
  }

  function attachConnection(conn) {
    if (isClosed() || node.privateRouting || conn.destroyed) return
    const remoteBuf = conn.remotePublicKey
    if (!remoteBuf || remoteBuf.byteLength !== 32) return
    const remoteHex = b4a.toString(remoteBuf, 'hex')
    if (acceptedP2P.has(remoteHex) || [...urlPubkeys.values()].includes(remoteHex))
      traffic.markBulk(conn)
    let mux
    try {
      mux = Protomux.from(conn)
    } catch {
      return
    }
    mux.pair({ protocol: SEED_PROTOCOL_NAME }, () => openSeed(conn, mux, remoteBuf, remoteHex))
    openSeed(conn, mux, remoteBuf, remoteHex)
  }

  function openSeed(conn, mux, remoteBuf, remoteHex) {
    if (isClosed() || conn.destroyed || mux.opened({ protocol: SEED_PROTOCOL_NAME })) return
    let sendMsg = null
    const channel = mux.createChannel({
      protocol: SEED_PROTOCOL_NAME,
      id: null,
      handshake: c.raw,
      onopen() {
        if (isClosed()) {
          channel.close()
          return
        }
        const peerRec = { channel, sendMsg, lastSentAt: 0 }
        seedChannels.set(remoteHex, peerRec)
        traffic.markBulk(conn)
        if (currentSeedRequests.length && sendMsg) {
          peerRec.lastSentAt = Date.now()
          sendOffers(remoteHex, sendMsg, currentSeedRequests.slice(0, P2P_PAGE_SIZE))
        }
        onchange?.()
      },
      onclose() {
        const cur = seedChannels.get(remoteHex)
        if (cur?.channel === channel) seedChannels.delete(remoteHex)
      }
    })
    if (!channel) return
    sendMsg = channel.addMessage({
      encoding: guardedFrame(seedRequestEncoding, MAX_SEED_MESSAGE),
      onmessage(msg) {
        if (msg) traffic.unmarkBulk(conn)
      }
    })
    channel.addMessage({
      encoding: guardedFrame(seedAcceptEncoding, MAX_SEED_MESSAGE),
      onmessage(msg) {
        if (!msg?.relayPubkey || !b4a.equals(msg.relayPubkey, remoteBuf)) return
        const payload = b4a.concat([msg.appKey, msg.relayPubkey, b4a.from(msg.region || '')])
        if (
          !isZeroBuf(msg.relaySignature) &&
          !sodium.crypto_sign_verify_detached(msg.relaySignature, payload, msg.relayPubkey)
        )
          return
        const appHex = b4a.toString(msg.appKey, 'hex')
        const coreKey = beaconAppToCore.get(appHex) || appHex
        deniedP2P.delete(`${remoteHex}|${coreKey}`)
        const prev = acceptedP2P.get(remoteHex)
        const cores = prev?.cores || new Set()
        cores.add(coreKey)
        acceptedP2P.set(remoteHex, {
          region: msg.region || 'unknown',
          availableStorageBytes: msg.availableStorageBytes || 0,
          acceptedAt: Date.now(),
          cores
        })
        traffic.markBulk(conn)
        onchange?.()
      }
    })
    channel.addMessage({ encoding: guardedFrame(unseedRequestEncoding, MAX_UNSEED_MESSAGE) })
    channel.addMessage({
      encoding: guardedFrame(seedDenyEncoding, MAX_SEED_MESSAGE),
      onmessage(msg) {
        if (!msg?.relayPubkey || !b4a.equals(msg.relayPubkey, remoteBuf)) return
        const payload = b4a.concat([msg.appKey, msg.relayPubkey, b4a.from(msg.reasonCode || '')])
        if (
          !isZeroBuf(msg.relaySignature) &&
          !sodium.crypto_sign_verify_detached(msg.relaySignature, payload, msg.relayPubkey)
        )
          return
        const appHex = b4a.toString(msg.appKey, 'hex')
        const coreKey = beaconAppToCore.get(appHex) || appHex
        deniedP2P.set(`${remoteHex}|${coreKey}`, {
          pubkey: remoteHex,
          core: coreKey,
          reasonCode: msg.reasonCode || 'denied',
          detail: msg.detail || '',
          at: Date.now()
        })
        onchange?.()
      }
    })
    try {
      channel.open(SEED_HANDSHAKE)
    } catch (err) {
      logger.debug('HiveRelay channel open failed:', err?.message || err)
    }
  }
  return {
    seedChannels,
    acceptedP2P,
    deniedP2P,
    attachConnection,
    sendOffers,
    setOffers(offers) {
      currentSeedRequests = offers
    }
  }
}

export {
  isZeroBuf,
  P2P_PAGE_SIZE,
  SEED_HANDSHAKE,
  seedRequestEncoding,
  seedAcceptEncoding,
  unseedRequestEncoding,
  seedDenyEncoding,
  signSeedRequest,
  computeBoundBytes,
  blake2bTopic,
  encodeHyperdriveHeader,
  encodeHyperdriveSingleRootNode
}
