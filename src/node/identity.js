import b4a from 'b4a'
import { join } from 'node:path'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { deriveIdentity, formatAccessUri, generateMnemonic, normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { HEX64, cleanText } from '../protocol.js'
import { createVaultManager } from '../vault.js'

export function createIdentity (ctx) {
  const { storage, mnemonic: mnemonicOpt = null, vaultKey = null } = ctx.opts
  // Private 0600 vault file beside settings.json/jobs.json: holds the 12-word recovery phrase and subscriber epoch passes, never in Corestore.
  const identityFile = join(storage, 'identity.json')
  const vault = createVaultManager(storage)
  const lockListeners = new Set()
  const unlockListeners = new Set()

  let savedIdentity = {}
  // ast-grep-ignore: js-no-empty-catch -- missing or unreadable identity.json starts with an empty record
  try { savedIdentity = JSON.parse(readFileSync(identityFile, 'utf8')) || {} } catch {}

  const accessKeys = new Map()
  function loadAccessMap (obj) {
    accessKeys.clear()
    for (const [k, v] of Object.entries(obj || {})) {
      if (typeof v === 'string' && HEX64.test(v.toLowerCase())) accessKeys.set(k.toLowerCase(), v.toLowerCase())
    }
  }

  let currentMnemonic = ''
  let idVault = null
  const vaultMeta = vault.metadata()
  let foundedKey = ''
  if (typeof savedIdentity.founded === 'string' && HEX64.test(savedIdentity.founded)) {
    foundedKey = savedIdentity.founded
  } else if (vaultMeta?.founded && HEX64.test(vaultMeta.founded)) {
    foundedKey = vaultMeta.founded
  }
  let dirty = false

  if (vault.isConfigured()) {
    if (vaultKey) {
      const unlocked = vault.unlock({ vmkHex: vaultKey })
      currentMnemonic = unlocked.mnemonic ? normalizeMnemonic(unlocked.mnemonic) : ''
      if (currentMnemonic && validateMnemonic(currentMnemonic)) idVault = deriveIdentity(currentMnemonic)
      loadAccessMap(unlocked.accessKeys)
    }
    if (mnemonicOpt) {
      const normalizedOpt = normalizeMnemonic(mnemonicOpt)
      if (!validateMnemonic(normalizedOpt)) throw new Error('Invalid 12- or 24-word recovery phrase')
      if (!vault.isLocked()) {
        if (idVault) idVault.zeroize()
        currentMnemonic = normalizedOpt
        idVault = deriveIdentity(currentMnemonic)
        dirty = true
      }
    }
  } else {
    loadAccessMap(savedIdentity.accessKeys)
    if (mnemonicOpt) currentMnemonic = normalizeMnemonic(mnemonicOpt)
    else if (savedIdentity.mnemonic) currentMnemonic = normalizeMnemonic(savedIdentity.mnemonic)
    if (currentMnemonic && !validateMnemonic(currentMnemonic)) {
      if (mnemonicOpt) throw new Error('Invalid 12- or 24-word recovery phrase')
      currentMnemonic = ''
    }
    idVault = currentMnemonic ? deriveIdentity(currentMnemonic) : null
    const savedMnemonic = savedIdentity.mnemonic ? normalizeMnemonic(savedIdentity.mnemonic) : ''
    dirty = Boolean(mnemonicOpt && currentMnemonic && currentMnemonic !== savedMnemonic)
  }

  function writePlaintextIdentity (payload) {
    writeFileSync(identityFile + '.tmp', JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(identityFile + '.tmp', identityFile)
  }

  // Throws when identity.json or vault.enc cannot be written: a phrase or pass the caller believes is saved must be.
  function saveIdentity () {
    if (vault.isConfigured()) {
      if (vault.isLocked()) throw new Error('Vault is locked')
      vault.saveUnlocked(
        { mnemonic: currentMnemonic || '', accessKeys: Object.fromEntries(accessKeys) },
        {
          channelKey: idVault?.channelKey || vault.metadata()?.channelKey || '',
          ownerPublicKey: idVault?.ownerPublicKey || vault.metadata()?.ownerPublicKey || '',
          founded: foundedKey || '',
          sealPublicKey: idVault?.sealPublicKey || vault.metadata()?.sealPublicKey || ''
        }
      )
      writePlaintextIdentity({ mnemonic: '', founded: foundedKey || '', accessKeys: {} })
      dirty = false
      return
    }
    const payload = {
      mnemonic: currentMnemonic || '',
      founded: foundedKey || '',
      accessKeys: Object.fromEntries(accessKeys)
    }
    writePlaintextIdentity(payload)
    dirty = false
  }

  function ensureVault () {
    if (vault.isLocked()) return null
    if (!idVault) {
      currentMnemonic = generateMnemonic(12)
      idVault = deriveIdentity(currentMnemonic)
      dirty = true
    }
    return idVault
  }

  function vaultStatus () {
    return vault.status()
  }

  function resolveSetupSlot (opts) {
    if (opts.slot) return opts.slot
    if (opts.passphrase) {
      return { kind: 'passphrase', label: opts.slotLabel || 'Passphrase', passphrase: opts.passphrase, saltHex: opts.saltHex, iterations: opts.iterations }
    }
    if (opts.credentialId) {
      return { kind: 'passkey', label: opts.slotLabel || 'Passkey', credentialId: opts.credentialId, rpId: opts.rpId || '', saltHex: opts.saltHex, prfOutputHex: opts.prfOutputHex }
    }
    return { kind: opts.slotKind || 'keychain', label: opts.slotLabel || 'Device Keychain', rawKeyHex: opts.rawKeyHex || '' }
  }

  function setupVault (opts = {}) {
    if (vault.isLocked()) throw new Error('Unlock the existing vault before changing it')
    if (!idVault) ensureVault()
    const slot = resolveSetupSlot(opts)
    const res = vault.setup({
      payload: { mnemonic: currentMnemonic || '', accessKeys: Object.fromEntries(accessKeys) },
      metadata: {
        channelKey: idVault?.channelKey || '',
        ownerPublicKey: idVault?.ownerPublicKey || '',
        founded: foundedKey || '',
        sealPublicKey: idVault?.sealPublicKey || ''
      },
      vmkHex: opts.vmkHex || '',
      slot
    })
    writePlaintextIdentity({ mnemonic: '', founded: foundedKey || '', accessKeys: {} })
    dirty = false
    ctx.update()
    return res
  }

  function unlockVault (creds = {}) {
    const payload = vault.unlock(creds)
    if (idVault) idVault.zeroize()
    currentMnemonic = payload.mnemonic ? normalizeMnemonic(payload.mnemonic) : ''
    idVault = currentMnemonic && validateMnemonic(currentMnemonic) ? deriveIdentity(currentMnemonic) : null
    loadAccessMap(payload.accessKeys)
    const pending = idVault ? vault.drainSealedPending(idVault.sealKeyPair) : []
    for (const fn of unlockListeners) {
      // ast-grep-ignore: js-no-empty-catch -- listener errors must not block vault unlock
      try { fn({ idVault, pending }) } catch {}
    }
    ctx.update()
    return { status: vault.status(), pending }
  }

  function lockVault () {
    if (!vault.isConfigured()) return vault.status()
    for (const fn of lockListeners) {
      // ast-grep-ignore: js-no-empty-catch -- listener errors must not leave secret keys in RAM
      try { fn() } catch {}
    }
    if (idVault) {
      idVault.zeroize()
      idVault = null
    }
    currentMnemonic = ''
    accessKeys.clear()
    const st = vault.lock()
    ctx.update()
    return st
  }

  function addVaultSlot (slotOpts) {
    const added = vault.addSlot(slotOpts)
    ctx.update()
    return added
  }

  function removeVaultSlot (slotId, opts) {
    const res = vault.removeSlot(slotId, opts)
    ctx.update()
    return res
  }

  function sealPending (record) {
    return vault.sealPending(record, idVault?.sealPublicKey || '')
  }

  async function claimWithMnemonic (phrase, { alias = '' } = {}) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const nextVault = deriveIdentity(phrase)
    const before = { currentMnemonic, idVault }
    currentMnemonic = nextVault.mnemonic
    idVault = nextVault
    try {
      saveIdentity()
    } catch (err) {
      ({ currentMnemonic, idVault } = before)
      nextVault.zeroize()
      throw err
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
    if (nextVault.channelKey !== ctx.channel.primaryKey) {
      return { claimed: false, reopenNeeded: true, channel: nextVault.channelKey }
    }
    if (!ctx.channel.channel.writable) {
      const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
      await ctx.channel.append({ type: 'claim', sig: nextVault.signClaim(ctx.channel.primaryKey, writerHex), alias: cleanText(alias) })
    }
    ctx.update()
    return { claimed: true, reopenNeeded: false, channel: ctx.channel.primaryKey, writer: b4a.toString(ctx.channel.channel.local.key, 'hex') }
  }

  async function rotateEpoch () {
    if (vault.isLocked()) throw new Error('Vault is locked')
    if (!idVault) throw new Error('12-word recovery vault required to rotate subscriber epochs')
    const nextEpoch = (await ctx.channel.currentChannelEpoch()) + 1
    await ctx.channel.append({ type: 'epoch', epoch: nextEpoch })
    const epochKeyHex = b4a.toString(idVault.epochKey(ctx.channel.primaryKey, nextEpoch), 'hex')
    ctx.update()
    return { epoch: nextEpoch, epochKey: epochKeyHex, accessUri: formatAccessUri(ctx.channel.primaryKey, nextEpoch, epochKeyHex) }
  }

  async function addAccessKey ({ channel: chHex, epoch, key: keyHex }) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const c = String(chHex || '').trim().toLowerCase()
    const k = String(keyHex || '').trim().toLowerCase()
    const ep = Number(epoch)
    if (!HEX64.test(c) || !HEX64.test(k) || !Number.isSafeInteger(ep) || ep < 1) {
      throw new Error('Invalid subscriber access key')
    }
    const id = `${c}:${ep}`
    const before = accessKeys.get(id)
    accessKeys.set(id, k)
    try {
      saveIdentity()
    } catch (err) {
      if (before === undefined) accessKeys.delete(id)
      else accessKeys.set(id, before)
      throw err
    }
    ctx.update()
    return { channel: c, epoch: ep }
  }

  function epochAccess (epoch) {
    if (!idVault) return null
    const canManageEpoch = ctx.channel.primaryKey === foundedKey || idVault.channelKey === ctx.channel.primaryKey
    if (!canManageEpoch) return null
    const epochKeyHex = b4a.toString(idVault.epochKey(ctx.channel.primaryKey, epoch), 'hex')
    return { epoch, epochKey: epochKeyHex, accessUri: formatAccessUri(ctx.channel.primaryKey, epoch, epochKeyHex) }
  }

  async function identity ({ revealMnemonic = false } = {}) {
    const ep = await ctx.channel.currentChannelEpoch()
    const role = await ctx.channel.localRole()
    const access = epochAccess(ep)
    return {
      channel: ctx.channel.primaryKey,
      writer: b4a.toString(ctx.channel.channel.local.key, 'hex'),
      role,
      writable: Boolean(ctx.channel.channel.writable || role === 'owner'),
      mnemonicSet: Boolean(currentMnemonic || vault.isConfigured()),
      vaultConfigured: vault.isConfigured(),
      vaultLocked: vault.isLocked(),
      ...(revealMnemonic && !vault.isLocked() ? { mnemonic: currentMnemonic } : {}),
      writers: await ctx.channel.listWriters(),
      epoch: ep,
      ...(access ? { epochKey: access.epochKey, accessUri: access.accessUri } : {})
    }
  }

  return {
    get idVault () { return idVault },
    ensureVault,
    foundedKey: () => foundedKey,
    markFounded: key => { if (foundedKey !== key) { foundedKey = key; dirty = true } },
    isDirty: () => dirty,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => vault.isLocked(),
    vaultMetadata: () => vault.metadata(),
    vaultStatus,
    setupVault,
    unlockVault,
    lockVault,
    addVaultSlot,
    removeVaultSlot,
    sealPending,
    onVaultLock: fn => { lockListeners.add(fn); return () => lockListeners.delete(fn) },
    onVaultUnlock: fn => { unlockListeners.add(fn); return () => unlockListeners.delete(fn) },
    accessKeys,
    saveIdentity,
    claimWithMnemonic,
    rotateEpoch,
    addAccessKey,
    epochAccess,
    identity
  }
}
