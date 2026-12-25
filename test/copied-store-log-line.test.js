import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diagnosticsReport } from '../src/diagnostics.js'
import { openCorestore } from '../src/node/corestore-open.js'

const LINE =
  'This storage folder was copied or restored. Two copies that both run damage the channel. Run only one.'

test('a copied storage folder logs one plain warning; a restart and a renamed folder do not', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-copied-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // A relay writes the engine's log to its console.
  const warn = t.mock.method(console, 'warn', () => {})
  const openOnce = async (name) => {
    warn.mock.resetCalls()
    const { store } = await openCorestore(join(root, name))
    await store.close()
    return warn.mock.calls.map((call) => call.arguments)
  }

  assert.deepEqual(await openOnce('first'), [], 'a new folder')
  assert.deepEqual(await openOnce('first'), [], 'a restart')
  renameSync(join(root, 'first'), join(root, 'renamed'))
  assert.deepEqual(await openOnce('renamed'), [], 'a renamed folder')

  cpSync(join(root, 'renamed'), join(root, 'copy'), { recursive: true })
  assert.deepEqual(await openOnce('copy'), [[LINE]], 'a copied folder')
  assert.ok(JSON.stringify(diagnosticsReport()).includes(LINE), 'the app diagnostics have the line')
  assert.deepEqual(await openOnce('copy'), [], 'the next start of the copy')
})
