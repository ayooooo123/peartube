// Pre-append dry-run validators for Channel and Account Autobee operations.
// Mirrors src/apply.js and src/account-apply.js against a read-only view snapshot
// so invalid, unauthorized, stale, or noop writes never grow local writer logs.
import b4a from 'b4a'
import { decodeAccountOp, opClockOf, slotClockOf } from '../account-apply.js'
import { verifyAttestedData, verifyDeviceProof } from '../device-identity.js'
import { verifyClaim } from '../mnemonic.js'
import { cleanText, decodeOp } from '../protocol.js'

const SNAP_TIMEOUT_MS = 5_000

const isViewUnavailable = (err) =>
  err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE'

function parseJson(buf) {
  if (!buf) return null
  try {
    return JSON.parse(b4a.toString(buf))
  } catch {
    return null
  }
}

function normalizeOpInput(op) {
  if (typeof op === 'string') return op
  if (b4a.isBuffer(op)) return b4a.toString(op)
  if (op && typeof op === 'object') {
    try {
      return JSON.stringify(op)
    } catch {
      return ''
    }
  }
  return ''
}

function resolveWriterHex(bee, writerKeyHex) {
  const explicit = String(writerKeyHex || '')
    .trim()
    .toLowerCase()
  if (explicit) return explicit
  return bee?.local?.key ? b4a.toString(bee.local.key, 'hex') : ''
}

function isEmptyViewHead(bee) {
  const head = bee?.view?.head?.()
  return !head || Number(head.length || 0) === 0
}

async function verifySnapDelegatedClaim(
  snap,
  { decoded, domain, payload, curOwner, checkDeviceRevoked }
) {
  if (!decoded.deviceProof || !decoded.deviceSig || !curOwner) return false
  const revokedDevices = new Set()
  const links = Array.isArray(decoded.deviceProof.links) ? decoded.deviceProof.links : []
  for (const link of links) {
    for (const k of [link?.issuer, link?.subject]) {
      if (typeof k !== 'string') continue
      if (await snap.get(b4a.from(`revoked/${k}`), { timeout: SNAP_TIMEOUT_MS })) {
        revokedDevices.add(k)
      } else if (
        checkDeviceRevoked &&
        (await snap.get(b4a.from(`revoked-device/${k}`), { timeout: SNAP_TIMEOUT_MS }))
      ) {
        revokedDevices.add(k)
      }
    }
  }
  const opts = { expectedRoot: curOwner, revokedDevices }
  if (!verifyDeviceProof(decoded.deviceProof, opts)) return false
  return verifyAttestedData(decoded.deviceProof, domain, b4a.from(payload), decoded.deviceSig, opts)
}

async function resolveChannelRole(snap, { bee, decoded, chHex, writer, opts }) {
  const revoked = Boolean(
    await snap.get(b4a.from(`revoked/${writer}`), { timeout: SNAP_TIMEOUT_MS })
  )
  if (revoked) return { role: '', claimedHere: false, revoked: true }
  if (writer === chHex) return { role: 'owner', claimedHere: false, revoked: false }

  const writerRec = await snap.get(b4a.from(`writer/${writer}`), { timeout: SNAP_TIMEOUT_MS })
  const existingRole = parseJson(writerRec?.value)?.role || null
  if (existingRole) return { role: existingRole, claimedHere: false, revoked: false }

  const ownerNode = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
  const curOwner = ownerNode ? b4a.toString(ownerNode.value) : ''
  const claimSig = decoded.type === 'claim' ? decoded.sig : decoded.claim
  if (claimSig && curOwner && verifyClaim(chHex, writer, curOwner, claimSig)) {
    return { role: 'owner', claimedHere: true, revoked: false }
  }
  const hasDelegated = Boolean(decoded.deviceProof && decoded.deviceSig)
  if (
    hasDelegated &&
    curOwner &&
    (await verifySnapDelegatedClaim(snap, {
      decoded,
      domain: 'channel-claim',
      payload: `${chHex}:${writer}`,
      curOwner,
      checkDeviceRevoked: false
    }))
  ) {
    return { role: 'owner', claimedHere: true, revoked: false }
  }
  if ((claimSig || hasDelegated) && !curOwner && isEmptyViewHead(bee)) {
    return { role: 'owner', claimedHere: true, revoked: false, unverified: true }
  }
  // Pre-sync optimistic co-writers (granted remotely before writer/<self> replicates)
  // and legacy views that predate writer/ records still hold valid write authority.
  if (opts?.optimistic) {
    const canOptimistic =
      decoded.type === 'announce' ||
      decoded.type === 'source' ||
      (decoded.type === 'remove' && decoded.key.split('/')[1] === writer)
    if (canOptimistic) {
      return { role: 'writer', claimedHere: false, revoked: false, unverified: true }
    }
  }
  if (
    opts?.writable &&
    bee?.writable &&
    bee?.local?.key &&
    b4a.toString(bee.local.key, 'hex') === writer
  ) {
    return { role: 'writer', claimedHere: false, revoked: false }
  }
  return { role: '', claimedHere: false, revoked: false }
}

async function evalChannelInit(snap, decoded, chHex, writer) {
  if (writer !== chHex) return { ok: false, reason: 'only_founder_init' }
  const expectedWriter = JSON.stringify({ role: 'owner', alias: 'primary' })
  const curWriter = await snap.get(b4a.from(`writer/${writer}`), { timeout: SNAP_TIMEOUT_MS })
  if (!curWriter || b4a.toString(curWriter.value) !== expectedWriter) {
    return { ok: true, changed: true }
  }
  if (decoded.owner) {
    const curOwner = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
    if (!curOwner || b4a.toString(curOwner.value) !== decoded.owner) {
      return { ok: true, changed: true }
    }
  }
  if (decoded.epoch) {
    const curEpoch = await snap.get(b4a.from('meta/epoch'), { timeout: SNAP_TIMEOUT_MS })
    if (!curEpoch || b4a.toString(curEpoch.value) !== String(decoded.epoch)) {
      return { ok: true, changed: true }
    }
  }
  return { ok: true, changed: false }
}

async function evalChannelGrant(snap, decoded, role) {
  if (role !== 'owner') return { ok: false, reason: 'owner_required' }
  const targetRevoked = await snap.get(b4a.from(`revoked/${decoded.writer}`), {
    timeout: SNAP_TIMEOUT_MS
  })
  if (targetRevoked) return { ok: true, changed: true }
  const nextRole = decoded.role || 'writer'
  const isIndexer = nextRole === 'owner' && decoded.indexer === true
  const nextRecord = { role: nextRole, alias: cleanText(decoded.alias || '') }
  if (isIndexer) nextRecord.indexer = true
  const curRec = await snap.get(b4a.from(`writer/${decoded.writer}`), { timeout: SNAP_TIMEOUT_MS })
  const changed = !curRec || b4a.toString(curRec.value) !== JSON.stringify(nextRecord)
  return { ok: true, changed }
}

async function evalChannelRevoke(snap, decoded, role, writer) {
  if (role !== 'owner') return { ok: false, reason: 'owner_required' }
  if (decoded.writer === writer) return { ok: false, reason: 'cannot_revoke_self' }
  const alreadyRevoked = Boolean(
    await snap.get(b4a.from(`revoked/${decoded.writer}`), { timeout: SNAP_TIMEOUT_MS })
  )
  const hasWriter = Boolean(
    await snap.get(b4a.from(`writer/${decoded.writer}`), { timeout: SNAP_TIMEOUT_MS })
  )
  const changed = !alreadyRevoked || hasWriter || Boolean(decoded.purgeEntries)
  return { ok: true, changed }
}

async function evalChannelRemove(snap, decoded, role, writer, claimedHere) {
  const k = decoded.key
  if (k.startsWith('meta/') || k.startsWith('writer/') || k.startsWith('revoked/')) {
    return { ok: false, reason: 'protected_key' }
  }
  const targetWriter = k.split('/')[1]
  if (role !== 'owner' && role !== 'mod' && targetWriter !== writer) {
    return { ok: false, reason: 'unauthorized_remove' }
  }
  const existing = await snap.get(b4a.from(k), { timeout: SNAP_TIMEOUT_MS })
  return { ok: true, changed: Boolean(existing || claimedHere) }
}

async function evalChannelMutation(snap, decoded, ctx) {
  const { role, claimedHere, chHex, writer, rawBuf } = ctx
  if (decoded.type === 'claim') return { ok: true, changed: claimedHere }
  if (decoded.type === 'init') return evalChannelInit(snap, decoded, chHex, writer)
  if (decoded.type === 'owner') {
    if (role !== 'owner') return { ok: false, reason: 'owner_required' }
    const existing = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
    return { ok: true, changed: !existing || claimedHere }
  }
  if (decoded.type === 'epoch') {
    if (role !== 'owner') return { ok: false, reason: 'owner_required' }
    const epNode = await snap.get(b4a.from('meta/epoch'), { timeout: SNAP_TIMEOUT_MS })
    const curEpoch = Number(b4a.toString(epNode?.value || '1')) || 1
    if (decoded.epoch <= curEpoch) return { ok: false, reason: 'stale_epoch' }
    return { ok: true, changed: true }
  }
  if (decoded.type === 'grant') return evalChannelGrant(snap, decoded, role)
  if (decoded.type === 'revoke') return evalChannelRevoke(snap, decoded, role, writer)
  if (decoded.type === 'remove') return evalChannelRemove(snap, decoded, role, writer, claimedHere)
  if (decoded.type === 'source') {
    const cur = await snap.get(b4a.from(`source/${writer}/${decoded.sourceKey}`), {
      timeout: SNAP_TIMEOUT_MS
    })
    const same = Boolean(cur?.value && b4a.equals(cur.value, rawBuf))
    return { ok: true, changed: !same || claimedHere }
  }
  const announceKey = `${decoded.id}/${writer}/${decoded.blobs}:${decoded.blob.blockOffset}`
  const cur = await snap.get(b4a.from(announceKey), { timeout: SNAP_TIMEOUT_MS })
  const same = Boolean(cur?.value && b4a.equals(cur.value, rawBuf))
  return { ok: true, changed: !same || claimedHere }
}

export async function dryRunChannelOp(channelBee, op, writerKeyHex, opts = null) {
  const rawStr = normalizeOpInput(op)
  const decoded = decodeOp(rawStr)
  if (!decoded) return { ok: false, reason: 'invalid_op' }
  if (!channelBee?.key || !channelBee?.view) return { ok: false, reason: 'missing_channel' }

  const chHex = b4a.toString(channelBee.key, 'hex')
  const writer = resolveWriterHex(channelBee, writerKeyHex)
  if (!writer) return { ok: false, reason: 'missing_writer' }

  const snap = channelBee.view.snapshot()
  try {
    const auth = await resolveChannelRole(snap, {
      bee: channelBee,
      decoded,
      chHex,
      writer,
      opts
    })
    if (!auth.role) {
      return { ok: false, reason: auth.revoked ? 'writer_revoked' : 'unauthorized' }
    }
    if (auth.unverified) return { ok: true, changed: true }
    return await evalChannelMutation(snap, decoded, {
      role: auth.role,
      claimedHere: auth.claimedHere,
      chHex,
      writer,
      rawBuf: b4a.from(rawStr)
    })
  } catch (err) {
    if (isViewUnavailable(err)) return { ok: true, changed: true }
    throw err
  } finally {
    await snap.close().catch(() => {})
  }
}

async function resolveAccountOwner(snap, bee, decoded, accHex, writer) {
  const revoked = Boolean(
    await snap.get(b4a.from(`revoked/${writer}`), { timeout: SNAP_TIMEOUT_MS })
  )
  if (revoked) return { isOwner: false, claimedHere: false, revoked: true }
  if (writer === accHex) return { isOwner: true, claimedHere: false, revoked: false }

  const writerRec = await snap.get(b4a.from(`writer/${writer}`), { timeout: SNAP_TIMEOUT_MS })
  if (parseJson(writerRec?.value)?.role === 'owner') {
    return { isOwner: true, claimedHere: false, revoked: false }
  }

  const ownerNode = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
  const curOwner = ownerNode ? b4a.toString(ownerNode.value) : ''
  const claimSig = decoded.type === 'claim' ? decoded.sig : decoded.claim
  if (claimSig && curOwner && verifyClaim(accHex, writer, curOwner, claimSig)) {
    return { isOwner: true, claimedHere: true, revoked: false }
  }
  const hasDelegated = Boolean(decoded.deviceProof && decoded.deviceSig)
  if (
    hasDelegated &&
    curOwner &&
    (await verifySnapDelegatedClaim(snap, {
      decoded,
      domain: 'account-claim',
      payload: `${accHex}:${writer}`,
      curOwner,
      checkDeviceRevoked: true
    }))
  ) {
    return { isOwner: true, claimedHere: true, revoked: false }
  }
  if ((claimSig || hasDelegated) && !curOwner && isEmptyViewHead(bee)) {
    return { isOwner: true, claimedHere: true, revoked: false, unverified: true }
  }
  return { isOwner: false, claimedHere: false, revoked: false }
}

function checkAccountSlotFreshness(decoded, writer, cur) {
  const opClock = opClockOf(decoded)
  const curClock = slotClockOf(cur)
  if (decoded.bootFrom !== undefined) {
    if (curClock !== decoded.bootFrom) return { ok: false, reason: 'cas_mismatch' }
    if (!cur) return { ok: true, changed: true }
  }
  if (!cur) return { ok: true, changed: true }
  if (opClock !== curClock) {
    if (opClock > curClock) return { ok: true, changed: true }
    const legacyRevOnly = decoded.clock === undefined && decoded.rev < cur.rev
    return { ok: false, reason: legacyRevOnly ? 'stale_rev' : 'stale_clock' }
  }
  if (decoded.rev !== cur.rev) {
    return decoded.rev > cur.rev ? { ok: true, changed: true } : { ok: false, reason: 'stale_rev' }
  }
  if (writer > String(cur.writer || '')) return { ok: true, changed: true }
  if (decoded.clock === undefined && decoded.ts < cur.ts) {
    return { ok: false, reason: 'stale_ts' }
  }
  return { ok: false, reason: 'stale_writer' }
}

async function evalAccountMutation(snap, decoded, accHex, writer, claimedHere) {
  if (decoded.type === 'claim') return { ok: true, changed: claimedHere }
  if (decoded.type === 'init') {
    if (writer !== accHex) return { ok: false, reason: 'only_founder_init' }
    const expectedWriter = JSON.stringify({ role: 'owner', alias: 'primary' })
    const curWriter = await snap.get(b4a.from(`writer/${writer}`), { timeout: SNAP_TIMEOUT_MS })
    if (!curWriter || b4a.toString(curWriter.value) !== expectedWriter) {
      return { ok: true, changed: true }
    }
    if (decoded.owner) {
      const curOwner = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
      if (!curOwner || b4a.toString(curOwner.value) !== decoded.owner) {
        return { ok: true, changed: true }
      }
    }
    return { ok: true, changed: false }
  }
  if (decoded.type === 'owner') {
    const existing = await snap.get(b4a.from('meta/owner'), { timeout: SNAP_TIMEOUT_MS })
    return { ok: true, changed: !existing || claimedHere }
  }
  if (decoded.type === 'revoke') {
    if (decoded.writer === writer) return { ok: false, reason: 'cannot_revoke_self' }
    const alreadyRevoked = Boolean(
      await snap.get(b4a.from(`revoked/${decoded.writer}`), { timeout: SNAP_TIMEOUT_MS })
    )
    const hasWriter = Boolean(
      await snap.get(b4a.from(`writer/${decoded.writer}`), { timeout: SNAP_TIMEOUT_MS })
    )
    return { ok: true, changed: !alreadyRevoked || hasWriter || claimedHere }
  }
  const slotNode = await snap.get(b4a.from(`a/${decoded.slotKey}`), { timeout: SNAP_TIMEOUT_MS })
  const cur = parseJson(slotNode?.value)
  return checkAccountSlotFreshness(decoded, writer, cur)
}

export async function dryRunAccountOp(accountBee, op, writerKeyHex) {
  const rawStr = normalizeOpInput(op)
  const decoded = decodeAccountOp(rawStr)
  if (!decoded) return { ok: false, reason: 'invalid_op' }
  if (!accountBee?.key || !accountBee?.view) return { ok: false, reason: 'missing_account' }

  const accHex = b4a.toString(accountBee.key, 'hex')
  const writer = resolveWriterHex(accountBee, writerKeyHex)
  if (!writer) return { ok: false, reason: 'missing_writer' }

  const snap = accountBee.view.snapshot()
  try {
    const auth = await resolveAccountOwner(snap, accountBee, decoded, accHex, writer)
    if (!auth.isOwner) {
      return { ok: false, reason: auth.revoked ? 'writer_revoked' : 'unauthorized' }
    }
    if (auth.unverified) return { ok: true, changed: true }
    return await evalAccountMutation(snap, decoded, accHex, writer, auth.claimedHere)
  } catch (err) {
    if (isViewUnavailable(err)) return { ok: true, changed: true }
    throw err
  } finally {
    await snap.close().catch(() => {})
  }
}
