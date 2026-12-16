import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createNode } from '../src/index.js'
import { decodeOp, formatWatchUri, parseUri } from '../src/protocol.js'
import { createLan } from '../src/lan.js'
import { mdnsBus } from './mdns.js'

const open = (storage, extra = {}) =>
  createNode({ storage, bootstrap: [], worklet: true, streamServer: false, ...extra })

const ids = (list) => list.map((it) => it.id).sort()

const announce = {
  type: 'announce',
  id: 'imdb:tt0111161',
  title: 'Real Film',
  size: 1,
  sha256: 'a'.repeat(64),
  blobs: 'b'.repeat(64),
  blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1 }
}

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
    await assert.rejects(
      writer.publish(
        { id: 'imdb:tt0071562', title: 'Real Film', synthetic: 'true' },
        Readable.from([randomBytes(4096)])
      ),
      /synthetic must be true or false/,
      'the writer refuses a flag that is not a boolean'
    )
    const raw = await writer.put(
      { id: 'imdb:tt0071563', title: 'Real Film' },
      Readable.from([randomBytes(4096)])
    )
    await assert.rejects(
      writer.append({ ...raw, synthetic: 1 }),
      /synthetic must be true or false/,
      'a direct append refuses it too'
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

test('decodeOp keeps an announce whatever its synthetic value, as older indexers do', () => {
  // decodeOp runs in replicated apply: rejecting a value here would fork the view between node versions.
  for (const synthetic of [true, false, 'true', 1, null, {}]) {
    assert.notEqual(
      decodeOp(JSON.stringify({ ...announce, synthetic })),
      null,
      `keeps synthetic=${JSON.stringify(synthetic)}`
    )
  }
})

test('a watch link keeps the synthetic flag', () => {
  assert.equal(parseUri(formatWatchUri({ ...announce, synthetic: true })).entry.synthetic, true)
  assert.equal(parseUri(formatWatchUri(announce)).entry.synthetic, undefined)
})

test(
  'global search drops synthetic hits unless the searcher opts in',
  { timeout: 60_000 },
  async (t) => {
    const bus = mdnsBus()
    const lan = () => (kp) =>
      createLan({ host: '127.0.0.1', keyPair: kp, adapter: bus(), dialAfter: 500 })
    const dirs = []
    const nodes = []
    t.after(async () => {
      for (const node of nodes.reverse()) await node.close().catch(() => {})
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    })
    const start = async (extra) => {
      const dir = mkdtempSync(join(tmpdir(), 'peartube-synthetic-search-'))
      dirs.push(dir)
      const node = await createNode({ storage: dir, bootstrap: [], lan: lan(), ...extra })
      nodes.push(node)
      return node
    }

    // A test relay lists its fixture, so the hit reaches the searcher marked.
    const relay = await start({ includeSynthetic: true })
    await relay.publish(
      { id: 'imdb:tt0111161', title: 'Harbour Light' },
      Readable.from([randomBytes(4096)])
    )
    await relay.publish(
      { id: 'imdb:tt0068646', title: 'Harbour Light', synthetic: true },
      Readable.from([randomBytes(4096)])
    )
    relay.serveSearch({ isMedia: () => true })

    const searchFrom = async (node) => {
      const deadline = Date.now() + 15_000
      let rows = await node.searchGlobal({ query: 'Harbour Light' })
      while (!rows.length && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        rows = await node.searchGlobal({ query: 'Harbour Light' })
      }
      return ids(rows)
    }
    assert.deepEqual(
      await searchFrom(await start({})),
      ['imdb:tt0111161'],
      'a normal searcher drops the fixture'
    )
    assert.deepEqual(
      await searchFrom(await start({ includeSynthetic: true })),
      ['imdb:tt0068646', 'imdb:tt0111161'],
      'a test harness keeps it'
    )
  }
)
