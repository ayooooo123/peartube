import b4a from 'b4a'
import { logger } from '#logger'
import { HEX64, cleanText } from '../protocol.js'

const VIEW_READ_TIMEOUT_MS = 5_000

// What the person reads when the channel removed a device and the account did not.
const NOT_FINISHED = 'Not finished: that device may still change your account.'
const VAULT_LOCKED = `${NOT_FINISHED} Unlock your account, then remove it again.`
const KEY_UNKNOWN = `${NOT_FINISHED} PearTube does not know its account key yet.`
const ACCOUNT_FAILED = `${NOT_FINISHED} Remove it again.`
// What the person reads when the removal was asked to change the subscriber pass too, and that failed.
const ROTATION_FAILED =
  'The channel removed the device, but the subscriber pass was not changed. Rotate the pass to finish.'
const GRANT_FAILED = 'Could not add this device. Try again.'
const REMOVE_FAILED = 'Could not remove this device. Try again.'
const RENAME_LOCKED = 'Unlock your account, then rename this device.'
const RENAME_FAILED = 'Could not rename this device. Try again.'
const RENAME_UNLINKED = 'This device has not finished linking. Open PearTube on it, then try again.'
const DEVICES_PROBLEM =
  'Some devices could not be read. A removed device that may still change your account can be missing from this list.'

// The account keeps two records about a device, by its channel writer key:
// - `device:<key>` holds its private name and its account writer key. It stays after a removal: with that key, the
//   account's own list of revoked writers says whether the removal is finished, also after a restart.
// - `removed:<key>` says that an owner removed a device whose account writer key was not known. It is a record of its
//   own, because one under `device:` could replace the device's record that arrives later.
const removedRecord = (key) => `removed:${key}`

const accountOpen = (ctx) =>
  Boolean(ctx.account && !ctx.identity.isVaultLocked() && ctx.identity.idVault)

// Names the account of this node, also while its vault is locked: the vault file keeps this key readable. '' when it
// is not known. A node that has no account at all gets a name too, because it can still change its channel.
export function ownerKey({ identity }) {
  if (identity.idVault) return identity.idVault.ownerPublicKey || ''
  return identity.isVaultConfigured() ? identity.vaultMetadata()?.ownerPublicKey || '' : 'none'
}

// The account writer key of a device: from its record, or from the vault for the device that created the account.
function accountWriterOf(ctx, writerKey, record) {
  if (record?.accountWriterKey) return record.accountWriterKey
  return writerKey === ctx.channel.primaryKey ? ctx.identity.idVault?.accountKey || '' : ''
}

// The writers of the channel with their private names. An owner also sees each device that the channel removed and
// the account did not, with the role `removed`: only a listed device can be removed again. `devicesProblem` is there
// when a failed read can hide such a device.
export async function listDevices(ctx, writers, role) {
  let devices = {}
  let raw = {}
  let incomplete = false
  if (accountOpen(ctx)) {
    try {
      const state = await ctx.account.state()
      devices = state.devices
      raw = state.raw
      incomplete = Boolean(state.unreadable)
    } catch (err) {
      logger.warn('account devices could not be read:', err?.message || err)
      incomplete = true
    }
  }
  const list = writers.map((w) => {
    const priv = devices[w.key]
    return priv?.name ? { ...w, alias: priv.name } : w
  })
  if (role !== 'owner' || !accountOpen(ctx)) return { writers: list }
  const prefix = removedRecord('')
  const marked = Object.keys(raw)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
  const listed = new Set(writers.map((w) => w.key))
  for (const key of new Set([ctx.channel.primaryKey, ...Object.keys(devices), ...marked])) {
    if (listed.has(key)) continue
    try {
      const removed = await ctx.channel.channel.view.get(b4a.from(`revoked/${key}`), {
        timeout: VIEW_READ_TIMEOUT_MS
      })
      if (!removed) continue
      const accountWriter = accountWriterOf(ctx, key, devices[key])
      if (accountWriter && (await ctx.account.isRevoked(accountWriter))) continue
      const alias = devices[key]?.name || raw[removedRecord(key)]?.value.name || ''
      list.push({ key, role: 'removed', alias, self: false, indexer: false })
    } catch (err) {
      logger.warn('unfinished removal check failed:', err?.message || err)
      incomplete = true
    }
  }
  return { writers: list, ...(incomplete ? { devicesProblem: DEVICES_PROBLEM } : {}) }
}

// Saves this device's account writer key and name, so that another device can remove it completely. Returns whether
// the record is saved. `onlyMissing` is the later try of keepSelfDeviceLink.
export async function recordSelfDeviceLink(ctx, preferredName = '', { onlyMissing = false } = {}) {
  if (!accountOpen(ctx)) return false
  try {
    await ctx.channel.whenReady?.()
    if (!ctx.channel.channel) return false
    const selfChannel = b4a.toString(ctx.channel.channel.local.key, 'hex')
    const selfAccount = ctx.account.localWriterKey?.() || ''
    if (!HEX64.test(selfChannel) || !HEX64.test(selfAccount)) return false
    const curVal = (await ctx.account.get(`device:${selfChannel}`))?.value || null
    const cleanPref = cleanText(preferredName)
    const nextName = curVal?.name || cleanPref
    if (curVal?.accountWriterKey === selfAccount && (!cleanPref || curVal?.name)) return true
    // A link that started meanwhile writes the record with its name.
    if (onlyMissing && ctx.linkingDevice) return false
    await ctx.account.put(`device:${selfChannel}`, {
      key: selfChannel,
      name: nextName,
      accountWriterKey: selfAccount,
      updatedAt: Date.now()
    })
    return true
  } catch (err) {
    logger.warn('own device record not saved:', err?.message || err)
    return false
  }
}

// A linked device whose own record is missing, for example because its write failed, saves it: at the start, and
// else after a later change of the account. The device that made the account needs none: the vault has its key.
export function keepSelfDeviceLink(ctx) {
  let saved = false
  let running = false
  const run = async () => {
    if (saved || running || ctx.linkingDevice || !accountOpen(ctx) || !ctx.account.isWriter())
      return
    const { channelKey, accountKey } = ctx.identity.idVault
    if (ctx.channel.primaryKey !== channelKey || ctx.account.localWriterKey() === accountKey) return
    running = true
    saved = await recordSelfDeviceLink(ctx, '', { onlyMissing: true })
    running = false
  }
  ctx.account.onChange(run)
  void run()
}

// This device joins the channel of `nextVault`, when that is the channel that is open.
export async function claimChannel(ctx, nextVault, alias) {
  await ctx.channel.whenReady?.()
  if (nextVault.channelKey !== ctx.channel.primaryKey || !ctx.channel.channel) {
    return { claimed: false, reopenNeeded: true, channel: nextVault.channelKey }
  }
  const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
  if (!ctx.channel.channel.writable) {
    await ctx.channel.append({
      type: 'claim',
      sig: nextVault.signClaim(ctx.channel.primaryKey, writerHex),
      alias: cleanText(alias)
    })
  }
  ctx.linkingDevice = true
  try {
    await ctx.account.claimDevice(alias).catch(() => {})
    await recordSelfDeviceLink(ctx, alias)
  } finally {
    ctx.linkingDevice = false
  }
  ctx.update()
  return {
    claimed: true,
    reopenNeeded: false,
    channel: ctx.channel.primaryKey,
    writer: writerHex
  }
}

export async function renameDevice(ctx, writerKey, name, assertAccount) {
  const wHex = String(writerKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
  const clean = cleanText(name)
  if (!clean) throw new Error('Device name cannot be empty')
  const canUseAccount = Boolean(
    ctx.account && (ctx.identity.idVault || ctx.identity.isVaultConfigured())
  )
  if (canUseAccount && ctx.identity.isVaultLocked()) throw new Error(RENAME_LOCKED)
  let writers
  let record = null
  try {
    writers = await ctx.channel.listWriters({ strict: true })
    if (canUseAccount) record = (await ctx.account.get(`device:${wHex}`))?.value || null
  } catch (err) {
    logger.warn('read before a device rename failed:', err?.message || err)
    const locked = canUseAccount && ctx.identity.isVaultLocked()
    throw new Error(locked ? RENAME_LOCKED : RENAME_FAILED, { cause: err })
  }
  const target = writers.find((w) => w.key === wHex)
  if (!target) throw new Error('Device not found')
  if (canUseAccount && ctx.identity.isVaultLocked()) throw new Error(RENAME_LOCKED)
  assertAccount()

  const accKey =
    (canUseAccount &&
      (accountWriterOf(ctx, wHex, record) || (target.self && ctx.account.localWriterKey()))) ||
    ''
  // The write replaces the whole record, and a later removal needs the account key in it. When there is no record,
  // the device's own one can still arrive, so a record without a key must not take its place. The name must not go to
  // the channel instead: that is a grant, and it would bring back a device that another device removed meanwhile.
  if (canUseAccount) {
    if (!record && !accKey) throw new Error(RENAME_UNLINKED)
    await ctx.account.put(`device:${wHex}`, {
      key: wHex,
      name: clean,
      ...(HEX64.test(accKey) ? { accountWriterKey: accKey } : {}),
      updatedAt: Date.now()
    })
  } else {
    await ctx.channel.grantWriter(wHex, {
      role: target.role,
      alias: clean,
      indexer: target.indexer,
      beforeWrite: assertAccount
    })
  }
  ctx.update()
  return { renamed: true, writer: wHex, alias: clean }
}

// renameDevice reads a writer's role (or the account's record of the device) and writes it again:
// beside a revokeDevice of the same writer, that write could land after the revoke and bring the
// writer back, and beside a grantWriter that changes the role, it could grant the old role back.
// The order starts each call once the one requested before it ended.
//
// A call belongs to the account that was open when the person asked, and another one can replace it before the turn
// comes or while the call runs. So `fn` gets a check that throws `refusal` then, to call right before each write.
function createWriterOrder(ctx) {
  let turn = Promise.resolve()
  return (fn, refusal = GRANT_FAILED) => {
    const asked = ownerKey(ctx)
    const assertAccount = () => {
      if (!asked || ownerKey(ctx) !== asked) throw new Error(refusal)
    }
    const next = turn.then(() => {
      assertAccount()
      return fn(assertAccount)
    })
    turn = next.catch(() => {})
    return next
  }
}

// The node's writer changes, each in the writer order (`inWriterOrder`, which the pairing's grant
// takes too).
export function createWriterChanges(ctx) {
  const inWriterOrder = createWriterOrder(ctx)
  return {
    inWriterOrder,
    grantWriter: (writerKey, opts) =>
      inWriterOrder((beforeWrite) => ctx.channel.grantWriter(writerKey, { ...opts, beforeWrite })),
    renameWriter: (writerKey, name) =>
      inWriterOrder((check) => renameDevice(ctx, writerKey, name, check), RENAME_FAILED),
    revokeWriter: (writerKey, opts) =>
      inWriterOrder((check) => revokeDevice(ctx, writerKey, opts, check), REMOVE_FAILED)
  }
}

// Before the channel removes a device whose account writer key is not known, the account notes it, so that the device
// stays listed until its access ended. Without the note nobody could try again, so a failure refuses the removal while
// the device is still listed. Its role says nothing: an owner can have lowered it after the device joined the account.
// Under a locked vault the note waits on disk for the unlock.
async function noteRemoval(ctx, wHex, assertAccount) {
  if (!ctx.account || !(ctx.identity.idVault || ctx.identity.isVaultConfigured())) return
  if (wHex === ctx.channel.primaryKey) return
  try {
    if (accountOpen(ctx)) {
      const record = await ctx.account.get(`device:${wHex}`)
      if (record?.value.accountWriterKey) return
    }
    const writers = await ctx.channel.listWriters({ strict: true })
    const target = writers.find((w) => w.key === wHex)
    if (!target || target.self) return
    assertAccount()
    await ctx.account.put(removedRecord(wHex), { key: wHex, name: target.alias })
  } catch (err) {
    logger.warn('device removal not noted in the account:', err?.message || err)
    throw new Error(REMOVE_FAILED, { cause: err })
  }
}

// Ends the account access of a device that the channel removed. Returns '' when that is done, else the reason for
// the person.
async function revokeAccountWriter(ctx, wHex, assertAccount) {
  if (!ctx.account) return ''
  if (ctx.identity.isVaultLocked()) return VAULT_LOCKED
  if (!ctx.identity.idVault) return ''
  try {
    const record = (await ctx.account.get(`device:${wHex}`))?.value
    assertAccount()
    const accWriterKey = accountWriterOf(ctx, wHex, record)
    if (!HEX64.test(accWriterKey)) return KEY_UNKNOWN
    const { revoked } = await ctx.account.revokeWriter(accWriterKey)
    if (!revoked) return ctx.identity.isVaultLocked() ? VAULT_LOCKED : ACCOUNT_FAILED
    return ''
  } catch (err) {
    logger.warn('account removal of a device failed:', err?.message || err)
    return ctx.identity.isVaultLocked() ? VAULT_LOCKED : ACCOUNT_FAILED
  }
}

// `unfinished` in the reply: the channel removed the device, but the account did not or the asked rotation of the
// subscriber pass failed. It names each part that is missing.
async function revokeDevice(ctx, writerKey, opts, assertAccount) {
  const wHex = String(writerKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
  await noteRemoval(ctx, wHex, assertAccount)
  const res = await ctx.channel.revokeWriter(wHex, { ...opts, beforeWrite: assertAccount })
  const accountPart = await revokeAccountWriter(ctx, wHex, assertAccount)
  const rotationPart = opts?.rotateEpoch && !res.rotateEpoch ? ROTATION_FAILED : ''
  const unfinished = [accountPart, rotationPart].filter(Boolean).join(' ')
  ctx.update()
  return unfinished ? { ...res, unfinished } : res
}
