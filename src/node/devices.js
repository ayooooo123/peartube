import b4a from 'b4a'
import { logger } from '#logger'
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
  // The revoked writer can no longer announce removed media, so a purge it blocked may now be safe.
  ctx.blobs?.retryDeferredPurges?.().catch((err) => {
    logger.warn('deferred purge retry after revoke failed:', err?.message || err)
  })
  ctx.update()
  return res
}
