// A viewer app is not a HiveRelay. A relay marks a peer bulk once `hiverelay-seed` opens on their connection: it
// then paces that peer under the HiveRelay upload cap, skips its read-ahead and does not count it as a viewer. The
// app's peer API must not open that channel unless the app itself recruits HiveRelays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { openPeerApi } from '../src/peer-api.js'

const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-hr-viewer-${label}-`))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a relay does not mark a viewer app bulk', { timeout: 120_000 }, async (t) => {
  const testnet = await createTestnet(3)
  const relayDir = tmp('relay')
  const relay = await createNode({ storage: relayDir, bootstrap: testnet.bootstrap })
  const relayMirror = await createMirrorHost({
    node: relay,
    storage: relayDir,
    hiverelay: { uploadMbps: 16 }
  })
  await relay.publish(
    { id: 'imdb:tt0000102', title: 'Watched' },
    Readable.from([randomBytes(1024 * 1024)])
  )
  const appDir = tmp('app')
  const app = await createNode({
    storage: appDir,
    bootstrap: testnet.bootstrap,
    tracker: relay.status().tracker
  })
  const peerApi = await openPeerApi({ node: app, storage: appDir, listen: false })
  t.after(async () => {
    await peerApi.close()
    await relayMirror.close()
    await app.close()
    await relay.close()
    await testnet.destroy()
  })
  await peerApi.ready

  const end = Date.now() + 60_000
  while (Date.now() < end && (await app.search()).length === 0) await sleep(200)
  assert.ok((await app.search()).length > 0, 'the app synced the relay channel')
  // Protomux pairs the channel within a round trip once both sides open it.
  await sleep(3000)
  const seed = relayMirror.list().find((p) => p.name === 'hiverelay-seed')
  assert.equal(seed.bulkPeers, 0, 'the viewer app stays a viewer on the relay')
})
