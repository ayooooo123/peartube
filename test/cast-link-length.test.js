import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { parseUri } from '../src/protocol.js'

// 220 CJK characters take 1980 bytes of the link, so a link naming the channel no longer fits the wire's 2048.
test('a cast of a film with a long title keeps its channel in the link the TV gets', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-link-length-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
  const links = []
  const openUri = tvNode.openUri
  tvNode.openUri = (uri) => {
    links.push(uri)
    return openUri.call(tvNode, uri)
  }
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  t.after(async () => {
    await cast.close()
    await tv.close()
    await tvNode.close()
    await sender.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const title = '鉄'.repeat(220)
  const published = await sender.publish(
    { id: 'imdb:tt0371746', title },
    Readable.from([randomBytes(1024 * 1024)])
  )
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  const failed = await cast.castPlay({ receiverId: paired.id, key: published.key }).then(
    () => null,
    (err) => err
  )

  assert.equal(links.length, 1, 'the TV opened the cast link')
  assert.ok(links[0].length <= 2048, `the link fits the wire: ${links[0].length} characters`)
  const watch = parseUri(links[0])
  assert.equal(watch.sourceKey, sender.status().channel, 'the link names the channel')
  assert.ok(
    watch.entry.title.length > 0 && title.startsWith(watch.entry.title),
    'the title is cut, whole characters'
  )
  assert.equal(failed, null)
})
