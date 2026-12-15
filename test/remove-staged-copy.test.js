// The apps' remove (worklet `remove`, used by Android's "Remove from channel") deletes the copy this device staged
// for the item. Before, the copy stayed on disk with no library row, and Delete Copies could never reclaim it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const SIZE = 600 * 1024

test('remove deletes the staged copy of the removed item and keeps the others', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-remove-staged-'))
  const staging = join(storage, 'staging')
  mkdirSync(staging)
  for (const name of ['gone.mp4', 'kept.mp4']) writeFileSync(join(staging, name), randomBytes(SIZE))
  const node = await createNode({ storage, bootstrap: [] })
  const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
  t.after(async () => {
    await mirror.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  let updates = 0
  const methods = createNodeMethods({
    current: async () => node,
    send: () => {},
    update: () => updates++,
    withDownload: (x) => x,
    getPeerApi: () => ({ storage, state: { mirror } }),
    ensureCast: async () => null,
    castOnLan: async () => null,
    getStorageContext: () => ({})
  })

  const entries = await node.search()
  const gone = entries.find((e) => e.title === 'gone')
  assert.ok(gone, 'startup imports the staged file')
  assert.equal((await mirror.stagedCopies()).files, 2)

  assert.deepEqual(await methods.remove({ key: gone.key }), { removed: true, key: gone.key })

  assert.equal(existsSync(join(staging, 'gone.mp4')), false, 'the removed staged copy is deleted')
  assert.ok(existsSync(join(staging, 'kept.mp4')), 'the other staged copy stays')
  assert.equal(
    (await node.search()).some((e) => e.title === 'gone'),
    false,
    'the item left the library'
  )
  assert.equal(
    (await mirror.stagedCopies()).files,
    1,
    'no staged copy is left without its library row'
  )
  assert.ok(updates > 0, 'the app is told to refresh')
})
