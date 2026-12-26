import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('resolveStartStorageDir always uses the single fixed store or explicit override', async () => {
  const helpers = await import('../worklet/helpers.js')
  assert.equal(typeof helpers.resolveStartStorageDir, 'function')

  const base = mkdtempSync(join(tmpdir(), 'pt-worklet-storage-'))
  try {
    const nodeDir = join(base, 'node')
    const externalDir = join(base, 'external-peer-seed')
    mkdirSync(nodeDir, { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    const opts = { storage: nodeDir }

    // Post-link reopen with keepCurrentStorage=true stays on the active store.
    const kept = helpers.resolveStartStorageDir({
      opts,
      keepCurrentStorage: true,
      currentStorageDir: externalDir
    })
    assert.equal(kept, externalDir)

    // Explicit storageDir overrides opts.storage.
    const explicit = helpers.resolveStartStorageDir({
      opts,
      explicitStorageDir: externalDir
    })
    assert.equal(explicit, externalDir)

    // keepCurrentStorage=true fails explicitly when no active storage directory exists.
    assert.throws(
      () =>
        helpers.resolveStartStorageDir({
          opts,
          keepCurrentStorage: true,
          currentStorageDir: null
        }),
      /No active storage directory to reopen/
    )

    // Default behaviour always returns opts.storage without legacy folder probing.
    const fallback = helpers.resolveStartStorageDir({ opts })
    assert.equal(fallback, nodeDir)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
