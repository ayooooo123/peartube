// Verifies that any linked device with account vault authority can revoke another device, even before
// listWriters() lists self as an owner, and that it cannot revoke the founding primary writer.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import b4a from 'b4a'
import { makeApply, makeIsTrusted } from '../src/apply.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { createChannelWriters } from '../src/node/channel-writers.js'

function fakeView() {
  const map = new Map()
  return {
    map,
    async get(k) {
      const key = b4a.toString(k)
      return map.has(key) ? { key: k, value: map.get(key) } : null
    },
    write() {
      const pending = []
      return {
        tryPut(k, v) {
          pending.push(['put', b4a.toString(k), v])
        },
        tryDelete(k) {
          pending.push(['del', b4a.toString(k)])
        },
        async flush() {
          for (const [op, k, v] of pending) {
            if (op === 'put') map.set(k, v)
            else map.delete(k)
          }
        }
      }
    },
    async *createReadStream(opts = {}) {
      const gte = opts.gte ? b4a.toString(opts.gte) : null
      const lt = opts.lt ? b4a.toString(opts.lt) : null
      for (const [k, v] of map.entries()) {
        if (gte !== null && k < gte) continue
        if (lt !== null && k >= lt) continue
        yield { key: b4a.from(k), value: v }
      }
    }
  }
}

test('revokeWriter lets a linked device with vault authority revoke another device, not the primary writer', async () => {
  const masterSeed = randomBytes(32).toString('hex')
  const vault = deriveIdentityFromSeed(masterSeed)
  const primaryKey = vault.channelKey
  const selfBuf = randomBytes(32)
  const selfHex = b4a.toString(selfBuf, 'hex')

  const view = fakeView()
  // View initially only knows the founding primary writer — linked selfHex is NOT in writer/* yet.
  view.map.set(
    `writer/${primaryKey}`,
    b4a.from(JSON.stringify({ role: 'owner', alias: 'primary', indexer: true }))
  )
  view.map.set('meta/owner', b4a.from(vault.ownerPublicKey))

  const appended = []
  let updatedCount = 0
  const ctx = {
    identity: { idVault: vault },
    update() {
      updatedCount++
    }
  }
  const writersApi = createChannelWriters(ctx, {
    channel: { local: { key: selfBuf }, view },
    primaryKey,
    isGuest: false,
    applied: async () => {},
    append: async (op) => {
      appended.push(op)
    },
    currentChannelEpoch: async () => 1
  })

  // Confirm precondition: listWriters() only reports the primary owner.
  const initialWriters = await writersApi.listWriters()
  assert.equal(initialWriters.length, 1)
  assert.equal(initialWriters[0].key, primaryKey)
  assert.equal(initialWriters[0].self, false)
  assert.equal(await writersApi.localRole(), 'owner')

  // Guard: self cannot revoke self.
  await assert.rejects(
    () => writersApi.revokeWriter(selfHex),
    /Cannot remove this device from itself/
  )

  // The founding primary writer made the channel: the refusal comes before anything is written.
  for (const key of [primaryKey, ` ${primaryKey.toUpperCase()} `]) {
    await assert.rejects(() => writersApi.revokeWriter(key), {
      message: 'This device made the channel and cannot be removed yet.'
    })
  }
  assert.equal(updatedCount, 0)
  assert.deepEqual(appended, [])

  const otherHex = b4a.toString(randomBytes(32), 'hex')
  const res = await writersApi.revokeWriter(otherHex)
  assert.equal(res.revoked, true)
  assert.equal(res.writer, otherHex)
  assert.equal(updatedCount, 1)
  assert.deepEqual(appended, [{ type: 'revoke', writer: otherHex, purgeEntries: false }])
})

test('revokeWriter refuses the primary writer to a device that is not an owner, when a second owner exists', async () => {
  const primaryKey = b4a.toString(randomBytes(32), 'hex')
  const selfBuf = randomBytes(32)
  const view = fakeView()
  const put = (key, role) =>
    view.map.set(`writer/${b4a.toString(key, 'hex')}`, b4a.from(JSON.stringify({ role })))
  put(selfBuf, 'writer')
  put(randomBytes(32), 'owner')
  const appended = []
  const writersApi = createChannelWriters(
    { identity: { idVault: null }, update() {} },
    {
      channel: { local: { key: selfBuf }, view },
      primaryKey,
      isGuest: false,
      applied: async () => {},
      append: async (op) => {
        appended.push(op)
      },
      currentChannelEpoch: async () => 1
    }
  )
  assert.equal(await writersApi.localRole(), 'writer')
  await assert.rejects(() => writersApi.revokeWriter(primaryKey), {
    message: 'This device made the channel and cannot be removed yet.'
  })
  assert.deepEqual(appended, [])
})

test('revokeWriter keeps the last owner of a channel whose primary writer was removed before', async () => {
  const vault = deriveIdentityFromSeed(randomBytes(32).toString('hex'))
  const primaryKey = vault.channelKey
  const ownerHex = b4a.toString(randomBytes(32), 'hex')
  const view = fakeView()
  view.map.set(`revoked/${primaryKey}`, b4a.from('1'))
  view.map.set(`writer/${ownerHex}`, b4a.from(JSON.stringify({ role: 'owner', alias: 'Phone' })))
  const writersApi = createChannelWriters(
    { identity: { idVault: null }, update() {} },
    {
      channel: { local: { key: randomBytes(32) }, view },
      primaryKey,
      isGuest: false,
      applied: async () => {},
      append: async () => {
        throw new Error('append must not be called')
      },
      currentChannelEpoch: async () => 1
    }
  )
  await assert.rejects(
    () => writersApi.revokeWriter(ownerHex),
    /Cannot remove the last remaining owner device/
  )
})

test('revokeWriter rejects revoking the sole listed primary owner when device lacks vault authority or is revoked', async () => {
  const masterSeed = randomBytes(32).toString('hex')
  const vault = deriveIdentityFromSeed(masterSeed)
  const primaryKey = vault.channelKey
  const selfBuf = randomBytes(32)
  const selfHex = b4a.toString(selfBuf, 'hex')

  const view = fakeView()
  view.map.set(
    `writer/${primaryKey}`,
    b4a.from(JSON.stringify({ role: 'owner', alias: 'primary', indexer: true }))
  )
  view.map.set('meta/owner', b4a.from(vault.ownerPublicKey))

  const makeApi = (idVault) =>
    createChannelWriters(
      { identity: { idVault }, update() {} },
      {
        channel: { local: { key: selfBuf }, view },
        primaryKey,
        isGuest: false,
        applied: async () => {},
        append: async () => {
          throw new Error('append must not be called')
        },
        currentChannelEpoch: async () => 1
      }
    )

  // Locked vault / unlinked stranger has no authority.
  const noVaultApi = makeApi(null)
  assert.equal(await noVaultApi.localRole(), null)
  await assert.rejects(
    () => noVaultApi.revokeWriter(primaryKey),
    /Cannot remove the last remaining owner device/
  )

  // A previously revoked device loses authority even if it still holds the vault key.
  view.map.set(`revoked/${selfHex}`, b4a.from('1'))
  const revokedApi = makeApi(vault)
  assert.equal(await revokedApi.localRole(), null)
  await assert.rejects(
    () => revokedApi.revokeWriter(primaryKey),
    /Cannot remove the last remaining owner device/
  )
})

test('apply promotes a linked device via signed claim on revoke and removes the founding primary writer cleanly', async () => {
  const masterSeed = randomBytes(32).toString('hex')
  const vault = deriveIdentityFromSeed(masterSeed)
  const chHex = vault.channelKey
  const chBuf = b4a.from(chHex, 'hex')
  const linkedBuf = randomBytes(32)
  const linkedHex = b4a.toString(linkedBuf, 'hex')

  const view = fakeView()
  const added = []
  const removed = []
  const host = {
    async addWriter(k, opts) {
      added.push({ key: b4a.toString(k, 'hex'), isIndexer: Boolean(opts?.isIndexer) })
    },
    async removeWriter(k) {
      removed.push(b4a.toString(k, 'hex'))
    }
  }

  const apply = makeApply(() => chHex)
  const claimSig = vault.signClaim(chHex, linkedHex)
  await apply(
    [
      {
        key: chBuf,
        value: b4a.from(JSON.stringify({ type: 'init', owner: vault.ownerPublicKey, epoch: 1 }))
      },
      // Linked device was never granted in writer/*; its first op is a signed-claim revoke of primary.
      {
        key: linkedBuf,
        value: b4a.from(
          JSON.stringify({ type: 'revoke', writer: chHex, purgeEntries: false, claim: claimSig })
        )
      },
      // Subsequent op from revoked primary must be ignored.
      { key: chBuf, value: b4a.from(JSON.stringify({ type: 'epoch', epoch: 99 })) }
    ],
    view,
    host
  )

  assert.ok(
    added.some((a) => a.key === linkedHex && a.isIndexer === true),
    'linked device promoted to owner + indexer'
  )
  assert.deepEqual(removed, [chHex], 'primary writer removed from Autobase')
  assert.equal(view.map.has(`revoked/${chHex}`), true, 'primary writer marked revoked')
  assert.equal(view.map.has(`writer/${chHex}`), false, 'primary writer deleted from writer/*')
  const linkedRec = JSON.parse(b4a.toString(view.map.get(`writer/${linkedHex}`)))
  assert.equal(linkedRec.role, 'owner')
  assert.equal(linkedRec.indexer, true)
  assert.equal(
    b4a.toString(view.map.get('meta/epoch')),
    '1',
    'revoked primary cannot advance epoch'
  )

  const isTrusted = makeIsTrusted(() => chHex)
  assert.equal(await isTrusted(chBuf, view), false, 'revoked primary is no longer trusted')
  assert.equal(await isTrusted(linkedBuf, view), true, 'linked device is now trusted')
})
