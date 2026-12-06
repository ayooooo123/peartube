import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('resolveStartStorageDir keeps active candidate store and honours explicit external override', async () => {
  const helpers = await import('../worklet/helpers.js')
  assert.equal(typeof helpers.resolveStartStorageDir, 'function')

  const base = mkdtempSync(join(tmpdir(), 'pt-worklet-storage-'))
  try {
    const trackersDir = join(base, 'trackers')
    const externalDir = join(base, 'external-peer-seed')
    mkdirSync(join(trackersDir, 'channels-v2', 'corestore'), { recursive: true })
    mkdirSync(externalDir, { recursive: true })

    const opts = { storage: join(trackersDir, 'a'.repeat(64)) }

    // Post-link reopen with keepCurrentStorage=true must stay on the active store where seed was committed.
    const kept = helpers.resolveStartStorageDir({
      opts,
      trackersDir,
      defaultFolder: 'channels-v2',
      keepCurrentStorage: true,
      currentStorageDir: externalDir
    })
    assert.equal(kept, externalDir)

    // Explicit legacy external storageDir overrides trackers/<channel> lookup.
    const explicit = helpers.resolveStartStorageDir({
      opts,
      trackersDir,
      defaultFolder: 'channels-v2',
      explicitStorageDir: externalDir
    })
    assert.equal(explicit, externalDir)

    // Default behaviour falls back to resolveSingleStore (channels-v2).
    const fallback = helpers.resolveStartStorageDir({
      opts,
      trackersDir,
      defaultFolder: 'channels-v2'
    })
    assert.equal(fallback, join(trackersDir, 'channels-v2'))
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('scheduleLegacyMigrate suppresses 1.5s auto-migration when skipAutoMigrate is true', async () => {
  const helpers = await import('../worklet/helpers.js')
  assert.equal(typeof helpers.scheduleLegacyMigrate, 'function')

  const base = mkdtempSync(join(tmpdir(), 'pt-worklet-migrate-'))
  try {
    const trackersDir = join(base, 'trackers')
    const primaryDir = join(trackersDir, 'channels-v2')
    const activeDir = join(base, 'external-peer-seed')
    mkdirSync(join(primaryDir, 'corestore'), { recursive: true })
    mkdirSync(activeDir, { recursive: true })

    const fakeNode = {
      closing: false,
      vaultStatus: () => ({ locked: false }),
      migrateLocalLibrary: async () => ({ migrated: 0 })
    }

    const suppressed = helpers.scheduleLegacyMigrate({
      skipAutoMigrate: true,
      opts: { tracker: 'a'.repeat(64) },
      getNode: () => fakeNode,
      runningNode: fakeNode,
      storageDir: activeDir,
      trackersDir,
      defaultFolder: 'channels-v2'
    })
    assert.equal(suppressed, false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
