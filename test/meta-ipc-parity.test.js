import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { createPeerCommands } from '../src/peer-commands.js'

const VALID_PNG = b4a.from(
  '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000b49444154789c636000020000050001e226059b0000000049454e44ae426082',
  'hex'
)
const THUMB_BYTES = b4a.from([0x12, 0x34, 0x56, 0x78, 0x9a])

test(
  'HRPC peer-commands meta.* handlers match HTTP parity and allow toggling seedFullMetadata with empty metaSources',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-meta-ipc-parity-'))
    const testnet = await createTestnet(2)
    const node = await createNode({ storage: dir, bootstrap: testnet.bootstrap, worklet: true })
    let notified = 0
    const peerApi = await openPeerApi({
      node,
      storage: dir,
      preferredPort: 0,
      listen: false,
      onchange: () => {
        notified++
      }
    })
    const { settings } = peerApi
    const commands = createPeerCommands(() => peerApi.state)

    t.after(async () => {
      await peerApi.close()
      await node.close()
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })

    // 1. Initial meta.sources.list returns toggles and peerMesh with zero sources.
    const initial = await commands.dispatchControl('meta.sources.list', {})
    assert.deepEqual(initial.sources, [])
    assert.equal(initial.p2pOnlyMetadata, false)
    assert.equal(initial.seedFullMetadata, false)
    assert.ok(initial.peerMesh && typeof initial.peerMesh.peers === 'number')

    const baseLimits = node.meta.cacheLimits()

    // 2. Toggling seedFullMetadata with ZERO metaSources succeeds (never throws 'Metadata source URI or 64-hex key required')
    //    and expands local peer-mesh cache limits.
    const seedOn = await commands.dispatchControl('meta.sources.add', { seedFullMetadata: true })
    assert.equal(seedOn.seedFullMetadata, true)
    assert.equal(seedOn.p2pOnlyMetadata, false)
    assert.deepEqual(seedOn.sources, [])
    assert.equal(settings.get('seedFullMetadata'), true)
    assert.ok(notified >= 1)

    const expandedLimits = node.meta.cacheLimits()
    assert.ok(
      expandedLimits.artMaxBytes > baseLimits.artMaxBytes,
      'seedFullMetadata must expand art cache limit'
    )
    assert.ok(
      expandedLimits.cardMaxEntries > baseLimits.cardMaxEntries,
      'seedFullMetadata must expand card cache limit'
    )
    assert.ok(
      expandedLimits.detailMaxEntries > baseLimits.detailMaxEntries,
      'seedFullMetadata must expand detail cache limit'
    )
    assert.ok(
      expandedLimits.detailMaxBytes > baseLimits.detailMaxBytes,
      'seedFullMetadata must expand detail byte cap'
    )

    // 3. meta.sources.list reflects persisted toggles.
    const afterSeed = await commands.dispatchControl('meta.sources.list', {})
    assert.equal(afterSeed.seedFullMetadata, true)
    assert.equal(afterSeed.p2pOnlyMetadata, false)

    // 4. Toggling p2pOnlyMetadata with empty metaSources succeeds.
    const p2pOn = await commands.dispatchControl('meta.sources.add', { p2pOnlyMetadata: true })
    assert.equal(p2pOn.p2pOnlyMetadata, true)
    assert.equal(p2pOn.seedFullMetadata, true)
    assert.equal(settings.get('p2pOnlyMetadata'), true)

    // 5. Adding a peartube://meta/ URI via `uri` field works cleanly and delete returns toggle state.
    const extKey = 'a'.repeat(64)
    const added = await commands.dispatchControl('meta.sources.add', {
      uri: `peartube://meta/${extKey}?name=Community`,
      alias: 'Community',
      seedFull: true
    })
    assert.equal(added.source.key, extKey)
    assert.equal(added.source.alias, 'Community')
    assert.equal(added.source.seedFull, true)
    assert.equal(added.sources.length, 1)
    assert.equal(added.seedFullMetadata, true)

    const beforeDeleteNotify = notified
    const deleted = await commands.dispatchControl('meta.sources.delete', { key: extKey })
    assert.equal(deleted.removed, true)
    assert.deepEqual(deleted.sources, [])
    assert.equal(deleted.seedFullMetadata, true)
    assert.equal(deleted.p2pOnlyMetadata, true)
    assert.ok(
      notified > beforeDeleteNotify,
      'real openPeerApi state.notify must fire update on meta.sources.delete'
    )

    // 6. Empty payload rejects cleanly with 400-style message.
    await assert.rejects(
      () => commands.dispatchControl('meta.sources.add', {}),
      /uri, key, p2pOnlyMetadata, or seedFullMetadata is required/
    )

    // 7. meta.cache decodes base64 artwork, persists card + detail, and meta.card/detail/list return serialized payloads.
    const cached = await commands.dispatchControl('meta.cache', {
      id: 'tt0133093',
      kind: 'movie',
      title: 'The Matrix',
      year: 1999,
      ratingX10: 87,
      runtimeMin: 136,
      genres: ['Action', 'Sci-Fi'],
      posterBase64: b4a.toString(VALID_PNG, 'base64'),
      detail: {
        synopsis: 'A computer hacker learns about the true nature of reality.',
        cast: ['Keanu Reeves'],
        directors: ['Lana Wachowski'],
        tags: ['cyberpunk'],
        items: [
          {
            label: 'Feature',
            subId: 'imdb:tt0133093:s01e01',
            season: 1,
            number: 1,
            runtimeMin: 136
          }
        ],
        externalIds: [{ key: 'imdb', value: 'tt0133093' }]
      }
    })
    assert.equal(cached.cached, true)
    assert.equal(cached.id, 'imdb:tt0133093')
    assert.match(cached.posterHash, /^[0-9a-f]{64}$/)
    assert.equal(cached.posterUrl, `/v1/art/${cached.posterHash}`)
    assert.equal(cached.card.posterUrl, `/v1/art/${cached.posterHash}`)
    assert.equal(typeof cached.card.thumbHash, 'string')
    assert.equal(
      cached.detail.synopsis,
      'A computer hacker learns about the true nature of reality.'
    )

    const fetchedCard = await commands.dispatchControl('meta.card', { id: 'imdb:tt0133093' })
    assert.equal(fetchedCard.id, 'imdb:tt0133093')
    assert.equal(fetchedCard.posterUrl, `/v1/art/${cached.posterHash}`)
    assert.equal(typeof fetchedCard.thumbHash, 'string')
    assert.equal(fetchedCard.source, 'local-cache')

    const fetchedDetail = await commands.dispatchControl('meta.detail', { id: 'imdb:tt0133093' })
    assert.equal(
      fetchedDetail.synopsis,
      'A computer hacker learns about the true nature of reality.'
    )
    assert.equal(fetchedDetail.cast[0], 'Keanu Reeves')
    assert.equal(fetchedDetail.directors[0], 'Lana Wachowski')
    assert.equal(fetchedDetail.source, 'local-cache')

    // 8. Verify meta.list serializes cards (base64 thumbHash + posterUrl).
    const ch = await node.meta.createChannel({ alias: 'Local List' })
    await node.meta.putCard(ch.key, {
      id: 'imdb:tt0133093',
      kind: 'movie',
      title: 'The Matrix (Signed)',
      year: 1999,
      thumbHash: THUMB_BYTES,
      posterHash: cached.posterHash
    })
    await node.meta.publishSearchSnapshot(ch.key, {
      lists: [
        {
          kind: 'movie',
          slug: 'popular',
          title: 'Popular',
          ids: ['imdb:tt0133093'],
          updatedAt: Date.now()
        }
      ],
      buckets: [],
      titleCount: 1
    })
    const fetchedList = await commands.dispatchControl('meta.list', {
      kind: 'movie',
      slug: 'popular'
    })
    assert.equal(fetchedList.cards.length, 1)
    assert.equal(fetchedList.cards[0].thumbHash, b4a.toString(THUMB_BYTES, 'base64'))
    assert.equal(fetchedList.cards[0].posterUrl, `/v1/art/${cached.posterHash}`)
  }
)
