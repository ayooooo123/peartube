import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { nodeOptions, normalizeAppSettings } from '../src/app-settings.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

test('nodeOptions always returns the single fixed store directory', () => {
  const base = normalizeAppSettings({})
  assert.equal(
    nodeOptions(base, { trackersDir: '/store', defaultFolder: 'node' }).storage,
    '/store/node'
  )

  const withTracker = normalizeAppSettings({ tracker: KEY_A })
  assert.equal(
    nodeOptions(withTracker, { trackersDir: '/store', defaultFolder: 'node' }).storage,
    '/store/node'
  )

  const withPhrase = normalizeAppSettings({ mnemonic: PHRASE })
  const linked = nodeOptions(withPhrase, { trackersDir: '/store', defaultFolder: 'node' })
  assert.equal(linked.storage, '/store/node')
  assert.equal(linked.join, true)
})

test('founder channel survives restart with followed sources and locked vault', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'pt-canonical-store-'))
  const openNodes = []
  t.after(async () => {
    for (const n of openNodes.splice(0)) await n.close().catch(() => {})
    rmSync(base, { recursive: true, force: true })
  })
  const storage = join(base, 'node')

  // 1. Initial boot: found own channel, publish an entry, configure encrypted vault.
  const n1 = await createNode({ storage, bootstrap: [], worklet: true, streamServer: false })
  openNodes.push(n1)
  const ownKey = n1.status().channel
  await n1.append({
    type: 'announce',
    id: 'music:soadtoxicity',
    title: 'Toxicity',
    blobs: KEY_A,
    blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1024 },
    size: 1024,
    sha256: 'd'.repeat(64)
  })
  assert.ok((await n1.search('music:soadtoxicity')).some((e) => e.title === 'Toxicity'))
  const setup = await n1.setupVault({
    slotKind: 'passphrase',
    slotLabel: 'Test',
    passphrase: 'canonical-test-passphrase',
    iterations: 10_000
  })
  await n1.close()
  openNodes.pop()

  // 2. Restart with explicit tracker == ownKey AND a followed source.
  const n2 = await createNode({
    storage,
    tracker: ownKey,
    vaultKey: setup.vmkHex,
    sources: [{ key: KEY_B, kind: 'channel', alias: 'Dune 2' }],
    bootstrap: [],
    worklet: true,
    streamServer: false
  })
  openNodes.push(n2)
  assert.equal(n2.status().channel, ownKey)
  const hits2 = await n2.search('music:soadtoxicity')
  assert.ok(
    hits2.some((e) => e.title === 'Toxicity'),
    'saved item must remain visible when tracker == ownKey and sources is non-empty'
  )
  await n2.close()
  openNodes.pop()

  // 3. Restart with empty tracker AND a followed source.
  const n3 = await createNode({
    storage,
    vaultKey: setup.vmkHex,
    sources: [{ key: KEY_B, kind: 'channel', alias: 'Dune 2' }],
    bootstrap: [],
    worklet: true,
    streamServer: false
  })
  openNodes.push(n3)
  assert.equal(n3.status().channel, ownKey)
  const hits3 = await n3.search('music:soadtoxicity')
  assert.ok(
    hits3.some((e) => e.title === 'Toxicity'),
    'saved item must remain visible when tracker is empty and sources is non-empty'
  )
  await n3.close()
  openNodes.pop()

  // 4. Restart with locked vault opens the exact same channel:<ownKey> namespace.
  const n4 = await createNode({
    storage,
    sources: [{ key: KEY_B, kind: 'channel', alias: 'Dune 2' }],
    bootstrap: [],
    worklet: true,
    streamServer: false
  })
  openNodes.push(n4)
  assert.equal(n4.vaultStatus().locked, true)
  assert.equal(n4.status().channel, ownKey)
  await n4.close()
  openNodes.pop()
})
