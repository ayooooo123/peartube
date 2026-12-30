import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createSecureSecret } from '../src/secure-buffer.js'
import { createVaultManager } from '../src/vault.js'

const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix))

test('secure-buffer and vault hold unlocked VMK in guarded memory and free on lock', () => {
  const secret = createSecureSecret(b4a.alloc(32, 0x5a))
  assert.equal(secret.guarded, true, 'mprotect-native addon guards secret memory')
  assert.equal(secret.byteLength, 32)
  assert.equal(
    secret.read((buf) => buf[0]),
    0x5a
  )
  secret.free()
  assert.equal(secret.freed, true)

  const dir = tmp('pt-vault-mprotect-')
  const vault = createVaultManager(dir)
  const { vmkHex } = vault.setup({
    payload: { masterSeed: '11'.repeat(32) },
    metadata: { channelKey: '22'.repeat(32) },
    vmkHex: 'c1'.repeat(32)
  })
  assert.equal(vault.isVmkGuarded(), true, 'unlocked VMK uses guarded memory')
  assert.equal(vault.exportVmkHex(), vmkHex)

  vault.lock()
  assert.equal(vault.isLocked(), true)
  assert.equal(vault.isVmkGuarded(), false)
  assert.equal(vault.exportVmkHex(), null)

  const unlocked = vault.unlock({ vmkHex })
  assert.equal(unlocked.masterSeed, '11'.repeat(32))
  assert.equal(vault.isVmkGuarded(), true)
  vault.lock()
})

test('node exposes rocksdb-usage storageUsage, standard Holepunch telemetry, and coalesced Suspendify lifecycle', async (t) => {
  const testnet = await createTestnet(2)
  const node = await createNode({ storage: tmp('pt-hardening-'), bootstrap: testnet.bootstrap })
  t.after(async () => {
    await node.close()
    await testnet.destroy()
  })

  const usage = await node.storageUsage()
  assert.ok(usage, 'storageUsage returns RocksDB stats while open')
  assert.equal(typeof usage.liveDataBytes, 'number')
  assert.equal(typeof usage.memtableMemoryBytes, 'number')
  assert.equal(typeof usage.diskBytes, 'number')
  assert.ok(usage.diskBytes >= 0)

  const stats = node.telemetry()
  assert.ok(
    stats.core && typeof stats.core.totalCores === 'number',
    'hypercore-stats snapshot present'
  )
  assert.ok(
    stats.swarm && typeof stats.swarm.connections === 'number',
    'hyperswarm-stats snapshot present'
  )
  assert.ok(stats.dht && typeof stats.dht.nodes === 'number', 'hyperdht-stats snapshot present')

  // Rapid interleaved suspend/resume calls coalesce cleanly without wedging RocksDB or the DHT.
  const p1 = node.suspend()
  const p2 = node.resume()
  const p3 = node.suspend()
  const p4 = node.resume()
  await Promise.all([p1, p2, p3, p4])

  const usageAfter = await node.storageUsage()
  assert.ok(usageAfter, 'storage remains readable after coalesced suspend/resume cycles')
})
