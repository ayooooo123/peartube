import b4a from 'b4a'
import { HEX64, cleanText } from '../protocol.js'
import { logQuiet } from './runtime-guards.js'
import { logger } from '#logger'

const hasUnlockedAccount = (ctx) =>
  Boolean(ctx.account && !ctx.identity.isVaultLocked() && ctx.identity.idVault)

async function resolveAccountWriterKey(ctx, wHex, includeSelf = false) {
  if (!hasUnlockedAccount(ctx)) return ''
  const existing = await ctx.account
    .get(`device:${wHex}`)
    .catch(logQuiet('devices account.get failed:', null))
  let accKey = existing?.value?.accountWriterKey || ''
  if (!accKey && includeSelf && wHex === b4a.toString(ctx.channel.channel.local.key, 'hex')) {
    accKey = ctx.account.localWriterKey?.() || ''
  }
  if (!accKey && wHex === ctx.channel.primaryKey) {
    accKey = ctx.identity.idVault?.accountKey || ''
  }
  return accKey
}

async function readAccountDevices(ctx) {
  if (!hasUnlockedAccount(ctx)) return {}
  try {
    const st = await ctx.account.state()
    return st?.devices && typeof st.devices === 'object' ? st.devices : {}
  } catch (err) {
    logger.debug('devices account.state failed:', err?.message || err)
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
  if (!hasUnlockedAccount(ctx)) return
  try {
    const selfChannel = b4a.toString(ctx.channel.channel.local.key, 'hex')
    const selfAccount = ctx.account.localWriterKey?.() || ''
    if (!HEX64.test(selfChannel) || !HEX64.test(selfAccount)) return
    const existing = await ctx.account
      .get(`device:${selfChannel}`)
      .catch(logQuiet('devices self link get failed:', null))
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
    logger.debug('devices recordSelfDeviceLink failed:', err?.message || err)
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
    const accKey = await resolveAccountWriterKey(ctx, wHex, true)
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

function createWriterOrder() {
  let turn = Promise.resolve()
  return (fn) => {
    const next = turn.then(fn)
    turn = next.catch(logQuiet('devices writer order queue failed:'))
    return next
  }
}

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
  const accWriterKey = await resolveAccountWriterKey(ctx, wHex, false)
  const res = await ctx.channel.revokeWriter(wHex, opts)
  if (hasUnlockedAccount(ctx)) {
    if (HEX64.test(accWriterKey)) {
      await ctx.account.revokeWriter(accWriterKey).catch(logQuiet('devices account revoke failed:'))
    }
    await ctx.account.del(`device:${wHex}`).catch(logQuiet('devices account del failed:'))
  }
  ctx.update()
  return res
}
