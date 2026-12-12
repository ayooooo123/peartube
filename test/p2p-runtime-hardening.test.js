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
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createNetwork } from '../src/node/network.js'
import { createStorage } from '../src/node/storage.js'
import { createBlobRangeServer } from '../src/blob-server.js'

const require = createRequire(import.meta.url)

function makeTmpDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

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
  const storage = await createStorage(ctx)
  t.after(async () => {
    await storage.store.close().catch(() => {})
  })

  assert.equal(storage.store.shouldSuspend, true, 'Corestore opened with { suspend: true }')
  const wants = require('hypercore/lib/wants.js')
  assert.equal(wants.WANT_BATCH, 4096, 'Hypercore.SMALL_WANTS is enabled (WANT_BATCH = 4096)')
  assert.equal(typeof storage.flushWal, 'function', 'storage exposes flushWal()')

  const core = storage.store.get({ name: 'wal-test' })
  await core.ready()
  await core.append(b4a.from('wal-block'))
  await storage.flushWal()
  await core.close()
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
  const storage = node.store.storage
  const info = await storage.getInfo(core.discoveryKey)
  const keys = require('hypercore-storage/lib/keys.js').core
  const ranges = []
  const compact = storage.db.compactRange.bind(storage.db)
  storage.db.compactRange = async (start, end, opts) => {
    ranges.push([Buffer.from(start), Buffer.from(end), opts.blobGarbageCollectionPolicy])
    return compact(start, end, opts)
  }
  const res = await node.compactClearedRange?.(core, 0, 8)
  assert.deepEqual(ranges, [
    [keys.block(info.core.dataPointer, 0), keys.block(info.core.dataPointer, 8), 2]
  ])
  await node.compactClearedRange(core, 8, 8)
  assert.equal(ranges.length, 1, 'empty span never expands into whole-core compaction')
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

  await srv.suspend?.()
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(srv.connections.size, 0, 'suspend() destroys idle keep-alive sockets')
  assert.equal(await reqOnce(), 503, 'suspended server rejects requests with 503')

  srv.resume()
  assert.equal(await reqOnce(), 404, 'resumed server answers normally again')
  agent.destroy()
})

test('cold runtime parks storage before sockets and resumes storage first', async (t) => {
  const node = await createNode({
    storage: makeTmpDir('pt-order-', t),
    bootstrap: [],
    streamServer: false
  })
  const order = []
  for (const [label, resource] of [
    ['store', node.store],
    ['swarm', node.swarm]
  ]) {
    for (const verb of ['suspend', 'resume']) {
      const original = resource[verb].bind(resource)
      resource[verb] = async (...args) => {
        await original(...args)
        order.push(label + '.' + verb)
      }
    }
  }
  try {
    await node.suspend()
    await node.resume()
  } finally {
    await node.close()
  }
  assert.deepEqual(order, ['store.suspend', 'swarm.suspend', 'store.resume', 'swarm.resume'])
  const { loadDhtNodes, saveDhtNodes } = await import('../src/node/dht-cache.js')
  const { attachCoreAnomalyWatch } = await import('../src/node/core-watch.js')
  const { createLifecycle } = await import('../src/node/lifecycle.js')
  await t.test(
    'dht-cache: round-trip, validation of malformed entries, 64-entry cap, and missing/corrupt fallback',
    (t) => {
      const dir = makeTmpDir('pt-dht-cache-', t)

      assert.deepEqual(loadDhtNodes(dir), [], 'missing cache file returns []')
      assert.deepEqual(loadDhtNodes(''), [], 'empty storageDir returns []')

      writeFileSync(join(dir, 'dht-nodes.json'), '{not-valid-json')
      assert.deepEqual(loadDhtNodes(dir), [], 'corrupt JSON returns []')

      writeFileSync(join(dir, 'dht-nodes.json'), JSON.stringify({ host: '1.2.3.4', port: 49737 }))
      assert.deepEqual(loadDhtNodes(dir), [], 'non-array JSON returns []')

      writeFileSync(
        join(dir, 'dht-nodes.json'),
        JSON.stringify([
          { host: '0.0.0.0', port: 1 },
          { host: 'not-an-ip', port: 3 },
          { host: ' ::1 ', port: 4 },
          { host: ' 192.0.2.1 ', port: 2 },
          { host: '192.0.2.1', port: 2 }
        ])
      )
      assert.deepEqual(loadDhtNodes(dir), [{ host: '192.0.2.1', port: 2 }])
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
    }
  )

  await t.test(
    'core-watch: weak anomaly monitor observes cores without pinning them and cleans up on unwatch',
    async (t) => {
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
      await unwatch()
    }
  )

  await t.test(
    'lifecycle: suspend() parks storage before swarm, resume() mirrors, and close() serializes behind in-flight suspend()',
    async () => {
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
    }
  )

  await t.test(
    'lifecycle: resume() mirrors suspend() and close() isolates sibling errors while preserving store state on child failure',
    async () => {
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
    }
  )
})
