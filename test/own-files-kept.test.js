// A file that this device added itself is never cache: not after the device joined another channel, not with a locked
// vault, and not after it was played like any other film.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const ID = 'imdb:tt0000001'
const BLOCKS = 3

test('cleanup never deletes a file that this device added', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-own-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const open = (storage, extra) => createNode({ storage, bootstrap: [], worklet: true, ...extra })
  const original = join(root, 'original')
  const first = await open(original)
  let op
  try {
    await first.publish(
      { id: ID, title: 'Own film' },
      Readable.from([randomBytes(BLOCKS * BLOB_BLOCK_SIZE)])
    )
    op = await first.findEntry((await first.search(ID))[0].key)
  } finally {
    await first.close()
  }

  const lock = async (storage) => {
    const node = await open(storage)
    node.setupVault({ passphrase: 'correct horse battery', iterations: 10_000 })
    await node.close()
  }
  const other = { tracker: 'c'.repeat(64), join: true }
  const states = {
    'the same channel': {},
    'another channel': { extra: other },
    'a locked vault': { prepare: lock },
    'a locked vault and another channel': { prepare: lock, extra: other }
  }
  const clean = {
    'Clear Cache': (node) => node.clearCache(null),
    'automatic cleanup': (node) => {
      node.setCacheMaxBytes(1)
      // Without a name, cleanup spares the film that was played last.
      return node.enforceCacheCeiling({ keepHex: 'f'.repeat(64) })
    }
  }
  const play = async (node) => {
    const { blockOffset, blockLength, byteOffset, byteLength } = op.blob
    const link = `peartube://watch/${op.blobs}:${blockOffset}:${blockLength}:${byteOffset}:${byteLength}`
    const { entry } = await node.openUri(`${link}?id=${ID}&title=Own%20film`)
    const res = await fetch(node.streamUrl(await node.findEntry(entry.key)))
    assert.equal((await res.arrayBuffer()).byteLength, byteLength, 'the film plays')
  }

  let n = 0
  for (const [state, { prepare, extra }] of Object.entries(states)) {
    for (const played of [false, true]) {
      for (const [name, run] of Object.entries(clean)) {
        await t.test(`${state}, ${played ? 'played' : 'not played'}, ${name}`, async () => {
          const storage = join(root, `copy-${n++}`)
          cpSync(original, storage, { recursive: true })
          await prepare?.(storage)
          // The restart puts the play into the saved record of cached files.
          for (const last of [false, true]) {
            const node = await open(storage, extra)
            try {
              if (played) await play(node)
              if (!last) continue
              await run(node)
              const core = await node.blobCore(op.blobs)
              assert.equal(await core.count(0, core.length), BLOCKS, 'the whole film stays')
            } finally {
              await node.close()
            }
          }
        })
      }
    }
  }
})
