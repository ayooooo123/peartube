import b4a from 'b4a'
import { logger } from '#logger'
import { decodeAccountOp } from '../account-apply.js'
import { verifyClaim } from '../mnemonic.js'
import { cleanText, decodeOp } from '../protocol.js'

const SNAP_TIMEOUT_MS = 5_000
const snapGet = (snap, key) => snap.get(b4a.from(key), { timeout: SNAP_TIMEOUT_MS })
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

async function resolveAuthority(snap, { bee, decoded, rootHex, writer, opts, ownerOnly = false }) {
  if (await snapGet(snap, `revoked/${writer}`))
    return { role: '', claimedHere: false, revoked: true }
  if (writer === rootHex) return { role: 'owner', claimedHere: false, revoked: false }

  const writerRec = await snapGet(snap, `writer/${writer}`)
  const existingRole = parseJson(writerRec?.value)?.role || ''
  if (existingRole && (!ownerOnly || existingRole === 'owner'))
    return { role: existingRole, claimedHere: false, revoked: false }

  const ownerNode = await snapGet(snap, 'meta/owner')
  const curOwner = ownerNode ? b4a.toString(ownerNode.value) : ''
  const claimSig = decoded.type === 'claim' ? decoded.sig : decoded.claim
  if (claimSig && curOwner && verifyClaim(rootHex, writer, curOwner, claimSig))
    return { role: 'owner', claimedHere: true, revoked: false }
  if (claimSig && !curOwner && isEmptyViewHead(bee))
    return { role: 'owner', claimedHere: true, revoked: false, unverified: true }

  if (!ownerOnly) {
    if (opts?.optimistic) {
      const canOptimistic =
        decoded.type === 'announce' ||
        decoded.type === 'source' ||
        (decoded.type === 'remove' && decoded.key.split('/')[1] === writer)
      if (canOptimistic)
        return { role: 'writer', claimedHere: false, revoked: false, unverified: true }
    }
    if (
      opts?.writable &&
      bee?.writable &&
      bee?.local?.key &&
      b4a.toString(bee.local.key, 'hex') === writer
    )
      return { role: 'writer', claimedHere: false, revoked: false }
  }
  return { role: '', claimedHere: false, revoked: false }
}

async function evalInit(snap, decoded, rootHex, writer, checkEpoch) {
  if (writer !== rootHex) return { ok: false, reason: 'only_founder_init' }
  const expectedWriter = JSON.stringify({ role: 'owner', alias: 'primary' })
  const curWriter = await snapGet(snap, `writer/${writer}`)
  if (!curWriter || b4a.toString(curWriter.value) !== expectedWriter)
    return { ok: true, changed: true }
  if (decoded.owner) {
    const curOwner = await snapGet(snap, 'meta/owner')
    if (!curOwner || b4a.toString(curOwner.value) !== decoded.owner)
      return { ok: true, changed: true }
  }
  if (checkEpoch && decoded.epoch) {
    const curEpoch = await snapGet(snap, 'meta/epoch')
    if (!curEpoch || b4a.toString(curEpoch.value) !== String(decoded.epoch))
      return { ok: true, changed: true }
  }
  return { ok: true, changed: false }
}

async function evalRevoke(snap, decoded, writer, extraChanged) {
  if (decoded.writer === writer) return { ok: false, reason: 'cannot_revoke_self' }
  const alreadyRevoked = Boolean(await snapGet(snap, `revoked/${decoded.writer}`))
  const hasWriter = Boolean(await snapGet(snap, `writer/${decoded.writer}`))
  return { ok: true, changed: !alreadyRevoked || hasWriter || Boolean(extraChanged) }
}

async function evalChannelGrant(snap, decoded, role) {
  if (role !== 'owner') return { ok: false, reason: 'owner_required' }
  if (await snapGet(snap, `revoked/${decoded.writer}`)) return { ok: true, changed: true }
  const nextRole = decoded.role || 'writer'
  const nextRecord = { role: nextRole, alias: cleanText(decoded.alias || '') }
  if (nextRole === 'owner' && decoded.indexer === true) nextRecord.indexer = true
  const curRec = await snapGet(snap, `writer/${decoded.writer}`)
  return { ok: true, changed: !curRec || b4a.toString(curRec.value) !== JSON.stringify(nextRecord) }
}

async function evalChannelRemove(snap, decoded, role, writer, claimedHere) {
  const k = decoded.key
  if (k.startsWith('meta/') || k.startsWith('writer/') || k.startsWith('revoked/'))
    return { ok: false, reason: 'protected_key' }
  const targetWriter = k.split('/')[1]
  if (role !== 'owner' && role !== 'mod' && targetWriter !== writer)
    return { ok: false, reason: 'unauthorized_remove' }
  return { ok: true, changed: Boolean((await snapGet(snap, k)) || claimedHere) }
}

async function evalChannelMutation(snap, decoded, { role, claimedHere, rootHex, writer, rawBuf }) {
  if (decoded.type === 'claim') return { ok: true, changed: claimedHere }
  if (decoded.type === 'init') return evalInit(snap, decoded, rootHex, writer, true)
  if (decoded.type === 'owner') {
    if (role !== 'owner') return { ok: false, reason: 'owner_required' }
    return { ok: true, changed: !(await snapGet(snap, 'meta/owner')) || claimedHere }
  }
  if (decoded.type === 'epoch') {
    if (role !== 'owner') return { ok: false, reason: 'owner_required' }
    const epNode = await snapGet(snap, 'meta/epoch')
    const curEpoch = Number(b4a.toString(epNode?.value || '1')) || 1
    return decoded.epoch <= curEpoch
      ? { ok: false, reason: 'stale_epoch' }
      : { ok: true, changed: true }
  }
  if (decoded.type === 'grant') return evalChannelGrant(snap, decoded, role)
  if (decoded.type === 'revoke') {
    if (role !== 'owner') return { ok: false, reason: 'owner_required' }
    return evalRevoke(snap, decoded, writer, decoded.purgeEntries)
  }
  if (decoded.type === 'remove') return evalChannelRemove(snap, decoded, role, writer, claimedHere)
  const key =
    decoded.type === 'source'
      ? `source/${writer}/${decoded.sourceKey}`
      : `${decoded.id}/${writer}/${decoded.blobs}:${decoded.blob.blockOffset}`
  const cur = await snapGet(snap, key)
  return { ok: true, changed: !(cur?.value && b4a.equals(cur.value, rawBuf)) || claimedHere }
}

function checkAccountSlotFreshness(decoded, writer, cur) {
  if (!cur) return { ok: true, changed: true }
  if (decoded.rev !== cur.rev)
    return decoded.rev > cur.rev ? { ok: true, changed: true } : { ok: false, reason: 'stale_rev' }
  if (decoded.ts !== cur.ts)
    return decoded.ts > cur.ts ? { ok: true, changed: true } : { ok: false, reason: 'stale_ts' }
  return writer > String(cur.writer || '')
    ? { ok: true, changed: true }
    : { ok: false, reason: 'stale_writer' }
}

async function evalAccountMutation(snap, decoded, { rootHex, writer, claimedHere }) {
  if (decoded.type === 'claim') return { ok: true, changed: claimedHere }
  if (decoded.type === 'init') return evalInit(snap, decoded, rootHex, writer, false)
  if (decoded.type === 'owner')
    return { ok: true, changed: !(await snapGet(snap, 'meta/owner')) || claimedHere }
  if (decoded.type === 'revoke') return evalRevoke(snap, decoded, writer, claimedHere)
  const slotNode = await snapGet(snap, `a/${decoded.slotKey}`)
  return checkAccountSlotFreshness(decoded, writer, parseJson(slotNode?.value))
}

async function runDryOp(
  bee,
  op,
  writerKeyHex,
  { decode, missingReason, ownerOnly, opts, evalMutation }
) {
  const rawStr = normalizeOpInput(op)
  const decoded = decode(rawStr)
  if (!decoded) return { ok: false, reason: 'invalid_op' }
  if (!bee?.key || !bee?.view) return { ok: false, reason: missingReason }
  const rootHex = b4a.toString(bee.key, 'hex')
  const writer = resolveWriterHex(bee, writerKeyHex)
  if (!writer) return { ok: false, reason: 'missing_writer' }

  const snap = bee.view.snapshot()
  try {
    const auth = await resolveAuthority(snap, { bee, decoded, rootHex, writer, opts, ownerOnly })
    if (!auth.role) return { ok: false, reason: auth.revoked ? 'writer_revoked' : 'unauthorized' }
    if (auth.unverified) return { ok: true, changed: true }
    return await evalMutation(snap, decoded, {
      role: auth.role,
      claimedHere: auth.claimedHere,
      rootHex,
      writer,
      rawBuf: b4a.from(rawStr)
    })
  } catch (err) {
    if (isViewUnavailable(err)) return { ok: true, changed: true }
    throw err
  } finally {
    await snap.close().catch((err) => {
      logger.debug('dry-run snapshot close failed:', err?.message || err)
    })
  }
}

export function dryRunChannelOp(channelBee, op, writerKeyHex, opts = null) {
  return runDryOp(channelBee, op, writerKeyHex, {
    decode: decodeOp,
    missingReason: 'missing_channel',
    ownerOnly: false,
    opts,
    evalMutation: evalChannelMutation
  })
}

export async function channelAppendSkip(channel, payload, writerKeyHex) {
  const dry = await dryRunChannelOp(channel, payload, writerKeyHex, {
    optimistic: !channel.writable,
    writable: channel.writable
  })
  if (dry.ok && dry.changed) return null
  logger.debug('channel append skipped by dry-run:', dry.reason || 'noop')
  return { skipped: true, ok: dry.ok, changed: false, reason: dry.reason || 'noop' }
}

export function dryRunAccountOp(accountBee, op, writerKeyHex) {
  return runDryOp(accountBee, op, writerKeyHex, {
    decode: decodeAccountOp,
    missingReason: 'missing_account',
    ownerOnly: true,
    opts: null,
    evalMutation: evalAccountMutation
  })
}
