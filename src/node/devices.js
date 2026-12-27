import b4a from 'b4a'
import { logger } from '#logger'
import { HEX64, cleanText } from '../protocol.js'

const VIEW_READ_TIMEOUT_MS = 5_000

// What the person reads when the channel removed a device and the account did not.
const NOT_FINISHED = 'Not finished: that device may still change your account.'
const VAULT_LOCKED = `${NOT_FINISHED} Unlock your account, then remove it again.`
const KEY_UNKNOWN = `${NOT_FINISHED} PearTube does not know its account key yet.`
const ACCOUNT_FAILED = `${NOT_FINISHED} Remove it again.`

async function readAccountDevices(ctx) {
  if (!ctx.account || ctx.identity.isVaultLocked() || !ctx.identity.idVault) return {}
  try {
    const st = await ctx.account.state()
    return st?.devices && typeof st.devices === 'object' ? st.devices : {}
  } catch {
    return {}
  }
}

// The account writer key of a device: from its record, or from the vault for the device that created the account.
function accountWriterOf(ctx, writerKey, record) {
  if (record?.accountWriterKey) return record.accountWriterKey
  return writerKey === ctx.channel.primaryKey ? ctx.identity.idVault?.accountKey || '' : ''
}

// The writers of the channel with their private names. An owner also sees each device that the channel removed and
// the account did not, with the role `removed`: only a listed device can be removed again.
export async function listDevices(ctx, writers, role) {
  const devices = await readAccountDevices(ctx)
  const list = writers.map((w) => {
    const priv = devices[w.key]
    return priv?.name ? { ...w, alias: priv.name } : w
  })
  if (role !== 'owner' || ctx.identity.isVaultLocked() || !ctx.identity.idVault) return list
  const listed = new Set(writers.map((w) => w.key))
  for (const key of new Set([ctx.channel.primaryKey, ...Object.keys(devices)])) {
    if (listed.has(key)) continue
    try {
      const removed = await ctx.channel.channel.view.get(b4a.from(`revoked/${key}`), {
        timeout: VIEW_READ_TIMEOUT_MS
      })
      if (!removed) continue
      const accountWriter = accountWriterOf(ctx, key, devices[key])
      if (accountWriter && (await ctx.account.isRevoked(accountWriter))) continue
      const alias = devices[key]?.name || ''
      list.push({ key, role: 'removed', alias, self: false, indexer: false })
    } catch (err) {
      logger.debug('unfinished removal check failed:', err?.message || err)
    }
  }
  return list
}

export async function recordSelfDeviceLink(ctx, preferredName = '') {
  if (!ctx.account || ctx.identity.isVaultLocked() || !ctx.identity.idVault) return
  try {
    await ctx.channel.whenReady?.()
    if (!ctx.channel.channel) return
    const selfChannel = b4a.toString(ctx.channel.channel.local.key, 'hex')
    const selfAccount = ctx.account.localWriterKey?.() || ''
    if (!HEX64.test(selfChannel) || !HEX64.test(selfAccount)) return
    const existing = await ctx.account.get(`device:${selfChannel}`).catch(() => null)
    const curVal = existing?.value || null
    const cleanPref = cleanText(preferredName)
    const nextName = curVal?.name || cleanPref
    if (curVal?.accountWriterKey === selfAccount && (!cleanPref || curVal?.name)) return
    await ctx.account.put(`device:${selfChannel}`, {
      key: selfChannel,
      name: nextName,
      accountWriterKey: selfAccount,
      updatedAt: Date.now()
    })
  } catch (err) {
    void err
  }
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
  await ctx.account.claimDevice(alias).catch(() => {})
  await recordSelfDeviceLink(ctx, alias)
  ctx.update()
  return {
    claimed: true,
    reopenNeeded: false,
    channel: ctx.channel.primaryKey,
    writer: writerHex
  }
}

export async function renameDevice(ctx, writerKey, name) {
  const wHex = String(writerKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
  const clean = cleanText(name)
  if (!clean) throw new Error('Device name cannot be empty')
  const writers = await ctx.channel.listWriters()
  const target = writers.find((w) => w.key === wHex)
  if (!target) throw new Error('Device not found')

  const canUseAccount = Boolean(
    ctx.account && (ctx.identity.idVault || ctx.identity.isVaultConfigured())
  )
  if (canUseAccount) {
    // The write replaces the whole record. Without the old one it would drop the account key, which
    // a later removal of the device needs.
    if (ctx.identity.isVaultLocked())
      throw new Error('Unlock your account, then rename this device.')
    let existing
    try {
      existing = await ctx.account.get(`device:${wHex}`)
    } catch (err) {
      logger.warn('device record read before a rename failed:', err?.message || err)
      throw new Error('Could not rename this device. Try again.', { cause: err })
    }
    let accKey = existing?.value?.accountWriterKey || ''
    const selfChannel = b4a.toString(ctx.channel.channel.local.key, 'hex')
    if (!accKey && wHex === selfChannel) accKey = ctx.account.localWriterKey?.() || ''
    if (!accKey && wHex === ctx.channel.primaryKey) accKey = ctx.identity.idVault?.accountKey || ''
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
      indexer: target.indexer
    })
  }
  ctx.update()
  return { renamed: true, writer: wHex, alias: clean }
}

// renameDevice reads a writer's role (or the account's record of the device) and writes it again:
// beside a revokeDevice of the same writer, that write could land after the revoke and bring the
// writer back, and beside a grantWriter that changes the role, it could grant the old role back.
// The order starts each call once the one requested before it ended.
function createWriterOrder() {
  let turn = Promise.resolve()
  return (fn) => {
    const next = turn.then(fn)
    turn = next.catch(() => {})
    return next
  }
}

// The node's writer changes, each in the writer order (`inWriterOrder`, which the pairing's grant
// takes too).
export function createWriterChanges(ctx) {
  const inWriterOrder = createWriterOrder()
  // Channel writer key -> account writer key of each device removed since start. Its record is gone by then, and a
  // repeated removal must still find the key.
  const removedKeys = new Map()
  return {
    inWriterOrder,
    grantWriter: (writerKey, opts) => inWriterOrder(() => ctx.channel.grantWriter(writerKey, opts)),
    renameWriter: (writerKey, name) => inWriterOrder(() => renameDevice(ctx, writerKey, name)),
    revokeWriter: (writerKey, opts) =>
      inWriterOrder(() => revokeDevice(ctx, writerKey, opts, removedKeys))
  }
}

// Ends the account access of a device that the channel removed. Returns '' when that is done, else the reason for
// the person. The device's record goes last: it holds the key that the next try needs.
async function revokeAccountWriter(ctx, wHex, removedKeys) {
  if (!ctx.account) return ''
  if (ctx.identity.isVaultLocked()) return VAULT_LOCKED
  if (!ctx.identity.idVault) return ''
  try {
    const record = (await ctx.account.get(`device:${wHex}`))?.value
    const accWriterKey = accountWriterOf(ctx, wHex, record) || removedKeys.get(wHex) || ''
    if (!HEX64.test(accWriterKey)) return KEY_UNKNOWN
    const { revoked } = await ctx.account.revokeWriter(accWriterKey)
    if (!revoked) return ctx.identity.isVaultLocked() ? VAULT_LOCKED : ACCOUNT_FAILED
    removedKeys.set(wHex, accWriterKey)
    if (record) {
      await ctx.account.del(`device:${wHex}`).catch((err) => {
        logger.warn('removed device record not deleted:', err?.message || err)
      })
    }
    return ''
  } catch (err) {
    logger.warn('account removal of a device failed:', err?.message || err)
    return ctx.identity.isVaultLocked() ? VAULT_LOCKED : ACCOUNT_FAILED
  }
}

// `unfinished` in the reply: the channel removed the device and the account did not, and why.
async function revokeDevice(ctx, writerKey, opts, removedKeys) {
  const wHex = String(writerKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
  const res = await ctx.channel.revokeWriter(wHex, opts)
  const unfinished = await revokeAccountWriter(ctx, wHex, removedKeys)
  ctx.update()
  return unfinished ? { ...res, unfinished } : res
}
