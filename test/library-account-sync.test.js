import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const SEED = b4a.toString(mnemonicToMasterSeed(PHRASE), 'hex')

test('library keys survive 511, 512, 513 and full folded metadata without collisions', async () => {
  const { canonicalizeAccountKey } = await import('../src/account-sync.js')
  const { deriveAccountSlotKey } = await import('../src/account-apply.js')
  const key = b4a.alloc(32)
  const full = 'ﷺ'.repeat(300).normalize('NFKD')
  const slots = new Set()
  for (const prefix of ['like:', 'artist:']) {
    for (const id of [
      ...[511, 512, 513].map((n) => 'a'.repeat(n - prefix.length)),
      `sig:${full}|${full}`,
      `sig:${full}|${full.slice(0, -1)}z`
    ]) {
      const raw = prefix + id
      assert.equal(
        await Promise.resolve()
          .then(() => canonicalizeAccountKey(raw))
          .catch(() => null),
        raw
      )
      const slot = deriveAccountSlotKey(key, raw)
      assert.ok(!slots.has(slot))
      slots.add(slot)
    }
    assert.throws(() => canonicalizeAccountKey(prefix + 'a'.repeat(12289 - prefix.length)))
  }
  assert.throws(() => canonicalizeAccountKey('shelf:' + 'a'.repeat(507)))
})

// Every library collection a device keeps in its own store and must share with the account's other devices.
const COLLECTIONS = [
  {
    name: 'liked songs',
    plan: 'likedSongs',
    prefix: 'like:',
    at: 'likedAt',
    record: (id, at) => ({
      id,
      title: `Song ${id}`,
      artist: 'Artist',
      album: 'Album',
      likedAt: at
    }),
    // Song ids are stable ids the apps derive (vid:<video id> keeps its case): two spellings are two songs.
    spellings: {
      row: 'ids that differ only in case are two songs',
      add: ['case:vid:AbC', 'case:vid:abc'],
      want: ['case:vid:AbC', 'case:vid:abc']
    }
  },
  {
    name: 'followed artists',
    plan: 'followedArtists',
    prefix: 'artist:',
    at: 'followedAt',
    record: (id, at) => ({ id, browseId: id, name: `Artist ${id}`, followedAt: at }),
    // An artist id is the artist's name: case and spacing fold, so both devices follow one artist.
    spellings: {
      row: 'one artist followed under two spellings is one artist',
      add: ['case:Daft Punk', 'case:daft  PUNK'],
      want: ['case:daft punk']
    }
  }
]

// One device's own store for a collection, synced the way the apps do: write each add or remove to the account,
// then apply the account merge plan (put, remove) and upload what only this device holds.
function libraryStore(c) {
  const items = new Map()
  return {
    items,
    keepLocalOnly(id) {
      items.set(id, c.record(id, Date.now()))
    },
    // The item is kept under the id the account gives it, as the apps do.
    async add(node, id) {
      const rec = c.record(id, Date.now())
      const { key } = await node.accountPut(c.prefix + id, rec)
      const accountId = key.slice(c.prefix.length)
      items.set(accountId, { ...rec, id: accountId })
    },
    async remove(node, id) {
      items.delete(id)
      await node.accountDelete(c.prefix + id)
    },
    async sync(node) {
      const local = [...items.values()].map((r) => ({ id: r.id, [c.at]: r[c.at] }))
      const plan = (await node.accountMergePlan({ [c.plan]: local }))[c.plan]
      assert.ok(plan, `${c.name} has an account merge plan`)
      for (const id of plan.remove || []) items.delete(id)
      for (const rec of plan.put || []) items.set(rec.id, rec)
      for (const id of plan.upload || []) await node.accountPut(c.prefix + id, items.get(id))
    },
    ids(scope) {
      return [...items.keys()].filter((id) => id.startsWith(scope)).sort()
    }
  }
}

// Syncs both devices until they hold `want` (or agree, when `want` is null), then asserts on what they hold.
async function converge(pairs, scope, want, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let seen = []
  while (true) {
    for (const [node, store] of pairs) await store.sync(node)
    seen = pairs.map(([, store]) => store.ids(scope))
    const agreed = seen.every((s) => JSON.stringify(s) === JSON.stringify(seen[0]))
    if (agreed && (want === null || JSON.stringify(seen[0]) === JSON.stringify(want))) break
    if (Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  if (want !== null) for (const s of seen) assert.deepEqual(s, want)
  assert.deepEqual(seen[1], seen[0], 'both devices hold the same items')
  return seen[0]
}

async function waitFor(fn, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn().catch(() => null)
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test(
  'library collections converge per item on every device of one account',
  { timeout: 240_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const dirA = mkdtempSync(join(tmpdir(), 'pt-libsync-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-libsync-b-'))
    let nodeA = null
    let nodeB = null
    const openA = () =>
      createNode({ storage: dirA, masterSeed: SEED, bootstrap: testnet.bootstrap })
    let channelA = ''
    const openB = async () => {
      const node = await createNode({
        storage: dirB,
        tracker: channelA,
        masterSeed: SEED,
        join: true,
        bootstrap: testnet.bootstrap
      })
      await node.connectPeer(nodeA.peerKey).catch(() => {})
      return node
    }
    try {
      nodeA = await openA()
      channelA = nodeA.status().channel
      nodeB = await openB()
      await nodeB.claimWithSeed(SEED, { alias: 'Phone' })
      await nodeB.accountClaimDevice('Phone')
      await waitFor(
        async () => (await nodeA.accountSyncStatus()).authenticatedPeers > 0,
        'account peers'
      )

      await t.test('maximal catalog likes survive encrypted write, merge and delete', async () => {
        const artist = 'ﷺ'.repeat(300)
        const title = 'ﷺ'.repeat(299) + 'x'
        const id = `sig:${artist.normalize('NFKD')}|${title.normalize('NFKD')}`
        const key = 'like:' + id
        await assert.doesNotReject(nodeA.accountPut(key, { title, artist, likedAt: Date.now() }))
        const plan = await nodeA.accountMergePlan({ likedSongs: [] })
        assert.deepEqual(
          plan.likedSongs.put.map((r) => r.id),
          [id]
        )
        await nodeA.accountDelete(key)
        const after = await nodeA.accountMergePlan({ likedSongs: [{ id, likedAt: 1 }] })
        assert.deepEqual(after.likedSongs.remove, [id])
      })

      for (const c of COLLECTIONS) {
        const onA = libraryStore(c)
        const onB = libraryStore(c)
        const pairs = () => [
          [nodeA, onA],
          [nodeB, onB]
        ]

        await t.test(`${c.name}: an add and a remove on one device reach the other`, async () => {
          await onA.add(nodeA, 'single:x')
          await converge(pairs(), 'single:', ['single:x'])
          await onB.remove(nodeB, 'single:x')
          await converge(pairs(), 'single:', [])
        })

        await t.test(`${c.name}: adds made on both devices at once both survive`, async () => {
          await Promise.all([onA.add(nodeA, 'both:a'), onB.add(nodeB, 'both:b')])
          await converge(pairs(), 'both:', ['both:a', 'both:b'])
        })

        await t.test(
          `${c.name}: a remove racing a remove and re-add keeps the re-add on both devices`,
          async () => {
            await Promise.all([onA.add(nodeA, 'race:x'), onB.add(nodeB, 'race:x')])
            await converge(pairs(), 'race:', ['race:x'])
            // B's re-add is written after its own remove, so it is the item's latest record.
            await Promise.all([
              onA.remove(nodeA, 'race:x'),
              onB.remove(nodeB, 'race:x').then(() => onB.add(nodeB, 'race:x'))
            ])
            await converge(pairs(), 'race:', ['race:x'])
          }
        )

        await t.test(
          `${c.name}: a device that was offline catches up and uploads what only it held`,
          async () => {
            await onA.add(nodeA, 'away:gone')
            await converge(pairs(), 'away:', ['away:gone'])
            await nodeB.close()
            nodeB = null
            await onA.add(nodeA, 'away:new')
            await onA.remove(nodeA, 'away:gone')
            // Liked on this device before its likes synced: only its own store holds it.
            onB.keepLocalOnly('away:mine')
            nodeB = await openB()
            await converge(pairs(), 'away:', ['away:mine', 'away:new'])
          }
        )

        await t.test(`${c.name}: ${c.spellings.row}`, async () => {
          const [onDeviceA, onDeviceB] = c.spellings.add
          await Promise.all([onA.add(nodeA, onDeviceA), onB.add(nodeB, onDeviceB)])
          await converge(pairs(), 'case:', c.spellings.want)
        })
      }
    } finally {
      await nodeB?.close().catch(() => {})
      await nodeA?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  }
)

test(
  'library saves are shared channel entries: saves made on both devices list on both',
  { timeout: 120_000 },
  async () => {
    const testnet = await createTestnet(3)
    const dirA = mkdtempSync(join(tmpdir(), 'pt-libsave-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-libsave-b-'))
    let nodeA = null
    let nodeB = null
    try {
      nodeA = await createNode({ storage: dirA, masterSeed: SEED, bootstrap: testnet.bootstrap })
      nodeB = await createNode({
        storage: dirB,
        tracker: nodeA.status().channel,
        masterSeed: SEED,
        join: true,
        bootstrap: testnet.bootstrap
      })
      await nodeB.claimWithSeed(SEED, { alias: 'Phone' })
      await waitFor(
        async () => nodeA.status().peers > 0 && nodeB.status().peers > 0,
        'channel peers'
      )
      const save = async (node, id) =>
        node.append(await node.put({ id, title: id }, Readable.from([b4a.from(id)])))
      await Promise.all([save(nodeA, 'yt:savedonaaa:s01e01'), save(nodeB, 'yt:savedonbbb:s01e01')])
      for (const node of [nodeA, nodeB]) {
        const ids = await waitFor(async () => {
          const list = (await node.search())
            .map((e) => e.id)
            .filter((id) => id.startsWith('yt:savedon'))
            .sort()
          return list.length === 2 ? list : null
        }, 'both saves listed')
        assert.deepEqual(ids, ['yt:savedonaaa:s01e01', 'yt:savedonbbb:s01e01'])
      }
    } finally {
      await nodeB?.close().catch(() => {})
      await nodeA?.close().catch(() => {})
      await testnet.destroy().catch(() => {})
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  }
)
