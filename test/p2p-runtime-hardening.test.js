import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import storageKeys from 'hypercore-storage/lib/keys.js'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createNetwork } from '../src/node/network.js'
import { createStorage } from '../src/node/storage.js'
import { openCorestore } from '../src/node/corestore-open.js'
import { createBlobRangeServer } from '../src/blob-server.js'
// Dynamic imports: on a base without these modules, the tests fail by assertion instead of at load.
const { loadDhtNodes, saveDhtNodes } = await import('../src/node/dht-cache.js').catch(() => ({}))
const { attachCoreAnomalyWatch } = await import('../src/node/core-watch.js').catch(() => ({}))
const { createLifecycle } = await import('../src/node/lifecycle.js').catch(() => ({}))

const require = createRequire(import.meta.url)

function makeTmpDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('dht-cache: round-trip, validation of malformed entries, 64-entry cap, and missing/corrupt fallback', (t) => {
  assert.equal(typeof loadDhtNodes, 'function', 'dht-cache exports loadDhtNodes')
  assert.equal(typeof saveDhtNodes, 'function', 'dht-cache exports saveDhtNodes')
  const dir = makeTmpDir('pt-dht-cache-', t)

  assert.deepEqual(loadDhtNodes(dir), [], 'missing cache file returns []')
  assert.deepEqual(loadDhtNodes(''), [], 'empty storageDir returns []')

  writeFileSync(join(dir, 'dht-nodes.json'), '{not-valid-json')
  assert.deepEqual(loadDhtNodes(dir), [], 'corrupt JSON returns []')

  writeFileSync(join(dir, 'dht-nodes.json'), JSON.stringify({ host: '1.2.3.4', port: 49737 }))
  assert.deepEqual(loadDhtNodes(dir), [], 'non-array JSON returns []')

  const mixed = [
    null,
    '1.2.3.4:1000',
    { host: '', port: 1234 },
    { host: '1.1.1.1', port: 0 },
    { host: '1.1.1.1', port: -1 },
    { host: '1.1.1.1', port: 65536 },
    { host: '1.1.1.1', port: 12.5 },
    { host: 123, port: 8080 }
  ]
  for (let i = 1; i <= 80; i++) {
    mixed.push({ host: `198.51.100.${i}`, port: 10000 + i, extra: 'ignored' })
  }

  let requestedLimit = null
  const fakeDht = {
    toArray(opts) {
      requestedLimit = opts?.limit
      return mixed
    }
  }
  const saved = saveDhtNodes(dir, fakeDht)
  assert.equal(requestedLimit, 64, 'saveDhtNodes requests at most 64 nodes from dht.toArray')
  assert.equal(saved, 64, 'saveDhtNodes caps persisted entries at 64')
  assert.equal(
    existsSync(join(dir, 'dht-nodes.json.tmp')),
    false,
    'atomic rename leaves no .tmp file'
  )

  const loaded = loadDhtNodes(dir)
  assert.equal(loaded.length, 64)
  assert.deepEqual(loaded[0], { host: '198.51.100.1', port: 10001 })
  assert.deepEqual(loaded[63], { host: '198.51.100.64', port: 10064 })

  // Malformed raw file entries are also filtered on load and capped at 64.
  writeFileSync(join(dir, 'dht-nodes.json'), JSON.stringify(mixed))
  const reloaded = loadDhtNodes(dir)
  assert.equal(reloaded.length, 64)
  assert.deepEqual(reloaded[0], { host: '198.51.100.1', port: 10001 })

  // Empty toArray() does not clobber an existing cache, and throwing toArray() never throws.
  assert.equal(saveDhtNodes(dir, { toArray: () => [] }), 0)
  assert.equal(JSON.parse(readFileSync(join(dir, 'dht-nodes.json'), 'utf8')).length, 88)
  assert.equal(
    saveDhtNodes(dir, {
      toArray() {
        throw new Error('dht closed')
      }
    }),
    0
  )
})

test('network: relayThrough pre-decoded Buffer[], deferRandomPunch, and empty relayThrough', async (t) => {
  const testnet = await createTestnet(2)
  const dir1 = makeTmpDir('pt-relay-arr-', t)
  const dir2 = makeTmpDir('pt-relay-empty-', t)

  const key1Hex = '11'.repeat(32)
  const key2Hex = '22'.repeat(32)

  const node = await createNode({
    storage: dir1,
    bootstrap: testnet.bootstrap,
    streamServer: false,
    relayThrough: [key1Hex, key2Hex]
  })
  const nodeEmpty = await createNode({
    storage: dir2,
    bootstrap: testnet.bootstrap,
    streamServer: false,
    relayThrough: []
  })
  t.after(async () => {
    await node.close().catch(() => {})
    await nodeEmpty.close().catch(() => {})
    await testnet.destroy()
  })

  assert.equal(
    typeof node.swarm.relayThrough,
    'function',
    'Hyperswarm wraps Buffer[] via toRelayFunction'
  )
  assert.equal(
    node.swarm.relayThrough(false, { dht: { randomized: false } }),
    null,
    'relayThrough returns null when NAT is not randomized and not forced'
  )

  const onRandomized = node.swarm.relayThrough(false, { dht: { randomized: true } })
  assert.ok(
    Array.isArray(onRandomized) && onRandomized.length === 2,
    'returns both relay buffers on randomized NAT'
  )
  assert.ok(b4a.equals(onRandomized[0], b4a.from(key1Hex, 'hex')))
  assert.ok(b4a.equals(onRandomized[1], b4a.from(key2Hex, 'hex')))

  const onForced = node.swarm.relayThrough(true, { dht: { randomized: false } })
  assert.ok(Array.isArray(onForced) && onForced.length === 2, 'returns relay buffers when forced')

  assert.equal(node.swarm.dht._deferRandomPunch, true, 'deferRandomPunch: true reaches HyperDHT')
  assert.equal(
    nodeEmpty.swarm.dht._deferRandomPunch,
    false,
    'without a relay, randomized-NAT punches are not deferred (HyperDHT would abort them)'
  )
  assert.equal(
    nodeEmpty.swarm.relayThrough,
    null,
    'empty relayThrough leaves swarm.relayThrough null'
  )
})

test('storage: Corestore { suspend: true }, Hypercore.SMALL_WANTS enabled, and flushWal()', async (t) => {
  const dir = makeTmpDir('pt-storage-opts-', t)
  const ctx = {
    opts: { storage: dir, worklet: false },
    life: { closing: false, suspended: false },
    undo: []
  }
  const opened = []
  const open = (...args) => {
    opened.push(args[2])
    return openCorestore(...args)
  }
  const storage = await createStorage(ctx, { open })
  t.after(async () => {
    await storage.store.close().catch(() => {})
  })

  // Corestore suspends by default except on Android, so check the option itself, not shouldSuspend.
  assert.deepEqual(opened, [{ suspend: true }], 'Corestore opened with { suspend: true }')
  const wants = require('hypercore/lib/wants.js')
  assert.equal(wants.WANT_BATCH, 4096, 'Hypercore.SMALL_WANTS is enabled (WANT_BATCH = 4096)')
  assert.equal(typeof storage.flushWal, 'function', 'storage exposes flushWal()')

  const core = storage.store.get({ name: 'wal-test' })
  await core.ready()
  await core.append(b4a.from('wal-block'))
  await storage.flushWal()
  await core.close()

  // A failed WAL sync must reach the caller, so a close that could not sync is not reported as clean.
  const db = storage.coreStorage.db
  const flushWAL = db.flushWAL
  db.flushWAL = async () => {
    throw new Error('wal sync failed')
  }
  await assert.rejects(() => storage.flushWal(), /wal sync failed/)
  db.flushWAL = flushWAL
})

test('core-watch: weak anomaly monitor observes cores without pinning them and cleans up on unwatch', async (t) => {
  assert.equal(
    typeof attachCoreAnomalyWatch,
    'function',
    'core-watch exports attachCoreAnomalyWatch'
  )
  const dir = makeTmpDir('pt-core-watch-', t)
  const cs = new CoreStorage(join(dir, 'corestore'))
  const store = new Corestore(cs, { suspend: true })
  await store.ready()
  t.after(async () => {
    await store.close().catch(() => {})
  })

  const unwatch = attachCoreAnomalyWatch({ storage: { store }, life: { closing: false } })
  const core = store.get({ name: 'watched-core' })
  await core.ready()
  await core.append(b4a.from('hello'))

  // A weak monitor must never pin a core or block purge().
  await core.purge()
  await core.close()
  unwatch()
})

test('lifecycle: suspend() parks storage before swarm, resume() mirrors, and close() serializes behind in-flight suspend()', async () => {
  assert.equal(typeof createLifecycle, 'function', 'lifecycle exports createLifecycle')
  const events = []
  let releaseStoreSuspend
  const suspendGate = new Promise((resolve) => {
    releaseStoreSuspend = resolve
  })
  const locked = { count: 0 }

  const ctx = {
    life: { closing: false, suspended: false },
    identity: {
      lockVault() {
        locked.count++
        events.push('lockVault')
      }
    },
    coreWatch() {
      events.push('coreWatch.unwatch')
    },
    storage: {
      async flushWal() {
        events.push('flushWal')
      },
      store: {
        async suspend() {
          events.push('store.suspend:start')
          await suspendGate
          events.push('store.suspend:end')
        },
        async resume() {
          events.push('store.resume')
        },
        async close() {
          events.push('store.close')
        }
      }
    },
    net: {
      flushDhtCache() {
        events.push('flushDhtCache')
      },
      swarm: {
        async suspend() {
          events.push('swarm.suspend')
        },
        async resume() {
          events.push('swarm.resume')
        }
      },
      async close() {
        events.push('net.close')
      }
    },
    replication: {
      destroy() {
        events.push('replication.destroy')
      }
    },
    search: {
      suspend() {
        events.push('search.suspend')
      },
      close() {
        events.push('search.close')
      }
    },
    magnetIndex: {
      suspend() {
        events.push('magnetIndex.suspend')
      },
      close() {
        events.push('magnetIndex.close')
      }
    },
    account: {
      async suspend() {
        events.push('account.suspend')
      },
      async resume() {
        events.push('account.resume')
      },
      async close() {
        events.push('account.close')
      }
    },
    blobs: {
      async suspend() {
        events.push('blobs.suspend')
      },
      resume() {
        events.push('blobs.resume')
      },
      async close() {
        events.push('blobs.close')
      }
    },
    meta: {
      async close() {
        events.push('meta.close')
      }
    },
    pairing: {
      close() {
        events.push('pairing.close')
      }
    },
    sources: {
      async close() {
        events.push('sources.close')
      }
    },
    channel: {
      async close() {
        events.push('channel.close')
      }
    }
  }

  const lc = createLifecycle(ctx)

  // 1) Start suspend and hold it inside store.suspend().
  const pSuspend = lc.suspend()
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(events.includes('store.suspend:start'), 'suspend reached store.suspend')
  assert.equal(
    events.includes('swarm.suspend'),
    false,
    'swarm.suspend has not run before store.suspend'
  )

  // 2) Call close() while suspend() is in flight: must serialize behind suspend() instead of racing.
  const pClose = lc.close()
  assert.equal(ctx.life.closing, true, 'ctx.life.closing set synchronously')
  assert.equal(locked.count, 1, 'vault locked synchronously on close()')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(events.includes('store.close'), false, 'close() waits for in-flight suspend()')

  releaseStoreSuspend()
  await Promise.all([pSuspend, pClose])

  const idxFlushDht = events.indexOf('flushDhtCache')
  const idxFlushWal = events.indexOf('flushWal')
  const idxStoreSusp = events.indexOf('store.suspend:end')
  const idxBlobsSusp = events.indexOf('blobs.suspend')
  const idxSwarmSusp = events.indexOf('swarm.suspend')
  const idxStoreResume = events.indexOf('store.resume')
  const idxNetClose = events.indexOf('net.close')
  const idxBlobsClose = events.indexOf('blobs.close')
  const idxStoreClose = events.indexOf('store.close')

  assert.ok(
    idxFlushDht < idxFlushWal && idxFlushWal < idxStoreSusp,
    'flushDhtCache -> flushWal -> store.suspend'
  )
  assert.ok(
    idxStoreSusp < idxBlobsSusp && idxBlobsSusp < idxSwarmSusp,
    'storage suspends BEFORE swarm'
  )
  assert.ok(idxSwarmSusp < idxStoreResume, 'close() runs only after suspend() finishes')
  assert.ok(idxStoreResume < idxNetClose, 'close() resumes suspended store before teardown')
  assert.ok(
    idxNetClose < idxBlobsClose && idxBlobsClose < idxStoreClose,
    'network closes before subsystems, store closes last'
  )
})

test('lifecycle: resume() mirrors suspend() and close() isolates sibling errors while preserving store state on child failure', async () => {
  assert.equal(typeof createLifecycle, 'function', 'lifecycle exports createLifecycle')
  const order = []
  const ctx = {
    life: { closing: false, suspended: false },
    identity: { lockVault() {} },
    coreWatch() {
      order.push('coreWatch')
    },
    storage: {
      async flushWal() {
        order.push('flushWal')
      },
      store: {
        async suspend() {
          order.push('store.suspend')
        },
        async resume() {
          order.push('store.resume')
        },
        async close() {
          order.push('store.close')
        }
      }
    },
    net: {
      flushDhtCache() {
        order.push('flushDhtCache')
      },
      swarm: {
        async suspend() {
          order.push('swarm.suspend')
        },
        async resume() {
          order.push('swarm.resume')
        }
      },
      async close() {
        order.push('net.close')
      }
    },
    replication: {
      destroy() {
        order.push('replication.destroy')
      }
    },
    search: { suspend() {}, close() {} },
    magnetIndex: { suspend() {}, close() {} },
    account: {
      async suspend() {
        order.push('account.suspend')
      },
      async resume() {
        order.push('account.resume')
      },
      async close() {
        order.push('account.close')
      }
    },
    blobs: {
      async suspend() {
        order.push('blobs.suspend')
      },
      resume() {
        order.push('blobs.resume')
      },
      async close() {
        order.push('blobs.close')
        throw new Error('blobs close boom')
      }
    },
    meta: {
      async close() {
        order.push('meta.close')
        throw new Error('meta close boom')
      }
    },
    pairing: {
      close() {
        order.push('pairing.close')
      }
    },
    sources: {
      async close() {
        order.push('sources.close')
      }
    },
    channel: {
      async close() {
        order.push('channel.close')
      }
    }
  }

  const lc = createLifecycle(ctx)
  await lc.suspend()
  order.length = 0
  await lc.resume()
  assert.deepEqual(
    order,
    ['store.resume', 'blobs.resume', 'swarm.resume', 'account.resume'],
    'resume() mirrors suspend(): store -> blobs -> swarm -> account'
  )

  order.length = 0
  await assert.rejects(() => lc.close(), AggregateError)
  assert.ok(order.includes('blobs.close'), 'blobs.close attempted')
  assert.ok(order.includes('meta.close'), 'meta.close still ran after blobs threw')
  assert.ok(order.includes('pairing.close'), 'pairing.close still ran')
  assert.ok(order.includes('account.close'), 'account.close still ran')
  assert.ok(order.includes('sources.close'), 'sources.close still ran')
  assert.ok(order.includes('channel.close'), 'channel.close still ran')
  assert.equal(
    order.includes('store.close'),
    false,
    'store.close is skipped when a corestore-holding child failed to close'
  )
})

test('core-watch: a core reopened while its old monitor closes gets a new monitor', () => {
  assert.equal(
    typeof attachCoreAnomalyWatch,
    'function',
    'core-watch exports attachCoreAnomalyWatch'
  )
  let onCore = null
  const opened = []
  const store = {
    watch(fn) {
      onCore = fn
    },
    get() {
      const session = new EventEmitter()
      session.closing = null
      session.closed = false
      session.ready = async () => {}
      session.close = async () => {}
      opened.push(session)
      return session
    }
  }
  attachCoreAnomalyWatch({ storage: { store }, life: { closing: false } })
  const raw = { key: b4a.alloc(32, 7), discoveryKey: b4a.alloc(32, 8) }

  onCore(raw)
  onCore(raw)
  assert.equal(opened.length, 1, 'one monitor per open core')

  opened[0].closing = Promise.resolve()
  onCore(raw)
  assert.equal(opened.length, 2, 'the reopened core gets a monitor while the old one is closing')

  opened[0].emit('close')
  onCore(raw)
  assert.equal(opened.length, 2, 'the old monitor closing does not drop the new one')
})

function minimalLifecycleCtx(order, store) {
  const step = (name) => () => {
    order.push(name)
  }
  return {
    life: { closing: false, suspended: false },
    identity: { lockVault() {} },
    storage: { flushWal: async () => order.push('flushWal'), store },
    net: {
      flushDhtCache: step('flushDhtCache'),
      swarm: { suspend: async () => order.push('swarm.suspend'), resume: step('swarm.resume') },
      close: step('net.close')
    },
    replication: { destroy: step('replication.destroy') },
    search: { suspend() {}, close() {} },
    magnetIndex: { suspend() {}, close() {} },
    account: { suspend: step('account.suspend'), resume: step('account.resume'), close() {} },
    blobs: { suspend: step('blobs.suspend'), resume: step('blobs.resume'), close() {} },
    meta: { close() {} },
    pairing: { close() {} },
    sources: { close() {} },
    channel: { close() {} }
  }
}

test('lifecycle: a half-done store suspend is rolled back, or left for resume() to reopen', async () => {
  assert.equal(typeof createLifecycle, 'function', 'lifecycle exports createLifecycle')
  const order = []
  let resumeFails = false
  const store = {
    async suspend() {
      order.push('store.suspend')
      throw new Error('flock release failed')
    },
    async resume() {
      order.push('store.resume')
      if (resumeFails) throw new Error('reopen failed')
    },
    async close() {}
  }
  const ctx = minimalLifecycleCtx(order, store)
  const lc = createLifecycle(ctx)

  await assert.rejects(() => lc.suspend(), /flock release failed/)
  assert.ok(order.includes('store.resume'), 'the failed suspend reopens the store at once')
  assert.equal(ctx.life.suspended, false, 'the rolled-back store is not suspended')

  order.length = 0
  resumeFails = true
  await assert.rejects(() => lc.suspend(), /flock release failed/)
  assert.equal(ctx.life.suspended, true, 'a store that could not be reopened stays suspended')
  resumeFails = false
  order.length = 0
  await lc.resume()
  assert.equal(order[0], 'store.resume', 'the next resume() reopens the store')
  assert.equal(ctx.life.suspended, false)
})

test('network: swarm.on(connection) closing guard destroys late inbound connections without attaching replication', async (t) => {
  const testnet = await createTestnet(2)
  const dir = makeTmpDir('pt-closing-guard-', t)
  let attached = 0
  const ctx = {
    opts: { storage: dir, bootstrap: testnet.bootstrap },
    life: { closing: false, suspended: false },
    undo: [],
    storage: { isMobileWorklet: false },
    replication: {
      registerTopic() {},
      unregisterTopic() {},
      registerDiscoveryKey() {},
      grantTopicsOnConn() {},
      grantScopeOnPeerTopics() {},
      attach() {
        attached++
      },
      destroy() {}
    },
    blobs: {
      blobSlots: [],
      blobCores: new Map(),
      ownedBlobs: new Map(),
      cachedBlobs: new Map(),
      sourcePeers: new Set(),
      isOwnedBlob: () => false
    },
    channel: {
      usePrimary: () => false
    }
  }
  const net = await createNetwork(ctx)
  t.after(async () => {
    await net.close().catch(() => {})
    await testnet.destroy()
  })

  ctx.life.closing = true
  const fakeConn = new EventEmitter()
  let destroyed = false
  fakeConn.destroy = () => {
    destroyed = true
  }
  net.swarm.emit('connection', fakeConn, null)

  assert.equal(destroyed, true, 'late inbound connection is immediately destroyed when closing')
  assert.ok(fakeConn.listenerCount('error') > 0, 'error listener attached before destroy')
  assert.equal(attached, 0, 'replication.attach is never called for late closing connection')
})

test('blobs: targeted compactClearedRange succeeds cleanly on a cleared core block range', async (t) => {
  const testnet = await createTestnet(2)
  const dir = makeTmpDir('pt-compact-range-', t)
  const node = await createNode({
    storage: dir,
    bootstrap: testnet.bootstrap,
    streamServer: false
  })
  t.after(async () => {
    await node.close().catch(() => {})
    await testnet.destroy()
  })

  const core = node.store.get({ name: 'compact-range-target' })
  await core.ready()
  const payload = b4a.alloc(64 * 1024, 0xab)
  for (let i = 0; i < 16; i++) {
    await core.append(payload)
  }

  await core.clear(0, 8)
  assert.equal(typeof node.compactClearedRange, 'function', 'node exposes compactClearedRange')
  const db = node.store.storage.db
  const compacted = []
  const compactRange = db.compactRange
  db.compactRange = function (start, end, opts) {
    compacted.push({ start, end })
    return compactRange.call(this, start, end, opts)
  }
  const res = await node.compactClearedRange(core, 0, 8)
  db.compactRange = compactRange
  const info = await node.store.storage.getInfo(core.discoveryKey, {
    auth: false,
    head: false,
    hints: false
  })
  const dataPointer = info.core.dataPointer
  assert.equal(compacted.length, 1, 'RocksDB compaction ran once')
  assert.ok(
    b4a.equals(compacted[0].start, b4a.from(storageKeys.core.block(dataPointer, 0))),
    'compaction starts at the first cleared block'
  )
  assert.ok(
    b4a.equals(compacted[0].end, b4a.from(storageKeys.core.block(dataPointer, 8))),
    'compaction stops at the end of the cleared range, before the live blocks'
  )
  assert.equal(typeof res.beforeBytes, 'number')
  assert.equal(typeof res.afterBytes, 'number')
  assert.ok(res.reclaimedBytes >= 0)

  assert.equal(await core.has(0, 8), false, 'cleared range remains cleared')
  assert.equal(
    await core.has(8, 16),
    true,
    'untouched blocks remain intact after targeted range compaction'
  )
  const blk8 = await core.get(8)
  assert.ok(b4a.equals(blk8, payload), 'untouched block content verified byte-for-byte')
  await core.close()
})

test('blob-server: a request still resolving when suspend() starts gets 503, not a stream', async (t) => {
  const dir = makeTmpDir('pt-blob-srv-race-', t)
  const cs = new CoreStorage(join(dir, 'corestore'))
  const store = new Corestore(cs, { suspend: true })
  await store.ready()
  const core = store.get({ name: 'race' })
  await core.ready()
  await core.append([b4a.alloc(1024, 1), b4a.alloc(1024, 2)])
  await core.close()

  let resolving = null
  const resolveStarted = new Promise((resolve) => {
    resolving = resolve
  })
  let release = null
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const srv = createBlobRangeServer(store, {
    port: 0,
    token: null,
    resolve: async (key) => {
      resolving()
      await gate
      return { key }
    }
  })
  await srv.listen()
  t.after(async () => {
    await srv.close().catch(() => {})
  })

  assert.equal(typeof srv.suspend, 'function', 'blob server exposes suspend()')
  const link = srv.getLink(core.key, {
    host: '127.0.0.1',
    blob: { blockOffset: 0, blockLength: 2, byteOffset: 0, byteLength: 2048 }
  })
  const status = new Promise((resolve, reject) => {
    http
      .get(link, (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      })
      .once('error', reject)
  })
  await resolveStarted
  await srv.suspend()
  release()
  assert.equal(await status, 503, 'the stream does not start after suspend() began')
})

test('blob-server: suspend() drops idle sockets and returns 503 while suspended; resume() restores serving', async (t) => {
  const dir = makeTmpDir('pt-blob-srv-susp-', t)
  const cs = new CoreStorage(join(dir, 'corestore'))
  const store = new Corestore(cs, { suspend: true })
  await store.ready()
  const srv = createBlobRangeServer(store, { port: 0, token: null })
  await srv.listen()
  t.after(async () => {
    await srv.close().catch(() => {})
  })

  const agent = new http.Agent({ keepAlive: true })
  const reqOnce = () =>
    new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${srv.port}/`, { agent }, (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      })
      req.once('error', reject)
    })

  assert.equal(await reqOnce(), 404, 'open server answers normal requests')
  assert.ok(srv.connections.size >= 1, 'keep-alive socket tracked')

  assert.equal(typeof srv.suspend, 'function', 'blob server exposes suspend()')
  await srv.suspend()
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(srv.connections.size, 0, 'suspend() destroys idle keep-alive sockets')
  assert.equal(await reqOnce(), 503, 'suspended server rejects requests with 503')

  srv.resume()
  assert.equal(await reqOnce(), 404, 'resumed server answers normally again')
  agent.destroy()
})

test('blob-server: remembers where the last player stopped for the 500 newest films only', async (t) => {
  const dir = makeTmpDir('pt-blob-srv-places-', t)
  const store = new Corestore(new CoreStorage(join(dir, 'corestore')))
  await store.ready()
  const srv = createBlobRangeServer(store, { port: 0, token: null })
  await srv.listen()
  t.after(() => srv.close().catch(() => {}))

  const blob = { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1024 }
  const keys = []
  for (let i = 0; i < 501; i++) {
    const core = store.get({ name: `film-${i}` })
    await core.ready()
    await core.append(b4a.alloc(1024, 1))
    keys.push(core.key)
    await core.close()
  }
  const play = (i) =>
    new Promise((resolve, reject) => {
      http
        .get(srv.getLink(keys[i], { host: '127.0.0.1', blob }), { agent: false }, (res) => {
          res.resume()
          res.once('end', resolve)
        })
        .once('error', reject)
    })
  const place = (i) => srv.trimPosition?.(b4a.toString(keys[i], 'hex'))?.position

  for (let i = 0; i < 500; i++) await play(i)
  assert.equal(place(1), 1024, '500 films are remembered')
  await play(0) // played again: now the newest
  await play(500)
  assert.equal(place(1), undefined, 'the oldest film is forgotten')
  assert.equal(place(0), 1024, 'a film that was played again stays')
  assert.equal(place(500), 1024, 'the newest film is remembered')
})
