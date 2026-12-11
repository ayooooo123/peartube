import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const SIZE = 600 * 1024

test('Delete Copies keeps staged files when catalog entries or local blocks are missing', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-staged-copies-'))
  const staging = join(storage, 'staging')
  const file = (name) => join(staging, name)
  mkdirSync(staging)
  for (const name of ['whole.mp4', 'partial.mp4', 'gone.mp4', 'changed.mp4']) {
    writeFileSync(file(name), randomBytes(SIZE))
  }
  const changed = file('changed.mp4')
  const stamp = new Date('2000-01-01T00:00:00Z')
  utimesSync(changed, stamp, stamp)
  const node = await createNode({ storage, bootstrap: [] })
  t.after(async () => {
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
  try {
    assert.equal(typeof mirror.stagedCopies, 'function')
    const entries = await node.search()
    assert.equal(entries.length, 4, 'startup imports the four files')
    const entry = (title) => entries.find((e) => e.title === title)
    await node.remove(entry('gone').key)
    const partial = await node.findEntry(entry('partial').key)
    const core = await node.blobCore(partial.blobs)
    await core.clear(partial.blob.blockOffset)
    assert.equal(await core.has(partial.blob.blockOffset), false)
    assert.ok((await node.search()).some((e) => e.key === entry('partial').key && e.local))

    const before = await mirror.stagedCopies()
    assert.equal(before.files, 4)
    assert.equal(before.copyBytes, SIZE * 2)
    assert.ok(existsSync(file('whole.mp4')), 'inspection does not delete files')

    // Same size and millisecond mtime as the ledger; the digest must still match before deletion.
    writeFileSync(changed, randomBytes(SIZE))
    utimesSync(changed, stamp, stamp)
    assert.equal((await mirror.stagedCopies()).copyBytes, SIZE * 2)

    const after = await mirror.stagedCopies({ drop: true })
    assert.equal(after.droppedBytes, SIZE)
    assert.equal(existsSync(file('whole.mp4')), false)
    for (const name of ['partial.mp4', 'gone.mp4', 'changed.mp4']) {
      assert.ok(existsSync(file(name)), `keeps ${name}`)
    }
    assert.ok((await node.search()).some((e) => e.key === entry('whole').key && e.local))
  } finally {
    await mirror.close()
  }
})
