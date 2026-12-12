// Deterministic ACL gate and Opaque-Key AEAD codec for the private Account Sync Autobee.
// Pure functions with zero fs/network dependencies so JS and Rust stay byte-for-byte identical.
import b4a from 'b4a'
import sodium from 'sodium-native'
import hypercoreCrypto from 'hypercore-crypto'
import { randomBytes } from 'node:crypto'
import { HEX48, hmacSha256, sha256 } from './crypto-primitives.js'
import { verifyAttestedData, verifyDeviceProof } from './device-identity.js'
import { HEX64, HEX128, cleanText, str } from './protocol.js'
import { verifyClaim } from './mnemonic.js'

const MAX_KEY_LEN = 512
const MAX_CT_HEX = 512 * 1024

export function accountTopic(accountKeyHex) {
  const clean = String(accountKeyHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(clean)) throw new Error('Account key must be 64 hex characters')
  return hypercoreCrypto.hash(b4a.from(`peartube:account-topic:v1:${clean}`))
}

export function deriveAccountSlotKey(accountEncryptionKey, logicalKey) {
  if (!accountEncryptionKey || accountEncryptionKey.byteLength !== 32) {
    throw new Error('Account encryption key must be 32 bytes')
  }
  const key = String(logicalKey || '').trim()
  if (!key || key.length > MAX_KEY_LEN) throw new Error('Invalid logical account key')
  return b4a.toString(hmacSha256(accountEncryptionKey, `peartube:account-key:v1:${key}`), 'hex')
}

export function deriveAccountOpKey(accountEncryptionKey, accountKeyHex, slotKeyHex, rev, ts) {
  return sha256(
    'peartube:account-op:v1:',
    accountEncryptionKey,
    ':',
    String(accountKeyHex).toLowerCase(),
    ':',
    String(slotKeyHex).toLowerCase(),
    ':',
    String(rev),
    ':',
    String(ts)
  )
}

export function encryptAccountValue(
  accountEncryptionKey,
  accountKeyHex,
  {
    logicalKey,
    deleted = false,
    value = null,
    rev = 1,
    ts = Date.now(),
    clock = undefined,
    bootFrom = undefined
  },
  nonceBuf = null
) {
  const slotKey = deriveAccountSlotKey(accountEncryptionKey, logicalKey)
  const opKey = deriveAccountOpKey(accountEncryptionKey, accountKeyHex, slotKey, rev, ts)
  const payload = deleted ? { k: logicalKey, d: true } : { k: logicalKey, d: false, v: value }
  const msg = b4a.from(JSON.stringify(payload))
  const nonce = nonceBuf || randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const box = b4a.alloc(msg.byteLength + sodium.crypto_secretbox_MACBYTES)
  try {
    sodium.crypto_secretbox_easy(box, msg, nonce, opKey)
    const out = {
      type: 'set',
      slotKey,
      rev,
      ts,
      nonce: b4a.toString(nonce, 'hex'),
      ct: b4a.toString(box, 'hex')
    }
    if (Number.isSafeInteger(clock) && clock >= 1) out.clock = clock
    if (Number.isSafeInteger(bootFrom) && bootFrom >= 0) out.bootFrom = bootFrom
    return out
  } finally {
    sodium.sodium_memzero(msg)
    sodium.sodium_memzero(opKey)
  }
}

export function decryptAccountValue(accountEncryptionKey, accountKeyHex, rec) {
  if (!accountEncryptionKey || accountEncryptionKey.byteLength !== 32 || !rec) return null
  const slotKey = String(rec.slotKey || '').toLowerCase()
  const nonceHex = String(rec.nonce || '').toLowerCase()
  const ctHex = String(rec.ct || '').toLowerCase()
  if (
    !HEX64.test(slotKey) ||
    !HEX48.test(nonceHex) ||
    ctHex.length < sodium.crypto_secretbox_MACBYTES * 2 ||
    ctHex.length % 2 !== 0
  ) {
    return null
  }
  if (!/^[0-9a-f]+$/.test(ctHex)) return null
  const opKey = deriveAccountOpKey(accountEncryptionKey, accountKeyHex, slotKey, rec.rev, rec.ts)
  const nonce = b4a.from(nonceHex, 'hex')
  const box = b4a.from(ctHex, 'hex')
  const out = b4a.alloc(box.byteLength - sodium.crypto_secretbox_MACBYTES)
  try {
    if (!sodium.crypto_secretbox_open_easy(out, box, nonce, opKey)) return null
    const parsed = JSON.parse(b4a.toString(out))
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.k !== 'string') return null
    // Verify slotKey binding against the decrypted logical key to block cross-key replay.
    if (deriveAccountSlotKey(accountEncryptionKey, parsed.k) !== slotKey) return null
    return { k: parsed.k, d: Boolean(parsed.d), v: parsed.d ? null : parsed.v }
  } catch {
    return null
  } finally {
    sodium.sodium_memzero(opKey)
    sodium.sodium_memzero(out)
  }
}

export function computeAccountAuthMac(
  accountAuthKey,
  { role, initiatorPub, responderPub, nonceA, nonceB }
) {
  if (!accountAuthKey || accountAuthKey.byteLength !== 32) {
    throw new Error('Account auth key must be 32 bytes')
  }
  const msg = b4a.concat([
    b4a.from(`peartube:account-auth:v1:${role}:`),
    initiatorPub,
    responderPub,
    nonceA,
    nonceB
  ])
  return hmacSha256(accountAuthKey, msg)
}

export function decodeAccountOp(value) {
  let op
  try {
    op = JSON.parse(typeof value === 'string' ? value : b4a.toString(value))
  } catch {
    return null
  }
  if (op === null || typeof op !== 'object') return null
  if (op.claim !== undefined && !str(op.claim, HEX128)) return null
  if (op.deviceSig !== undefined && !str(op.deviceSig, HEX128)) return null
  if (
    op.deviceProof !== undefined &&
    (op.deviceProof === null || typeof op.deviceProof !== 'object')
  )
    return null
  if (op.type === 'init') {
    if (op.owner !== undefined && !str(op.owner, HEX64)) return null
    return op
  }
  if (op.type === 'owner') return str(op.owner, HEX64) ? op : null
  if (op.type === 'claim') {
    const hasV1 = str(op.sig, HEX128)
    const hasV2 =
      op.deviceProof !== null && typeof op.deviceProof === 'object' && str(op.deviceSig, HEX128)
    return hasV1 || hasV2 ? op : null
  }
  if (op.type === 'revoke') {
    if (!str(op.writer, HEX64)) return null
    if (op.devicePublicKey !== undefined && !str(op.devicePublicKey, HEX64)) return null
    return op
  }
  if (op.type !== 'set') return null
  if (!str(op.slotKey, HEX64) || !str(op.nonce, HEX48)) return null
  if (!Number.isSafeInteger(op.rev) || op.rev < 1) return null
  if (!Number.isSafeInteger(op.ts) || op.ts < 0) return null
  if (op.clock !== undefined && (!Number.isSafeInteger(op.clock) || op.clock < 1)) return null
  if (op.bootFrom !== undefined && (!Number.isSafeInteger(op.bootFrom) || op.bootFrom < 0))
    return null
  if (
    typeof op.ct !== 'string' ||
    op.ct.length < 32 ||
    op.ct.length > MAX_CT_HEX ||
    op.ct.length % 2 !== 0 ||
    !/^[0-9a-f]+$/.test(op.ct)
  ) {
    return null
  }
  return op
}

export function slotClockOf(rec) {
  if (!rec) return 0
  return Number.isSafeInteger(rec.clock) && rec.clock >= 1 ? rec.clock : Number(rec.rev) || 0
}

export function opClockOf(op) {
  return Number.isSafeInteger(op.clock) && op.clock >= 1 ? op.clock : op.rev
}

function isNewerSlot(op, writer, cur) {
  const opClock = opClockOf(op)
  const curClock = slotClockOf(cur)
  if (op.bootFrom !== undefined) {
    if (curClock !== op.bootFrom) return false
    if (!cur) return true
    if (opClock !== curClock) return opClock > curClock
    if (op.rev !== cur.rev) return op.rev > cur.rev
    return writer > String(cur.writer || '')
  }
  if (!cur) return true
  if (opClock !== curClock) return opClock > curClock
  if (op.rev !== cur.rev) return op.rev > cur.rev
  return writer > String(cur.writer || '')
}

function parseAccountJson(buf) {
  if (!buf) return null
  try {
    return JSON.parse(b4a.toString(buf))
  } catch {
    return null
  }
}

async function verifyDelegatedAccountClaim(op, accHex, writer, curOwner, isRevokedKey) {
  if (!op.deviceProof || !op.deviceSig || !curOwner) return false
  const revokedDevices = new Set()
  const links = Array.isArray(op.deviceProof.links) ? op.deviceProof.links : []
  for (const link of links) {
    if (typeof link?.issuer === 'string' && (await isRevokedKey(link.issuer))) {
      revokedDevices.add(link.issuer)
    }
    if (typeof link?.subject === 'string' && (await isRevokedKey(link.subject))) {
      revokedDevices.add(link.subject)
    }
  }
  const opts = { expectedRoot: curOwner, revokedDevices }
  if (!verifyDeviceProof(op.deviceProof, opts)) return false
  return verifyAttestedData(
    op.deviceProof,
    'account-claim',
    b4a.from(`${accHex}:${writer}`),
    op.deviceSig,
    opts
  )
}

// Deterministic, blind apply() for the private Account Sync Autobee:
// only owner devices (genesis, verified v1 claim, or verified delegated deviceProof) may write,
// and apply() never needs accountEncryptionKey.
export function makeAccountApply(getAccountHex) {
  return async function apply(nodes, view, host) {
    const accHex = getAccountHex()
    const owners = new Map()
    const revokedCache = new Map()
    const revokedDevCache = new Map()
    const slotCache = new Map()
    let ownerHex = null
    let activeClock = null
    const ops = []

    async function getOwner() {
      if (ownerHex !== null) return ownerHex
      const n = await view.get(b4a.from('meta/owner'))
      ownerHex = n ? b4a.toString(n.value) : ''
      return ownerHex
    }
    async function getActiveClock() {
      if (activeClock !== null) return activeClock
      const n = await view.get(b4a.from('meta/activeClock'))
      const parsed = n ? Number(b4a.toString(n.value)) : 0
      activeClock = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
      return activeClock
    }
    async function isRevoked(wHex) {
      if (revokedCache.has(wHex)) return revokedCache.get(wHex)
      const r = Boolean(await view.get(b4a.from(`revoked/${wHex}`)))
      revokedCache.set(wHex, r)
      return r
    }
    async function isRevokedDevice(keyHex) {
      if (await isRevoked(keyHex)) return true
      if (revokedDevCache.has(keyHex)) return revokedDevCache.get(keyHex)
      const r = Boolean(await view.get(b4a.from(`revoked-device/${keyHex}`)))
      revokedDevCache.set(keyHex, r)
      return r
    }
    async function getSlot(slotKey) {
      if (slotCache.has(slotKey)) return slotCache.get(slotKey)
      const n = await view.get(b4a.from(`a/${slotKey}`))
      const rec = parseAccountJson(n?.value)
      slotCache.set(slotKey, rec)
      return rec
    }

    async function resolveWriterAuth(node, op, writer) {
      let isOwner = owners.get(writer)
      if (isOwner === undefined) {
        if (await isRevoked(writer)) {
          isOwner = false
          owners.set(writer, false)
        } else if (writer === accHex) {
          isOwner = true
          owners.set(writer, true)
        } else {
          const rec = await view.get(b4a.from(`writer/${writer}`))
          isOwner = parseAccountJson(rec?.value)?.role === 'owner'
          if (isOwner) owners.set(writer, true)
        }
      }
      if (isOwner) return { isOwner: true, claimedHere: false }
      const curOwner = await getOwner()
      const notRevoked = !(await isRevoked(writer))
      const claimSig = op.type === 'claim' ? op.sig : op.claim
      const v1Ok = Boolean(
        claimSig && curOwner && notRevoked && verifyClaim(accHex, writer, curOwner, claimSig)
      )
      const v2Ok =
        !v1Ok &&
        notRevoked &&
        (await verifyDelegatedAccountClaim(op, accHex, writer, curOwner, isRevokedDevice))
      if (v1Ok || v2Ok) {
        await host.addWriter(node.key, { isIndexer: true })
        owners.set(writer, true)
        return { isOwner: true, claimedHere: true }
      }
      owners.set(writer, false)
      return { isOwner: false, claimedHere: false }
    }

    for (const node of nodes) {
      const op = decodeAccountOp(node.value)
      if (!op) continue
      const writer = b4a.toString(node.key, 'hex')
      const { isOwner, claimedHere } = await resolveWriterAuth(node, op, writer)
      if (!isOwner) continue
      if (claimedHere) {
        const writerRec = { role: 'owner', alias: cleanText(op.alias || ''), indexer: true }
        if (op.deviceProof?.devicePublicKey && HEX64.test(op.deviceProof.devicePublicKey)) {
          writerRec.devicePublicKey = op.deviceProof.devicePublicKey
        }
        ops.push(['put', b4a.from(`writer/${writer}`), b4a.from(JSON.stringify(writerRec))])
        if (op.type === 'claim') continue
      }
      if (op.type === 'init' && writer === accHex) {
        owners.set(writer, true)
        ops.push([
          'put',
          b4a.from(`writer/${writer}`),
          b4a.from(JSON.stringify({ role: 'owner', alias: 'primary' }))
        ])
        if (op.owner) {
          ownerHex = op.owner
          ops.push(['put', b4a.from('meta/owner'), b4a.from(op.owner)])
        }
      } else if (op.type === 'owner' && !(await getOwner())) {
        ownerHex = op.owner
        ops.push(['put', b4a.from('meta/owner'), b4a.from(op.owner)])
      } else if (op.type === 'revoke' && op.writer !== writer) {
        const targetRec =
          op.writer === accHex ? null : await view.get(b4a.from(`writer/${op.writer}`))
        const parsedTarget = parseAccountJson(targetRec?.value)
        const targetWasIndexer = op.writer === accHex || Boolean(parsedTarget?.indexer)
        if (targetWasIndexer) {
          await host.addWriter(node.key, { isIndexer: true })
          const selfRec = await view.get(b4a.from(`writer/${writer}`))
          const selfAlias = cleanText(parseAccountJson(selfRec?.value)?.alias || '')
          ops.push([
            'put',
            b4a.from(`writer/${writer}`),
            b4a.from(JSON.stringify({ role: 'owner', alias: selfAlias, indexer: true }))
          ])
        }
        await host.removeWriter(b4a.from(op.writer, 'hex'))
        owners.set(op.writer, false)
        revokedCache.set(op.writer, true)
        ops.push(['del', b4a.from(`writer/${op.writer}`)])
        ops.push(['put', b4a.from(`revoked/${op.writer}`), b4a.from('1')])
        const devPub = op.devicePublicKey || parsedTarget?.devicePublicKey || ''
        if (devPub && HEX64.test(devPub)) {
          revokedDevCache.set(devPub, true)
          ops.push(['put', b4a.from(`revoked-device/${devPub}`), b4a.from('1')])
        }
      } else if (op.type === 'set') {
        const cur = await getSlot(op.slotKey)
        if (isNewerSlot(op, writer, cur)) {
          const opClock = opClockOf(op)
          const next = {
            clock: opClock,
            rev: op.rev,
            ts: op.ts,
            writer,
            nonce: op.nonce,
            ct: op.ct
          }
          slotCache.set(op.slotKey, next)
          ops.push(['put', b4a.from(`a/${op.slotKey}`), b4a.from(JSON.stringify(next))])
          if (opClock > (await getActiveClock())) {
            activeClock = opClock
            ops.push(['put', b4a.from('meta/activeClock'), b4a.from(String(activeClock))])
          }
        }
      }
    }

    if (ops.length) {
      const w = view.write()
      for (const [kind, k, v] of ops) {
        if (kind === 'put') w.tryPut(k, v)
        else w.tryDelete(k)
      }
      await w.flush()
    }
  }
}

export function makeAccountIsTrusted(getAccountHex) {
  return async function isTrusted(key, reference) {
    const hex = b4a.toString(key, 'hex')
    if (!reference) return hex === getAccountHex()
    try {
      if (await reference.get(b4a.from(`revoked/${hex}`), { timeout: 5_000 })) return false
      if (hex === getAccountHex()) return true
      const rec = await reference.get(b4a.from(`writer/${hex}`), { timeout: 5_000 })
      return JSON.parse(b4a.toString(rec.value)).role === 'owner'
    } catch {
      return false
    }
  }
}
