// The start that won the directory and then paused, measured on one cleanup path. Exclusive creation proves who
// created the directory; it does not prove who owns the ledger, so a second opener that saves a copy and then loses
// its list leaves the ledger unknown while the exclusive-creation evidence still reads fresh. Nothing may be deleted
// on that evidence alone. It lives beside the probe because the probe is at its line budget, not because it is
// optional: the row it produces is one of the two the third measurement reported as still losing.
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export async function measureMkdirWinner(deps, { fixture, path }) {
  const { createNode, blocks, folder, LIST, BACKUP } = deps
  const storage = join(folder('winner'), 'store')
  mkdirSync(storage)
  // Pause before opening Corestore. The already closed fixture models the intervening writer.
  cpSync(fixture.original, storage, { recursive: true })
  rmSync(join(storage, LIST))
  rmSync(join(storage, BACKUP), { force: true })
  const winner = await createNode({
    storage,
    bootstrap: [],
    worklet: true,
    sources: fixture.sources
  })
  let saved = 0
  let control
  let error = null
  try {
    try {
      await path(winner)
    } catch (err) {
      error = err?.message || String(err)
    }
    saved = await blocks(winner, fixture.saved)
    control = await blocks(winner, fixture.streamed)
  } finally {
    await winner.close().catch(() => {})
  }
  return { saved, controlBefore: fixture.streamedBlocks, control, error }
}
