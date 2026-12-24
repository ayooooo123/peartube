// A title counts as saved here only when this node holds the whole file. An owned core that ends before the file does
// (a write that was cut short) used to list as saved, and then loaded without end.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createNode } from '../src/index.js'

test('an owned copy that ends before the file does is not saved here', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-saved-whole-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const node = await createNode({
    storage: dir,
    bootstrap: [],
    worklet: true,
    streamServer: false
  })
  t.after(() => node.close())
  await node.publish(
    { id: 'imdb:tt0111161', title: 'Whole' },
    Readable.from([randomBytes(256 * 1024)])
  )
  const [whole] = await node.search()
  assert.equal(whole.local, true, 'control: the whole copy is saved')
  assert.equal(whole.cachedBytes, whole.size)

  const { blobs, blob } = await node.findEntry(whole.key)
  await node.append({
    type: 'announce',
    id: 'imdb:tt0068646',
    title: 'Cut short',
    size: whole.size * 2,
    sha256: 'a'.repeat(64),
    blobs,
    blob: { ...blob, blockLength: blob.blockLength * 2, byteLength: blob.byteLength * 2 }
  })
  const cut = (await node.search()).find((e) => e.id === 'imdb:tt0068646')
  assert.equal(cut.local, false)
  assert.ok(cut.cachedBytes < cut.size, `${cut.cachedBytes} of ${cut.size} bytes`)
})
