import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import * as catalogCacheMod from '../src/node/catalog-cache.js'
import * as localDbMod from '../src/node/local-db.js'

const HEX_D = 'd'.repeat(64)
const VIEW_KEY = 'e'.repeat(64)

test('catalog-cache: listings of an unchanged primary view do not rewrite the snapshot', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-primary-save-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cs = new CoreStorage(join(dir, 'corestore'), { columnFamilies: [localDbMod.LOCAL_DB_CF] })
  const store = new Corestore(cs, { suspend: true })
  await store.ready()
  const localDb = localDbMod.createLocalDb(
    { storage: { coreStorage: cs, store }, life: { closing: false, suspended: false } },
    { walPinIntervalMs: 0 }
  )
  await localDb.ready()
  t.after(async () => {
    await localDb.close().catch(() => {})
    await store.close().catch(() => {})
  })

  let primaryWrites = 0
  let failNext = false
  const trackedDb = {
    ...localDb,
    async batch(ops) {
      if (failNext) {
        failNext = false
        throw new Error('disk full')
      }
      primaryWrites += ops.filter((o) => o.type === 'put' && o.key === 'catalog/primary').length
      return localDb.batch(ops)
    }
  }
  const entry = (n) => ({
    sub: `imdb:tt${n}/w/b:0`,
    entry: { type: 'announce', id: `imdb:tt${n}`, title: `Film ${n}` }
  })
  const primaryCache = { entries: [entry(1)], byId: new Map(), bySub: new Map(), discovered: [] }
  const ctx = {
    localDb: trackedDb,
    identity: {
      isVaultConfigured: () => false,
      isVaultLocked: () => false,
      onVaultLock: () => () => {},
      onVaultUnlock: () => () => {},
      onVaultSetup: () => () => {}
    },
    channel: { primaryKey: HEX_D, primaryCache, markHasEntries: () => {}, bumpView: () => {} },
    replication: { registerKey: () => {} },
    life: { closing: false },
    update: () => {}
  }
  const cache = catalogCacheMod.createCatalogCache(ctx, {
    storage: dir,
    extraSources: new Map(),
    registerCachedKeys: () => {}
  })
  await cache.ready()
  t.after(() => cache.close().catch(() => {}))

  // The head signature refreshPrimaryCache passes: `viewKey:length:fork:entryCount`.
  cache.scheduleSave('primary', `${VIEW_KEY}:5:0:1`)
  await cache.flush()
  assert.equal(primaryWrites, 1, 'first listing writes the snapshot')

  cache.scheduleSave('primary', `${VIEW_KEY}:5:0:1`)
  await cache.flush()
  cache.scheduleSave('primary', `${VIEW_KEY}:5:0:1`)
  await cache.flush()
  assert.equal(primaryWrites, 1, 'two listings of the same view head write nothing')

  primaryCache.entries.push(entry(2))
  cache.scheduleSave('primary', `${VIEW_KEY}:6:0:2`)
  await cache.flush()
  assert.equal(primaryWrites, 2, 'a listing after an append writes once')

  cache.scheduleSave('primary', null)
  await cache.flush()
  assert.equal(primaryWrites, 3, 'an unknown head always writes')

  failNext = true
  cache.scheduleSave('primary', `${VIEW_KEY}:7:0:2`)
  await cache.flush()
  cache.scheduleSave('primary', `${VIEW_KEY}:7:0:2`)
  await cache.flush()
  assert.equal(primaryWrites, 4, 'a failed write is retried by the next unchanged listing')
})
