// Manages delegated device identity records (`device-identity:<devicePub>`) inside the Account Autobee:
// registration, automatic proof chain shortening when a shorter-chain device observes a longer-chain peer,
// and automatic logout of delegated credentials when `selfDevice.isActive === false` is observed after sync.
import b4a from 'b4a'
import { shortenDeviceProof, verifyDeviceProof } from '../device-identity.js'
import { HEX64, cleanText } from '../protocol.js'
import { logger } from '#logger'

export function createAccountDevices(
  ctx,
  { readStateMaps, put, appendOp, closeUnlocked, getAccountBee, isWritableOrConnected }
) {
  const revokedListeners = new Set()
  let reconciling = false
  let selfRevokedHandled = false

  function fireRevoked(event) {
    for (const fn of revokedListeners) {
      try {
        fn(event)
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt revocation handling
      } catch {}
    }
  }

  async function listDeviceIdentities() {
    const { decrypted } = await readStateMaps()
    const out = []
    for (const [k, item] of decrypted) {
      if (!k.startsWith('device-identity:')) continue
      out.push({ ...item.value, rev: item.rev, ts: item.ts, writer: item.writer })
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return out
  }

  async function registerDeviceIdentity(opts = {}) {
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault) throw new Error('Vault is locked')
    const devPub = String(opts.devicePublicKey || idVault.devicePublicKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(devPub)) throw new Error('Device public key must be 64 hex characters')
    const bee = getAccountBee()
    const defaultWriter = bee?.local?.key ? b4a.toString(bee.local.key, 'hex') : ''
    const rawWriter = String(opts.writerKey || defaultWriter || '')
      .trim()
      .toLowerCase()
    const proof = opts.proof || (devPub === idVault.devicePublicKey ? idVault.deviceProof : null)
    const record = {
      devicePublicKey: devPub,
      writerKey: HEX64.test(rawWriter) ? rawWriter : '',
      name: cleanText(opts.name || ''),
      proof,
      isActive: opts.isActive !== false,
      updatedAt: Date.now()
    }
    return put(`device-identity:${devPub}`, record)
  }

  async function revokeDeviceIdentity(devicePublicKey) {
    const devPub = String(devicePublicKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(devPub)) throw new Error('Device public key must be 64 hex characters')
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault) throw new Error('Vault is locked')
    const { decrypted } = await readStateMaps()
    const existing = decrypted.get(`device-identity:${devPub}`)?.value || null
    const writerKey = existing?.writerKey || ''
    await put(`device-identity:${devPub}`, {
      devicePublicKey: devPub,
      writerKey,
      name: existing?.name || '',
      proof: existing?.proof || null,
      isActive: false,
      updatedAt: Date.now()
    })
    const bee = getAccountBee()
    const selfWriter = bee?.local?.key ? b4a.toString(bee.local.key, 'hex') : ''
    if (HEX64.test(writerKey) && writerKey !== selfWriter && bee?.writable) {
      await appendOp({ type: 'revoke', writer: writerKey, devicePublicKey: devPub }).catch(
        (err) => {
          logger.debug('account-devices op failed:', err?.message || err)
        }
      )
    }
    return { revoked: true, devicePublicKey: devPub, writerKey }
  }

  async function shortenPeerProofs(idVault, deviceIdentities) {
    const myProof = idVault.deviceProof
    const mySk = idVault.deviceKeyPair?.secretKey
    if (!myProof || !mySk || !isWritableOrConnected()) return
    for (const [peerPub, item] of deviceIdentities) {
      if (peerPub === idVault.devicePublicKey) continue
      const peer = item?.value
      if (!peer || peer.isActive === false || !peer.proof) continue
      if (myProof.links.length + 1 >= (peer.proof.links?.length || 0)) continue
      const shortened = shortenDeviceProof(myProof, mySk, peer.proof)
      if (!shortened) continue
      await put(`device-identity:${peerPub}`, {
        ...peer,
        proof: shortened,
        updatedAt: Date.now()
      }).catch((err) => {
        logger.debug('account-devices op failed:', err?.message || err)
      })
    }
  }

  async function reconcileDeviceIdentities() {
    if (reconciling || ctx.life.closing || ctx.life.suspended) return
    const idVault = ctx.identity.idVault
    if (!idVault || !idVault.devicePublicKey || ctx.identity.isVaultLocked() || !getAccountBee())
      return
    reconciling = true
    try {
      const { decrypted } = await readStateMaps()
      const deviceIdentities = new Map()
      for (const [k, item] of decrypted) {
        if (k.startsWith('device-identity:')) deviceIdentities.set(k.slice(16), item)
      }
      const selfRec = deviceIdentities.get(idVault.devicePublicKey)?.value || null
      if (selfRec && selfRec.isActive === false) {
        if (!selfRevokedHandled) {
          selfRevokedHandled = true
          const ev = {
            devicePublicKey: idVault.devicePublicKey,
            reason: 'revoked',
            record: selfRec,
            at: Date.now()
          }
          fireRevoked(ev)
          if (idVault.isDelegated) {
            await closeUnlocked().catch((err) => {
              logger.debug('account-devices op failed:', err?.message || err)
            })
            ctx.identity.logoutDelegated('revoked')
          }
        }
        return
      }
      if (selfRec?.proof && idVault.deviceProof) {
        const shorter = selfRec.proof.links?.length < idVault.deviceProof.links.length
        if (
          shorter &&
          selfRec.proof.devicePublicKey === idVault.devicePublicKey &&
          verifyDeviceProof(selfRec.proof, { expectedRoot: idVault.rootPublicKey })
        ) {
          ctx.identity.updateDelegatedProof(selfRec.proof)
        }
      }
      await shortenPeerProofs(idVault, deviceIdentities)
    } catch {
      // Best-effort background reconciliation on view update
    } finally {
      reconciling = false
    }
  }

  return {
    registerDeviceIdentity,
    revokeDeviceIdentity,
    listDeviceIdentities,
    reconcileDeviceIdentities,
    resetRevokedGuard() {
      selfRevokedHandled = false
    },
    onDeviceRevoked(fn) {
      revokedListeners.add(fn)
      return () => revokedListeners.delete(fn)
    }
  }
}
