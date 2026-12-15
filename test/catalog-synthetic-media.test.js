import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createNode } from '../src/index.js'
import { decodeOp } from '../src/protocol.js'

const open = (storage, extra = {}) =>
  createNode({ storage, bootstrap: [], worklet: true, streamServer: false, ...extra })

const ids = (list) => list.map((it) => it.id).sort()

test('a synthetic flag keeps fixture media out of normal browsing without title rules', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-synthetic-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // The fixture title reads like real media, so only the explicit flag can tell them apart.
  const writer = await open(dir, { includeSynthetic: true })
  try {
    await writer.publish(
      { id: 'imdb:tt0111161', title: 'Real Film' },
      Readable.from([randomBytes(4096)])
    )
    await writer.publish(
      { id: 'imdb:tt0068646', title: 'Real Film', synthetic: true },
      Readable.from([randomBytes(4096)])
    )
    assert.deepEqual(
      ids(await writer.search()),
      ['imdb:tt0068646', 'imdb:tt0111161'],
      'a test harness that opts in sees both entries'
    )
    const flags = Object.fromEntries((await writer.publicEntries()).map((e) => [e.id, e.synthetic]))
    assert.deepEqual(
      flags,
      { 'imdb:tt0068646': true, 'imdb:tt0111161': undefined },
      'only the marked publish carries the flag'
    )
  } finally {
    await writer.close()
  }

  const normal = await open(dir)
  try {
    assert.deepEqual(
      ids(await normal.search()),
      ['imdb:tt0111161'],
      'normal browsing hides the synthetic entry'
    )
    assert.deepEqual(await normal.search('imdb:tt0068646'), [], 'an id lookup hides it too')
    assert.deepEqual(
      ids(await normal.publicEntries()),
      ['imdb:tt0111161'],
      'global search never serves the synthetic entry to other peers'
    )
  } finally {
    await normal.close()
  }
})

test('decodeOp accepts only a boolean synthetic flag on announces', () => {
  const announce = {
    type: 'announce',
    id: 'imdb:tt0111161',
    title: 'Real Film',
    size: 1,
    sha256: 'a'.repeat(64),
    blobs: 'b'.repeat(64),
    blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1 }
  }
  assert.equal(decodeOp(JSON.stringify({ ...announce, synthetic: true }))?.synthetic, true)
  assert.notEqual(decodeOp(JSON.stringify(announce)), null)
  for (const synthetic of ['true', 1, null, {}]) {
    assert.equal(decodeOp(JSON.stringify({ ...announce, synthetic })), null, `rejects ${synthetic}`)
  }
})
