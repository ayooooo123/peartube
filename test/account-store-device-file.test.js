import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

test('a stale account store device file does not stop the node, and the account data stays', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-account-device-file-'))
  dirs.push(storage)
  const key = 'imdb:tt0133093'
  let node = await createNode({ storage, bootstrap: [], mnemonic: PHRASE, found: true })
  t.after(() => node?.close())
  const entry = {
    key,
    id: key,
    positionMs: 10_000,
    durationMs: 600_000,
    updatedAt: 1_700_000_000_000
  }
  await node.accountPut(`watch:${key}`, entry)
  await node.close()

  // The device file now names another inode than its own, as on a phone whose app data was rewritten.
  const file = join(storage, 'account-store', 'CORESTORE')
  const text = readFileSync(file, 'utf8')
  const stale = text.replace(
    /^device\/inode=(\d+)$/m,
    (_, ino) => `device/inode=${Number(ino) + 1}`
  )
  assert.notEqual(stale, text, 'the fixture changes the recorded inode')
  writeFileSync(file, stale)

  let failure = null
  node = await createNode({ storage, bootstrap: [] }).catch((err) => {
    failure = err
    return null
  })
  assert.equal(failure?.message, undefined, 'the node starts')
  const state = await node.accountState()
  assert.equal(state.watchHistory[key]?.positionMs, 10_000, 'the saved progress is still there')
})
