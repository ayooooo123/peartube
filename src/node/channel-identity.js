import b4a from 'b4a'
import { cleanText } from '../protocol.js'
import { formatAccessUri } from '../mnemonic.js'
import { overlayDeviceNames, recordSelfDeviceLink } from './devices.js'

export function createChannelIdentity(ctx) {
  async function finalizeClaim(nextVault, alias) {
    if (nextVault.channelKey !== ctx.channel.primaryKey) {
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

  const claimWithSeed = async (seedHex, { alias = '' } = {}) =>
    finalizeClaim(ctx.identity.switchMasterSeed(seedHex), alias)

  const claimWithMnemonic = async (phrase, { alias = '' } = {}) =>
    finalizeClaim(ctx.identity.switchMnemonic(phrase), alias)

  async function rotateEpoch() {
    if (ctx.identity.isVaultLocked()) throw new Error('Vault is locked')
    if (!ctx.identity.idVault) throw new Error('Account vault required to rotate subscriber epochs')
    const nextEpoch = (await ctx.channel.currentChannelEpoch()) + 1
    await ctx.channel.append({ type: 'epoch', epoch: nextEpoch })
    const idVault = ctx.identity.idVault
    if (!idVault) throw new Error('Vault locked while rotating subscriber epochs')
    const epochKeyHex = b4a.toString(idVault.epochKey(ctx.channel.primaryKey, nextEpoch), 'hex')
    ctx.update()
    return {
      epoch: nextEpoch,
      epochKey: epochKeyHex,
      accessUri: formatAccessUri(ctx.channel.primaryKey, nextEpoch, epochKeyHex)
    }
  }

  async function identity() {
    const isGuest = Boolean(ctx.channel.isGuest)
    const [ep, role, rawWriters] = await Promise.all([
      ctx.channel.currentChannelEpoch(),
      ctx.channel.localRole(),
      ctx.channel.listWriters()
    ])
    const access = isGuest ? null : ctx.identity.epochAccess(ep, ctx.channel.primaryKey)
    const writers = isGuest ? [] : await overlayDeviceNames(ctx, rawWriters)
    return {
      channel: isGuest ? '' : ctx.channel.primaryKey,
      founded: ctx.identity.foundedKey() || '',
      writer: b4a.toString(ctx.channel.channel.local.key, 'hex'),
      role,
      writable: !isGuest && Boolean(ctx.channel.channel.writable || role === 'owner'),
      ...ctx.identity.vaultIdentityFields(),
      guest: isGuest,
      writers,
      epoch: ep,
      ...(access ? { epochKey: access.epochKey, accessUri: access.accessUri } : {})
    }
  }

  function ensureVault() {
    const v = ctx.identity.ensureVaultPersisted()
    return {
      channelKey: v.channelKey,
      accountKey: v.accountKey,
      ownerPublicKey: v.ownerPublicKey,
      reopenNeeded: Boolean(ctx.channel.isGuest || ctx.channel.primaryKey !== v.channelKey)
    }
  }

  return { claimWithSeed, claimWithMnemonic, rotateEpoch, identity, ensureVault }
}
