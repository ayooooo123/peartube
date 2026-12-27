// Writer role queries and owner grant/revoke operations for a primary channel Autobee.
import b4a from 'b4a'
import { logger } from '#logger'
import { HEX64, ROLES, cleanText } from '../protocol.js'

const VIEW_READ_TIMEOUT_MS = 5_000
const isViewUnavailable = (err) =>
  err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE'

export function createChannelWriters(
  ctx,
  { channel, primaryKey, isGuest, applied, append, currentChannelEpoch }
) {
  async function viewGetBounded(key) {
    try {
      return await channel.view.get(key, { timeout: VIEW_READ_TIMEOUT_MS })
    } catch (err) {
      if (isViewUnavailable(err)) return null
      throw err
    }
  }

  async function localRole() {
    if (isGuest) return null
    const writerHex = b4a.toString(channel.local.key, 'hex')
    await applied(channel)
    if (await viewGetBounded(b4a.from(`revoked/${writerHex}`))) return null
    if (writerHex === primaryKey) return 'owner'
    const rec = await viewGetBounded(b4a.from(`writer/${writerHex}`))
    if (rec) {
      try {
        return JSON.parse(b4a.toString(rec.value))?.role || null
      } catch {
        return null
      }
    }
    const ownerRec = ctx.identity.idVault ? await viewGetBounded(b4a.from('meta/owner')) : null
    const idVault = ctx.identity.idVault
    return idVault &&
      (idVault.channelKey === primaryKey ||
        (ownerRec && b4a.toString(ownerRec.value) === idVault.ownerPublicKey))
      ? 'owner'
      : null
  }

  // Without `strict`, a view that cannot be read gives the writers read so far.
  async function listWriters({ strict = false } = {}) {
    if (isGuest) return []
    await applied(channel)
    const selfHex = b4a.toString(channel.local.key, 'hex')
    const out = new Map()
    const primaryRevokedKey = b4a.from(`revoked/${primaryKey}`)
    const primaryRevoked = Boolean(
      strict
        ? await channel.view.get(primaryRevokedKey, { timeout: VIEW_READ_TIMEOUT_MS })
        : await viewGetBounded(primaryRevokedKey)
    )
    if (!primaryRevoked) {
      out.set(primaryKey, {
        key: primaryKey,
        role: 'owner',
        alias: 'primary',
        self: primaryKey === selfHex,
        indexer: true
      })
    }
    try {
      for await (const n of channel.view.createReadStream({
        gte: b4a.from('writer/'),
        lt: b4a.from('writer/\xff'),
        timeout: VIEW_READ_TIMEOUT_MS
      })) {
        const k = b4a.toString(n.key).slice(7)
        let meta = {}
        try {
          meta = JSON.parse(b4a.toString(n.value)) || {}
        } catch (err) {
          void err
        }
        out.set(k, {
          key: k,
          role: meta.role || 'writer',
          alias: cleanText(meta.alias || ''),
          self: k === selfHex,
          indexer: (k === primaryKey && !primaryRevoked) || Boolean(meta.indexer)
        })
      }
    } catch (err) {
      if (strict || !isViewUnavailable(err)) throw err
    }
    return [...out.values()]
  }

  // `beforeWrite` runs right before each channel write of a grant or a removal, and refuses it by throwing.
  async function grantWriter(
    writerKey,
    { role = 'writer', alias = '', indexer = false, beforeWrite } = {}
  ) {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (!ROLES.has(role)) throw new Error('Role must be owner, mod, or writer')
    const promoteIndexer = role === 'owner' && Boolean(indexer)
    const cleanAlias = cleanText(alias)
    const op = { type: 'grant', writer: wHex, role, alias: cleanAlias }
    if (promoteIndexer) op.indexer = true
    await append(op, { beforeWrite })
    return { granted: true, writer: wHex, role, alias: cleanAlias, indexer: promoteIndexer }
  }

  // Rotates the subscriber pass once a removal landed. A failure cannot undo the removal, so it does not throw: the
  // reply then has `rotateEpoch: false` and no pass.
  async function rotateAfterRevoke(beforeWrite) {
    try {
      const epoch = (await currentChannelEpoch({ strict: true })) + 1
      // Read before the write, which refuses another account, so that the pass is never the other account's.
      const access = ctx.identity.epochAccess?.(epoch, primaryKey)
      const res = await append({ type: 'epoch', epoch }, { beforeWrite })
      if (res?.skipped) throw new Error(`Epoch not written: ${res.reason}`)
      const pass = access ? { epochKey: access.epochKey, accessUri: access.accessUri } : {}
      return { rotateEpoch: true, epoch, ...pass }
    } catch (err) {
      logger.warn('epoch rotation after a device removal failed:', err?.message || err)
      return { rotateEpoch: false }
    }
  }

  async function revokeWriter(
    writerKey,
    { purgeEntries = false, rotateEpoch = false, beforeWrite } = {}
  ) {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    const selfHex = b4a.toString(channel.local.key, 'hex')
    if (wHex === selfHex) throw new Error('Cannot remove this device from itself')
    const writers = await listWriters()
    const selfHasAuthority = (await localRole()) === 'owner'
    if (!selfHasAuthority && !writers.some((w) => w.role === 'owner' && w.key !== wHex)) {
      throw new Error('Cannot remove the last remaining owner device')
    }
    const purge = Boolean(purgeEntries)
    await append({ type: 'revoke', writer: wHex, purgeEntries: purge }, { beforeWrite })
    const rotation = rotateEpoch ? await rotateAfterRevoke(beforeWrite) : { rotateEpoch: false }
    ctx.update()
    return { revoked: true, writer: wHex, purgeEntries: purge, ...rotation }
  }

  return { localRole, listWriters, grantWriter, revokeWriter }
}
