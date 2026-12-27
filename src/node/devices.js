import b4a from 'b4a'
import { HEX64, cleanText } from '../protocol.js'

async function readAccountDevices(ctx) {
  if (!ctx.account || ctx.identity.isVaultLocked() || !ctx.identity.idVault) return {}
  try {
    const st = await ctx.account.state()
    return st?.devices && typeof st.devices === 'object' ? st.devices : {}
  } catch {
    return {}
  }
}

export async function overlayDeviceNames(ctx, writers) {
  const devices = await readAccountDevices(ctx)
  return writers.map((w) => {
    const priv = devices[w.key]
    return priv?.name ? { ...w, alias: priv.name } : w
  })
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
    let accKey = ''
    if (!ctx.identity.isVaultLocked() && ctx.identity.idVault) {
      const existing = await ctx.account.get(`device:${wHex}`).catch(() => null)
      accKey = existing?.value?.accountWriterKey || ''
      const selfChannel = b4a.toString(ctx.channel.channel.local.key, 'hex')
      if (!accKey && wHex === selfChannel) accKey = ctx.account.localWriterKey?.() || ''
      if (!accKey && wHex === ctx.channel.primaryKey)
        accKey = ctx.identity.idVault?.accountKey || ''
    }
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
  return {
    inWriterOrder,
    grantWriter: (writerKey, opts) => inWriterOrder(() => ctx.channel.grantWriter(writerKey, opts)),
    renameWriter: (writerKey, name) => inWriterOrder(() => renameDevice(ctx, writerKey, name)),
    revokeWriter: (writerKey, opts) => inWriterOrder(() => revokeDevice(ctx, writerKey, opts))
  }
}

export async function revokeDevice(ctx, writerKey, opts = {}) {
  const wHex = String(writerKey || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
  let accWriterKey = ''
  if (ctx.account && !ctx.identity.isVaultLocked() && ctx.identity.idVault) {
    const existing = await ctx.account.get(`device:${wHex}`).catch(() => null)
    accWriterKey = existing?.value?.accountWriterKey || ''
    if (!accWriterKey && wHex === ctx.channel.primaryKey) {
      accWriterKey = ctx.identity.idVault?.accountKey || ''
    }
  }
  const res = await ctx.channel.revokeWriter(wHex, opts)
  if (ctx.account && !ctx.identity.isVaultLocked() && ctx.identity.idVault) {
    if (HEX64.test(accWriterKey)) {
      await ctx.account.revokeWriter(accWriterKey).catch(() => {})
    }
    await ctx.account.del(`device:${wHex}`).catch(() => {})
  }
  ctx.update()
  return res
}
