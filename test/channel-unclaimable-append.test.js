import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'

const dirs = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-unclaimable-'))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

test('a write to a channel the device can neither write nor claim fails once no grant arrives', async (t) => {
  const owner = await createNode({ storage: tmp(), bootstrap: [] })
  const channel = owner.status().channel
  await owner.close()

  // Another identity follows that channel as its own, as a phone whose seed no longer matches the account.
  const node = await createNode({
    storage: tmp(),
    bootstrap: [],
    tracker: channel,
    unadmittedWriteMs: 500
  })
  t.after(() => node.close())
  assert.equal(node.status().writable, false)

  const op = { type: 'announce', id: 'yt:unclaimable01:s01e01', title: 'Unclaimable' }
  const outcome = await Promise.race([
    node.append(op).then(
      () => 'landed',
      (err) => err
    ),
    new Promise((resolve) => setTimeout(resolve, 3_000, 'still waiting'))
  ])
  assert.equal(
    outcome?.code,
    'CHANNEL_NOT_WRITABLE',
    `the write ended as: ${outcome?.message ?? outcome}`
  )
})
