// Writer role queries and owner grant/revoke operations for a primary channel Autobee.
import b4a from 'b4a'
import { HEX64, ROLES, cleanText, decodeOp } from '../protocol.js'

const VIEW_READ_TIMEOUT_MS = 5_000
const isViewUnavailable = (err) =>
  err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE'

export function buildChannelClaimAuth(idVault, primaryKey, writerHex, ownerHex = '') {
  if (!idVault) return null
  if (idVault.isDelegated && idVault.signChannelClaim) {
    return idVault.signChannelClaim(primaryKey, writerHex)
  }
  if (ownerHex && idVault.legacyOwnerPublicKey && ownerHex === idVault.legacyOwnerPublicKey) {
    return { claim: idVault.signLegacyClaim(primaryKey, writerHex) }
  }
  if (idVault.signChannelClaim && idVault.deviceProof) {
    return idVault.signChannelClaim(primaryKey, writerHex)
  }
  return { claim: idVault.signClaim(primaryKey, writerHex) }
}

export function buildChannelClaimOp(idVault, primaryKey, writerHex, alias = '', ownerHex = '') {
  const auth = buildChannelClaimAuth(idVault, primaryKey, writerHex, ownerHex)
  if (!auth) return null
  if (auth.deviceProof && auth.deviceSig) {
    return { type: 'claim', deviceProof: auth.deviceProof, deviceSig: auth.deviceSig, alias }
  }
  return { type: 'claim', sig: auth.claim, alias }
}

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
    const ownerVal = ownerRec ? b4a.toString(ownerRec.value) : ''
    return idVault &&
      (idVault.channelKey === primaryKey ||
        (ownerVal &&
          (ownerVal === idVault.ownerPublicKey || ownerVal === idVault.legacyOwnerPublicKey)))
      ? 'owner'
      : null
  }

  async function listWriters() {
    if (isGuest) return []
    await applied(channel)
    const selfHex = b4a.toString(channel.local.key, 'hex')
    const out = new Map()
    const primaryRevoked = Boolean(await viewGetBounded(b4a.from(`revoked/${primaryKey}`)))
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
      if (!isViewUnavailable(err)) throw err
    }
    return [...out.values()]
  }

  async function grantWriter(writerKey, { role = 'writer', alias = '', indexer = false } = {}) {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (!ROLES.has(role)) throw new Error('Role must be owner, mod, or writer')
    const promoteIndexer = role === 'owner' && Boolean(indexer)
    const cleanAlias = cleanText(alias)
    const op = { type: 'grant', writer: wHex, role, alias: cleanAlias }
    if (promoteIndexer) op.indexer = true
    await append(op)
    return { granted: true, writer: wHex, role, alias: cleanAlias, indexer: promoteIndexer }
  }

  async function revokeWriter(writerKey, { purgeEntries = false, rotateEpoch = false } = {}) {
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
    const rotate = Boolean(rotateEpoch)
    await append({ type: 'revoke', writer: wHex, purgeEntries: purge })
    if (rotate) {
      const nextEpoch = (await currentChannelEpoch()) + 1
      await append({ type: 'epoch', epoch: nextEpoch })
    }
    ctx.update()
    const result = { revoked: true, writer: wHex, purgeEntries: purge, rotateEpoch: rotate }
    if (rotate) {
      const ep = await currentChannelEpoch()
      result.epoch = ep
      const access = ctx.identity.epochAccess?.(ep, primaryKey)
      if (access) {
        result.epochKey = access.epochKey
        result.accessUri = access.accessUri
      }
    }
    return result
  }

  async function publishSource({ sourceKey, title }) {
    const op = decodeOp(
      JSON.stringify({
        type: 'source',
        sourceKey: String(sourceKey || '').toLowerCase(),
        kind: 'channel',
        title: cleanText(title, String(sourceKey).slice(0, 12))
      })
    )
    if (!op) throw new Error('Invalid source directory record')
    await append(op)
    ctx.update()
    return op
  }

  async function unpublishSource(sourceKey) {
    const k = String(sourceKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(k)) throw new Error('Invalid source key')
    await channel.update()
    const writer = b4a.toString(channel.local.key, 'hex')
    for await (const n of channel.view.createReadStream({
      gte: b4a.from('source/'),
      lt: b4a.from('source/\xff')
    })) {
      const fullKey = b4a.toString(n.key)
      if (
        fullKey.endsWith(`/${k}`) &&
        (fullKey === `source/${writer}/${k}` || (await localRole()) === 'owner')
      ) {
        await append({ type: 'remove', key: fullKey })
      }
    }
    ctx.update()
    return { unpublished: true, key: k }
  }

  async function publishedSources(canRead) {
    const out = new Map()
    if (!canRead()) return []
    await applied(channel)
    try {
      for await (const node of channel.view.createReadStream({
        gte: b4a.from('source/'),
        lt: b4a.from('source/\xff'),
        timeout: VIEW_READ_TIMEOUT_MS
      })) {
        const op = decodeOp(node.value)
        if (op?.type === 'source' && !out.has(op.sourceKey)) {
          out.set(op.sourceKey, {
            key: op.sourceKey,
            kind: 'channel',
            title: cleanText(op.title, op.sourceKey.slice(0, 12))
          })
        }
      }
    } catch (err) {
      if (!isViewUnavailable(err)) throw err
    }
    return [...out.values()]
  }

  return {
    localRole,
    listWriters,
    grantWriter,
    revokeWriter,
    publishSource,
    unpublishSource,
    publishedSources
  }
}
