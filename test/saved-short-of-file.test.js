// A copy cut short of the file it announces must not be reported as saved here. The blocks may all be present
// while the last one is shorter than the announce claims: the byte span, not the block count, is the honest test.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createNode } from '../src/index.js'
import { formatWatchUri } from '../src/protocol.js'

const SIZE = 256 * 1024

async function makeNode(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-short-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const node = await createNode({ storage: dir, bootstrap: [], worklet: true, streamServer: false })
  t.after(() => node.close())
  return node
}

// Publishes one whole block, then announces the same one-block blob claiming one more byte than the core holds.
async function oneByteShort(node, id) {
  await node.publish({ id: 'imdb:tt0111161', title: 'Whole' }, Readable.from([randomBytes(SIZE)]))
  const [whole] = await node.search()
  const { blobs, blob } = await node.findEntry(whole.key)
  const cut = {
    id,
    title: 'Cut short by a byte',
    size: SIZE + 1,
    sha256: 'a'.repeat(64),
    blobs,
    blob: { ...blob, byteLength: blob.byteLength + 1 }
  }
  await node.append({ type: 'announce', ...cut })
  return cut
}

test('catalog: an owned core short of the file by one byte is not local', async (t) => {
  const node = await makeNode(t)
  await oneByteShort(node, 'imdb:tt0068646')
  const cut = (await node.search()).find((e) => e.id === 'imdb:tt0068646')
  assert.equal(cut.local, false)
  assert.ok(cut.cachedBytes < cut.size, `${cut.cachedBytes} of ${cut.size} bytes`)
})

test('watch link: the opened entry of a cut-short owned core is not local', async (t) => {
  const node = await makeNode(t)
  const cut = await oneByteShort(node, 'imdb:tt0068646')
  const res = await node.openUri(formatWatchUri(cut))
  assert.equal(res.entry.local, false)
  assert.ok(
    res.entry.cachedBytes < res.entry.size,
    `${res.entry.cachedBytes} of ${res.entry.size} bytes`
  )
})

test('pins: a two-block announce kept on a one-block core reports the bytes it holds', async (t) => {
  const node = await makeNode(t)
  await node.publish({ id: 'imdb:tt0111161', title: 'Whole' }, Readable.from([randomBytes(SIZE)]))
  const [whole] = await node.search()
  const { blobs, blob } = await node.findEntry(whole.key)
  await node.append({
    type: 'announce',
    id: 'imdb:tt0068646',
    title: 'Two blocks on one',
    size: SIZE * 2,
    sha256: 'b'.repeat(64),
    blobs,
    blob: { ...blob, blockLength: blob.blockLength * 2, byteLength: blob.byteLength * 2 }
  })
  const cut = (await node.search()).find((e) => e.id === 'imdb:tt0068646')
  await node.pin(cut.key)
  const [pin] = await node.pins()
  assert.ok(pin.localBytes < pin.size, `${pin.localBytes} of ${pin.size} bytes`)
})
