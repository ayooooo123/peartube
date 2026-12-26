// The start that won the directory and then paused, measured on one cleanup path. Exclusive creation proves who
// created the directory; it does not prove who owns the ledger, so a second opener that saves a copy and then loses
// its list leaves the ledger unknown while the exclusive-creation evidence still reads fresh. Nothing may be deleted
// on that evidence alone. It lives beside the probe because the probe is at its line budget, not because it is
// optional: the row it produces is one of the two the third measurement reported as still losing.
import { rmSync } from 'node:fs'
import { join } from 'node:path'

export async function measureMkdirWinner(deps, { fixture, path }) {
  const { createNode, until, blocks, folder, LIST, BACKUP } = deps
  const storage = join(folder('winner'), 'store')
  const winner = await createNode({
    storage,
    bootstrap: [],
    worklet: true,
    sources: fixture.sources
  })
  let saved = 0
  let error = null
  try {
    const second = await createNode({
      storage,
      bootstrap: [],
      worklet: true,
      sources: fixture.sources
    })
    try {
      const hit = await until(
        async () => (await second.search('imdb:tt9000001'))[0],
        'imdb:tt9000001'
      )
      const op = await second.findEntry(hit.key)
      const core = await second.blobCore(op.blobs)
      await core.download({ start: 0, end: op.blob.blockLength }).done()
      await second.keepCopy(op.blobs)
      await second.append(op)
    } finally {
      await second.close().catch(() => {})
    }
    rmSync(join(storage, LIST), { force: true })
    rmSync(join(storage, BACKUP), { force: true })
    try {
      await path(winner)
    } catch (err) {
      error = err?.message || String(err)
    }
    saved = await blocks(winner, fixture.saved)
  } finally {
    await winner.close().catch(() => {})
  }
  // This store is new, so it holds no streamed film of its own: the control is that there is none to reclaim.
  return { saved, controlBefore: 0, control: null, error }
}
