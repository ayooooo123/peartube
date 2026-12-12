import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { createNode } from '../src/index.js'
import { createCatalogCache } from '../src/node/catalog-cache.js'
import { makeApply } from '../src/apply.js'
import { encryptAccountValue, makeAccountApply } from '../src/account-apply.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'

const HEX_A = 'a'.repeat(64)
const HEX_B = 'b'.repeat(64)
const HEX_D = 'd'.repeat(64)
const HEX_1 = '1'.repeat(64)
const HEX_2 = '2'.repeat(64)
const HEX_3 = '3'.repeat(64)

function makeTmpDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeAnnounce(id, title, blobs = HEX_B) {
  return {
    type: 'announce',
    id,
    title,
    size: 16384,
    sha256: HEX_A,
    blobs,
    blob: { blockOffset: 0, blockLength: 4, byteOffset: 0, byteLength: 16384 }
  }
}

test('offline boot imports legacy projections once without altering their media', async (t) => {
  const dir = makeTmpDir('pt-legacy-boot-', t)
  const legacy = {
    entries: [['imdb:tt0000099/w/b:0', makeAnnounce('imdb:tt0000099', 'Legacy Migrated')]],
    discovered: []
  }
  const seedLegacy = () =>
    writeFileSync(
      join(dir, 'catalog-cache.json'),
      JSON.stringify({ version: 1, channels: { [HEX_1]: legacy } })
    )
  seedLegacy()
  const current = {
    ...legacy,
    entries: [['imdb:tt0000099/w/b:0', makeAnnounce('imdb:tt0000099', 'Current')]]
  }
  const options = { storage: dir, bootstrap: [], streamServer: false }
  const node = await createNode(options)
  try {
    const stored = await node.localDb?.get('catalog/ch/' + HEX_1)
    assert.deepEqual(
      stored && JSON.parse(b4a.toString(stored)),
      legacy,
      'cold boot persisted the actual channel projection'
    )
    await node.localDb.put('catalog/ch/' + HEX_1, JSON.stringify(current))
  } finally {
    await node.close()
  }
  seedLegacy()
  const updated = await createNode(options)
  try {
    const row = await updated.localDb.get('catalog/ch/' + HEX_1)
    assert.deepEqual(
      JSON.parse(b4a.toString(row)),
      current,
      'legacy file cannot replace a newer projection'
    )
    await updated.localDb.del('catalog/ch/' + HEX_1)
  } finally {
    await updated.close()
  }
  seedLegacy()
  const reopened = await createNode(options)
  try {
    assert.equal(
      await reopened.localDb.get('catalog/ch/' + HEX_1),
      null,
      'legacy file cannot resurrect the last deleted channel'
    )
  } finally {
    await reopened.close()
  }

  const { createLocalDb, LOCAL_DB_CF } = await import('../src/node/local-db.js')
  const { dryRunAccountOp, dryRunChannelOp } = await import('../src/node/dry-run.js')
  const { createDebouncedLock, createRuntimeGuards, createSyncLimiter, withPermits, yieldIfBusy } =
    await import('../src/node/runtime-guards.js')

  await t.test(
    'local-db: CF CRUD, atomic batch, scanPrefix, WAL-pin flush, and zero disturbance to existing Hypercores',
    async (t) => {
      const dir = makeTmpDir('pt-wave-a-localdb-', t)
      const csDir = join(dir, 'corestore')

      // Phase 1: create a legacy CoreStorage WITHOUT peartube/local-db and write media core blocks.
      const legacyCs = new CoreStorage(csDir)
      const legacyStore = new Corestore(legacyCs, { suspend: true })
      await legacyStore.ready()
      const existingCore = legacyStore.get({ name: 'owned-media-slot' })
      await existingCore.ready()
      const payload0 = b4a.from('existing-relay-media-block-0')
      const payload1 = b4a.from('existing-relay-media-block-1')
      await existingCore.append([payload0, payload1])
      const mediaKey = existingCore.key
      await existingCore.close()
      await legacyStore.close()

      // Phase 2: reopen the same RocksDB instance with peartube/local-db mounted.
      const cs = new CoreStorage(csDir, { columnFamilies: [LOCAL_DB_CF] })
      const store = new Corestore(cs, { suspend: true })
      await store.ready()
      const ctx = {
        storage: { coreStorage: cs, store },
        life: { closing: false, suspended: false }
      }
      const localDb = createLocalDb(ctx, { walPinIntervalMs: 15_000 })
      await localDb.ready()
      t.after(async () => {
        await localDb.close().catch(() => {})
        await store.close().catch(() => {})
      })

      // Basic put/get/del round-trip.
      await localDb.put('alpha/1', 'hello')
      assert.equal(b4a.toString(await localDb.get('alpha/1')), 'hello')
      await localDb.del('alpha/1')
      assert.equal(await localDb.get('alpha/1'), null)

      // Atomic batch + strict prefix scan boundary.
      await localDb.batch([
        { type: 'put', key: 'catalog/ch/001', value: '{"n":1}' },
        { type: 'put', key: 'catalog/ch/002', value: '{"n":2}' },
        { type: 'put', key: 'catalog/primary', value: '{"n":0}' },
        { type: 'put', key: 'other/key', value: 'outside' }
      ])
      const chRows = await localDb.scanPrefix('catalog/ch/')
      assert.deepEqual(
        chRows.map((r) => [r.key, b4a.toString(r.value)]),
        [
          ['catalog/ch/001', '{"n":1}'],
          ['catalog/ch/002', '{"n":2}']
        ]
      )

      await localDb.batch([
        { type: 'del', key: 'catalog/ch/001' },
        { type: 'put', key: 'catalog/ch/003', value: '{"n":3}' }
      ])
      assert.equal(await localDb.get('catalog/ch/001'), null)
      assert.equal(b4a.toString(await localDb.get('catalog/ch/003')), '{"n":3}')

      // Force a Corestore CF flush after local-db writes so current WAL advances while local-db pins an older log.
      await cs.db.flush()
      const minBefore = Number(await cs.rocks.getProperty('rocksdb.min-log-number-to-keep'))
      const walBefore = (await cs.rocks.currentWalFile()).number
      assert.notEqual(
        minBefore,
        walBefore,
        'local-db memtable pins an older WAL file before checkWalPin'
      )
      const flushed = await localDb.checkWalPin()
      assert.equal(flushed, true, 'checkWalPin flushes local-db CF when min-log != current WAL')
      const minAfter = Number(await cs.rocks.getProperty('rocksdb.min-log-number-to-keep'))
      assert.ok(minAfter >= walBefore, 'WAL pin released after checkWalPin flush')

      await localDb.suspend()
      assert.equal(await localDb.checkWalPin(), false, 'checkWalPin is a noop while suspended')
      localDb.resume()
      await localDb.flush()

      // Verify existing Hypercore data is 100% readable and untouched after CF writes & flushes.
      const reopenedCore = store.get({ key: mediaKey })
      await reopenedCore.ready()
      assert.equal(reopenedCore.length, 2)
      assert.ok(b4a.equals(await reopenedCore.get(0), payload0))
      assert.ok(b4a.equals(await reopenedCore.get(1), payload1))
      await reopenedCore.close()

      await localDb.close()
      assert.equal(localDb.closed, true)
      assert.equal(await localDb.get('catalog/ch/002'), null, 'closed localDb returns null cleanly')
    }
  )

  await t.test(
    'catalog-cache: incremental per-channel CF writes only dirty keys and migrates legacy catalog-cache.json',
    async (t) => {
      const dir = makeTmpDir('pt-wave-a-catcache-', t)
      const cs = new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
      const store = new Corestore(cs, { suspend: true })
      await store.ready()

      const realLocalDb = createLocalDb(
        { storage: { coreStorage: cs, store }, life: { closing: false, suspended: false } },
        { walPinIntervalMs: 0 }
      )
      await realLocalDb.ready()

      const batchLog = []
      const trackedLocalDb = {
        ...realLocalDb,
        async batch(ops) {
          batchLog.push(ops.map((o) => ({ type: o.type, key: o.key })))
          return realLocalDb.batch(ops)
        }
      }

      t.after(async () => {
        await realLocalDb.close().catch(() => {})
        await store.close().catch(() => {})
      })

      const makeSource = (key, id, title) => ({
        key,
        hydrated: true,
        syncedAt: 1700000000000,
        viewKey: key,
        viewVersion: 2,
        viewFork: 0,
        entries: [{ sub: `${id}/w/b:0`, entry: makeAnnounce(id, title) }],
        byId: new Map(),
        bySub: new Map(),
        discovered: []
      })

      const extraSources = new Map([
        [HEX_1, makeSource(HEX_1, 'imdb:tt0000001', 'Channel 1 Film')],
        [HEX_2, makeSource(HEX_2, 'imdb:tt0000002', 'Channel 2 Film')],
        [HEX_3, makeSource(HEX_3, 'imdb:tt0000003', 'Channel 3 Film')]
      ])

      const primaryCache = { entries: [], byId: new Map(), bySub: new Map(), discovered: [] }
      const ctx = {
        localDb: trackedLocalDb,
        identity: {
          isVaultConfigured: () => false,
          isVaultLocked: () => false,
          onVaultLock: () => () => {},
          onVaultUnlock: () => () => {},
          onVaultSetup: () => () => {}
        },
        channel: {
          primaryKey: HEX_D,
          primaryCache,
          markHasEntries: () => {},
          bumpView: () => {}
        },
        replication: { registerKey: () => {} },
        life: { closing: false },
        update: () => {}
      }

      const cache = createCatalogCache(ctx, {
        storage: dir,
        extraSources,
        registerCachedKeys: () => {}
      })
      await cache.ready()

      // Initial save marks all 3 channels dirty -> writes 3 keys.
      cache.scheduleSave(HEX_1)
      cache.scheduleSave(HEX_2)
      cache.scheduleSave(HEX_3)
      await cache.flush()
      assert.equal(batchLog.length, 1)
      assert.deepEqual(batchLog[0].map((o) => o.key).sort(), [
        `catalog/ch/${HEX_1}`,
        `catalog/ch/${HEX_2}`,
        `catalog/ch/${HEX_3}`
      ])

      // Clean flush does zero CF writes.
      await cache.flush()
      assert.equal(batchLog.length, 1, 'clean flush performs zero CF writes')

      // Modifying ONLY channel 2 writes ONLY 1 CF key!
      const ch2 = extraSources.get(HEX_2)
      ch2.viewVersion = 3
      ch2.entries.push({
        sub: 'imdb:tt0000022/w/b:0',
        entry: makeAnnounce('imdb:tt0000022', 'Channel 2 Sequel')
      })
      cache.scheduleSave(HEX_2)
      await cache.flush()
      assert.equal(batchLog.length, 2)
      assert.deepEqual(batchLog[1], [{ type: 'put', key: `catalog/ch/${HEX_2}` }])

      // Deleting channel 3 deletes ONLY channel 3's CF key!
      extraSources.delete(HEX_3)
      cache.deleteChannel(HEX_3)
      await cache.flush()
      assert.equal(batchLog.length, 3)
      assert.deepEqual(batchLog[2], [{ type: 'del', key: `catalog/ch/${HEX_3}` }])
      assert.equal(await realLocalDb.get(`catalog/ch/${HEX_3}`), null)
      assert.ok(await realLocalDb.get(`catalog/ch/${HEX_1}`), 'untouched channel 1 still persisted')

      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const originalBatch = trackedLocalDb.batch
      trackedLocalDb.batch = async (ops) => {
        entered.resolve()
        await release.promise
        await originalBatch(ops)
      }
      cache.scheduleSave(HEX_1)
      const pending = cache.flush()
      await entered.promise
      extraSources.delete(HEX_1)
      cache.deleteChannel(HEX_1)
      const closing = cache.close()
      release.resolve()
      await Promise.all([pending, closing])
      assert.equal(
        await realLocalDb.get('catalog/ch/' + HEX_1),
        null,
        'close drains the delete after the blocked put'
      )

      // Verify one-time migration from legacy catalog-cache.json on a fresh local-db.
      const migDir = makeTmpDir('pt-wave-a-catmig-', t)
      writeFileSync(
        join(migDir, 'catalog-cache.json'),
        JSON.stringify({
          version: 1,
          channels: {
            [HEX_1]: {
              syncedAt: 1700000000000,
              entries: [
                ['imdb:tt0000099/w/b:0', makeAnnounce('imdb:tt0000099', 'Legacy Migrated')]
              ],
              discovered: []
            }
          }
        }),
        { mode: 0o600 }
      )
      const migCs = new CoreStorage(join(migDir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
      const migStore = new Corestore(migCs, { suspend: true })
      await migStore.ready()
      const migLocalDb = createLocalDb(
        {
          storage: { coreStorage: migCs, store: migStore },
          life: { closing: false, suspended: false }
        },
        { walPinIntervalMs: 0 }
      )
      await migLocalDb.ready()
      t.after(async () => {
        await migLocalDb.close().catch(() => {})
        await migStore.close().catch(() => {})
      })
      const migCtx = { ...ctx, localDb: migLocalDb }
      const migCache = createCatalogCache(migCtx, {
        storage: migDir,
        extraSources: new Map(),
        registerCachedKeys: () => {}
      })
      await migCache.ready()
      const migSrc = {
        key: HEX_1,
        entries: [],
        byId: new Map(),
        bySub: new Map(),
        discovered: [],
        hydrated: false
      }
      assert.equal(
        migCache.hydrateSource(migSrc),
        true,
        'legacy catalog-cache.json hydrated on first boot'
      )
      assert.equal(migSrc.entries[0].entry.id, 'imdb:tt0000099')
      await migCache.close()
      assert.ok(
        await migLocalDb.get(`catalog/ch/${HEX_1}`),
        'migrated legacy catalog persisted into local-db CF on flush/close'
      )
      assert.equal(existsSync(join(migDir, 'catalog-cache.json')), true)
    }
  )

  await t.test(
    'dryRunChannelOp: rejects invalid, unauthorized, stale, and noop ops without growing writer core length',
    async (t) => {
      const dir = makeTmpDir('pt-wave-a-dry-ch-', t)
      const node = await createNode({ storage: dir, bootstrap: [], streamServer: false })
      t.after(async () => {
        await node.close().catch(() => {})
      })

      const chKey = node.status().channel
      const selfWriter = node.status().writer
      const strangerWriter = HEX_3

      // 1. Direct dryRunChannelOp checks.
      assert.deepEqual(await dryRunChannelOp(node.channel, { type: 'bogus' }, selfWriter), {
        ok: false,
        reason: 'invalid_op'
      })
      assert.deepEqual(
        await dryRunChannelOp(
          node.channel,
          makeAnnounce('imdb:tt1000001', 'Stranger'),
          strangerWriter
        ),
        { ok: false, reason: 'unauthorized' }
      )
      assert.deepEqual(
        await dryRunChannelOp(node.channel, { type: 'revoke', writer: selfWriter }, selfWriter),
        { ok: false, reason: 'cannot_revoke_self' }
      )
      assert.deepEqual(
        await dryRunChannelOp(node.channel, { type: 'remove', key: 'meta/owner' }, selfWriter),
        { ok: false, reason: 'protected_key' }
      )
      assert.deepEqual(
        await dryRunChannelOp(node.channel, { type: 'epoch', epoch: 1 }, selfWriter),
        {
          ok: false,
          reason: 'stale_epoch'
        }
      )
      assert.deepEqual(
        await dryRunChannelOp(
          node.channel,
          { type: 'remove', key: `imdb:tt9999999/${selfWriter}/${HEX_B}:0` },
          selfWriter
        ),
        { ok: true, changed: false }
      )

      // 2. End-to-end channel.append / channel.remove gating: rejected & noop ops MUST NOT grow writer core length.
      const lenBeforeInvalid = node.channel.local.length
      const badRes = await node.append({ type: 'epoch', epoch: 1 })
      assert.equal(badRes.skipped, true)
      assert.equal(badRes.ok, false)
      assert.equal(
        node.channel.local.length,
        lenBeforeInvalid,
        'stale epoch did not grow writer log'
      )

      await node.remove(`imdb:tt9999999/${selfWriter}/${HEX_B}:0`)
      assert.equal(
        node.channel.local.length,
        lenBeforeInvalid,
        'removing nonexistent key did not grow writer log'
      )

      // 3. Valid announce succeeds and grows writer core length, while identical duplicate announce is skipped as noop.
      const validOp = makeAnnounce('imdb:tt1000010', 'Valid Film')
      assert.deepEqual(await dryRunChannelOp(node.channel, validOp, selfWriter), {
        ok: true,
        changed: true
      })
      await node.append(validOp)
      const lenAfterValid = node.channel.local.length
      assert.ok(lenAfterValid > lenBeforeInvalid, 'valid announce grew writer log')

      assert.deepEqual(await dryRunChannelOp(node.channel, validOp, selfWriter), {
        ok: true,
        changed: false
      })
      const dupRes = await node.append(validOp)
      assert.equal(dupRes.skipped, true)
      assert.equal(
        node.channel.local.length,
        lenAfterValid,
        'duplicate identical announce did not grow writer log'
      )

      // 4. Granting a regular writer and verifying writer cannot remove owner's entry or grant others.
      await node.grantWriter(HEX_2, { role: 'writer', alias: 'Guest' })
      assert.deepEqual(
        await dryRunChannelOp(
          node.channel,
          { type: 'remove', key: `imdb:tt1000010/${selfWriter}/${HEX_B}:0` },
          HEX_2
        ),
        { ok: false, reason: 'unauthorized_remove' }
      )
      assert.deepEqual(
        await dryRunChannelOp(
          node.channel,
          { type: 'grant', writer: HEX_3, role: 'writer', alias: 'Nope' },
          HEX_2
        ),
        { ok: false, reason: 'owner_required' }
      )
      // Duplicate identical grant is detected as noop.
      assert.deepEqual(
        await dryRunChannelOp(
          node.channel,
          { type: 'grant', writer: HEX_2, role: 'writer', alias: 'Guest' },
          selfWriter
        ),
        { ok: true, changed: false }
      )
      assert.equal(chKey.length, 64)
    }
  )

  await t.test(
    'dryRunAccountOp: rejects unauthorized and stale rev/ts writes without growing writer core length',
    async (t) => {
      const dir = makeTmpDir('pt-wave-a-dry-acc-', t)
      const cs = new CoreStorage(join(dir, 'account-store'))
      const store = new Corestore(cs)
      await store.ready()

      const vault = deriveIdentityFromSeed('42'.repeat(32))
      let accHex = ''
      const bee = new Autobee(store.namespace('account'), null, {
        keyPair: vault.accountKeyPair,
        apply: makeAccountApply(() => accHex),
        optimistic: true
      })
      await bee.ready()
      accHex = b4a.toString(bee.key, 'hex')
      t.after(async () => {
        vault.zeroize()
        await bee.close().catch(() => {})
        await store.close().catch(() => {})
      })

      await bee.append(b4a.from(JSON.stringify({ type: 'init', owner: vault.ownerPublicKey })))
      await bee.updated()

      const founderHex = b4a.toString(bee.local.key, 'hex')
      const strangerHex = HEX_3

      const opRev2 = encryptAccountValue(vault.accountEncryptionKey, accHex, {
        logicalKey: 'watch:imdb:tt0133093',
        value: { positionMs: 5000 },
        rev: 2,
        ts: 2000
      })

      // Unauthorized stranger is rejected before append.
      assert.deepEqual(await dryRunAccountOp(bee, opRev2, strangerHex), {
        ok: false,
        reason: 'unauthorized'
      })
      assert.deepEqual(await dryRunAccountOp(bee, { type: 'invalid' }, founderHex), {
        ok: false,
        reason: 'invalid_op'
      })

      // Valid first set at rev=2, ts=2000 is accepted and appended.
      assert.deepEqual(await dryRunAccountOp(bee, opRev2, founderHex), { ok: true, changed: true })
      await bee.append(b4a.from(JSON.stringify(opRev2)))
      await bee.updated()
      const lenAfterRev2 = bee.local.length

      // Stale rev=1 is rejected without growing writer length.
      const opStaleRev = encryptAccountValue(vault.accountEncryptionKey, accHex, {
        logicalKey: 'watch:imdb:tt0133093',
        value: { positionMs: 1000 },
        rev: 1,
        ts: 9999
      })
      assert.deepEqual(await dryRunAccountOp(bee, opStaleRev, founderHex), {
        ok: false,
        reason: 'stale_rev'
      })

      // Same rev=2 with older ts=1000 is rejected as stale_ts.
      const opStaleTs = encryptAccountValue(vault.accountEncryptionKey, accHex, {
        logicalKey: 'watch:imdb:tt0133093',
        value: { positionMs: 1000 },
        rev: 2,
        ts: 1000
      })
      assert.deepEqual(await dryRunAccountOp(bee, opStaleTs, founderHex), {
        ok: false,
        reason: 'stale_ts'
      })

      // Same rev=2, same ts=2000, same writer is rejected as stale_writer.
      assert.deepEqual(await dryRunAccountOp(bee, opRev2, founderHex), {
        ok: false,
        reason: 'stale_writer'
      })
      assert.equal(bee.local.length, lenAfterRev2, 'dry-run checks never mutate writer core length')

      // Newer rev=3 is accepted.
      const opRev3 = encryptAccountValue(vault.accountEncryptionKey, accHex, {
        logicalKey: 'watch:imdb:tt0133093',
        value: { positionMs: 9000 },
        rev: 3,
        ts: 2500
      })
      assert.deepEqual(await dryRunAccountOp(bee, opRev3, founderHex), { ok: true, changed: true })
    }
  )

  await t.test(
    'runtime-guards: TaskBackoff, ReadyGuard, debounced ScopeLock, Promaphore, and node.close() cleanup',
    async (t) => {
      // 1. ScopeLock({ debounce: true }) coalesces a burst of concurrent triggers.
      const lock = createDebouncedLock()
      let runs = 0
      let releaseFirst
      const firstGate = new Promise((resolve) => {
        releaseFirst = resolve
      })
      const burst = Array.from({ length: 8 }, (_, idx) =>
        (async () => {
          const ok = await lock.lock()
          if (!ok) return
          try {
            runs++
            if (idx === 0) await firstGate
          } finally {
            lock.unlock()
          }
        })()
      )
      await new Promise((r) => setTimeout(r, 15))
      releaseFirst()
      await Promise.all(burst)
      assert.equal(
        runs,
        2,
        'debounced ScopeLock coalesces 8 concurrent triggers into active + 1 trailing run'
      )
      lock.destroy()

      // 2. Promaphore bounds concurrent work strictly to the configured limit.
      const sem = createSyncLimiter(2)
      let inFlight = 0
      let peak = 0
      await Promise.all(
        Array.from({ length: 8 }, () =>
          withPermits(sem, async () => {
            inFlight++
            peak = Math.max(peak, inFlight)
            await new Promise((r) => setTimeout(r, 15))
            inFlight--
          })
        )
      )
      assert.equal(peak, 2, 'Promaphore bounded concurrency strictly to 2')
      sem.destroy()
      assert.equal(
        await withPermits(sem, async () => 'never'),
        undefined,
        'destroyed Promaphore refuses new permits cleanly'
      )

      // 3. ReadyGuard & TaskBackoff cleanup on createRuntimeGuards().destroy().
      const guards = createRuntimeGuards({ maxDelay: 100, syncConcurrency: 2 })
      assert.equal(guards.offlineBoot.enter(), true)
      guards.offlineBoot.exit()
      await guards.offlineBoot.ready()
      // Leave onlineBoot unopened; destroy() must reject explicit awaiters cleanly without unhandled rejection.
      const pendingOnline = guards.onlineBoot.ready()
      guards.destroy(new Error('teardown'))
      await assert.rejects(() => pendingOnline, /teardown/)
      assert.equal(guards.backoff.destroyed, true)
      await yieldIfBusy(guards.backoff)

      // 4. Full createNode() wires offlineBoot, onlineBoot, localDb, backoff, and cleans them up on close().
      const dir = makeTmpDir('pt-wave-a-node-', t)
      const node = await createNode({ storage: dir, bootstrap: [], streamServer: false })
      t.after(async () => {
        if (!node.closing) await node.close().catch(() => {})
      })

      await node.offlineReady()
      await node.onlineReady()
      await node.localDb.put('runtime/check', 'ok')
      assert.equal(b4a.toString(await node.localDb.get('runtime/check')), 'ok')

      await node.suspend()
      await node.resume()
      assert.equal(b4a.toString(await node.localDb.get('runtime/check')), 'ok')

      await node.close()
      assert.equal(node.localDb.closed, true, 'node.close() closes localDb CF session cleanly')
      assert.equal(node.backoff.destroyed, true, 'node.close() destroys shared TaskBackoff cleanly')
    }
  )

  await t.test(
    'makeApply helper sanity: direct dryRunChannelOp matches apply.js on standalone Autobee',
    async (t) => {
      const dir = makeTmpDir('pt-wave-a-standalone-', t)
      const cs = new CoreStorage(join(dir, 'cs'))
      const store = new Corestore(cs)
      await store.ready()
      let chHex = ''
      const bee = new Autobee(store.namespace('ch'), null, {
        apply: makeApply(() => chHex),
        optimistic: true
      })
      await bee.ready()
      chHex = b4a.toString(bee.key, 'hex')
      t.after(async () => {
        await bee.close().catch(() => {})
        await store.close().catch(() => {})
      })
      const initOp = { type: 'init', epoch: 1 }
      assert.deepEqual(await dryRunChannelOp(bee, initOp, chHex), { ok: true, changed: true })
      await bee.append(b4a.from(JSON.stringify(initOp)))
      await bee.updated()
      assert.deepEqual(await dryRunChannelOp(bee, initOp, chHex), { ok: true, changed: false })
    }
  )

  await t.test(
    'source rotation never exceeds permits and stops dispatching during suspension',
    async () => {
      const { runSourceRotationPass } = await import('../src/node/sources-view.js')
      const syncLimiter = createSyncLimiter(2)
      const extraSources = new Map(Array.from({ length: 6 }, (_, key) => [key, { key, bee: {} }]))
      const ctx = { life: { closing: false, suspended: false }, channel: { viewEpoch: () => 0 } }
      const gate = Promise.withResolvers()
      const active = Promise.withResolvers()
      let inFlight = 0,
        peak = 0,
        started = 0
      const refreshSourceCache = async () => {
        started++
        peak = Math.max(peak, ++inFlight)
        if (inFlight === 2) active.resolve()
        await gate.promise
        inFlight--
      }
      const pass = runSourceRotationPass({
        ctx,
        extraSources,
        activeSourceCap: 6,
        syncLimiter,
        refreshSourceCache
      })
      await active.promise
      ctx.life.suspended = true
      gate.resolve()
      await pass
      assert.equal(peak, 2)
      assert.equal(started, 2)
      syncLimiter.destroy()
    }
  )
})
