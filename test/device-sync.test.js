import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { mnemonicToMasterSeed } from '../src/mnemonic.js'

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const SEED_A = b4a.toString(mnemonicToMasterSeed(PHRASE_A), 'hex')

async function waitFor(fn, { timeoutMs = 20_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

async function fetchBytes(url) {
  const res = await fetch(url)
  assert.equal(res.status, 200, `expected 200 from ${url}, got ${res.status}`)
  return b4a.from(await res.arrayBuffer())
}

test('single-Corestore Keet migration: zero-copy re-announce syncs pre-pairing file + bytes to paired laptop', async () => {
  const testnet = await createTestnet(3)
  const dirA = mkdtempSync(join(tmpdir(), 'pt-sync-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-sync-b-'))
  let nodeA = null
  let nodeB = null
  try {
    nodeA = await createNode({
      storage: dirA,
      masterSeed: SEED_A,
      found: true,
      bootstrap: testnet.bootstrap
    })
    const channelA = nodeA.status().channel

    // Device B starts independently on its own local channel and acquires a file BEFORE pairing.
    nodeB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap })
    const oldChannelB = nodeB.status().channel
    assert.notEqual(oldChannelB, channelA)

    const payload = randomBytes(768 * 1024 + 137)
    const op = await nodeB.put(
      {
        id: 'yt:abc12345678:s01e01',
        title: 'Pre-Pairing Album',
        music: { title: 'First Song', artist: 'Local Artist' }
      },
      Readable.from([payload])
    )
    await nodeB.append(op)
    await nodeB.close()
    nodeB = null

    // Device B pairs with Device A and STAYS in the SAME Corestore directory (Keet single-Corestore).
    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      masterSeed: SEED_A,
      // The app sends this mark when a person links or restores another account.
      replaceAccount: true,
      join: true,
      bootstrap: testnet.bootstrap
    })
    assert.equal(nodeB.status().channel, channelA)

    const claim = await nodeB.claimWithSeed(SEED_A, { alias: 'Pixel 9 Pro' })
    assert.equal(claim.claimed, true)
    assert.equal(claim.reopenNeeded, false)
    await nodeB.accountClaimDevice('Pixel 9 Pro')

    const mig = await nodeB.migrateLocalLibrary()
    assert.equal(mig.zeroCopy, 1, `expected 1 zero-copy migration, got ${JSON.stringify(mig)}`)
    assert.equal(mig.copied, 0)
    assert.equal(mig.migrated, 1)

    // Device A sees the migrated entry and can stream exact bytes from Device B.
    const foundOnA = await waitFor(
      async () => {
        const list = await nodeA.search('yt:abc12345678:s01e01')
        return list.find((e) => e.id === 'yt:abc12345678:s01e01')
      },
      { label: 'migrated entry visible on Device A' }
    )
    assert.equal(foundOnA.music?.title, 'First Song')

    const got = await fetchBytes(foundOnA.streamUrl)
    assert.ok(b4a.equals(got, payload), 'streamed bytes on Device A must match Device B payload')

    // Reopen Device B in the same Corestore and verify idempotency + local ownership retention.
    await nodeB.close()
    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      masterSeed: SEED_A,
      join: true,
      bootstrap: testnet.bootstrap
    })
    const mig2 = await nodeB.migrateLocalLibrary()
    assert.equal(mig2.migrated, 0)
    const entriesB = await nodeB.search('yt:abc12345678:s01e01')
    const entryB = entriesB.find((e) => e.id === 'yt:abc12345678:s01e01')
    assert.ok(entryB)
    assert.equal(
      entryB.local,
      true,
      'reopened Device B must still own the zero-copy adopted blob locally'
    )
    assert.equal(entryB.size, payload.byteLength)
    // Shut down Device A and verify Device B still serves the exact bytes locally after reopen.
    await nodeA.close()
    nodeA = null
    const gotB = await fetchBytes(entryB.streamUrl)
    assert.ok(b4a.equals(gotB, payload))
  } finally {
    await nodeB?.close().catch(() => {})
    await nodeA?.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('legacy separate-folder migration recovers stranded items, cleans dead Previous local channel source, and syncs to laptop', async () => {
  const testnet = await createTestnet(3)
  const dirA = mkdtempSync(join(tmpdir(), 'pt-leg-a-'))
  const dirOldB = mkdtempSync(join(tmpdir(), 'pt-leg-old-'))
  const dirNewB = mkdtempSync(join(tmpdir(), 'pt-leg-new-'))
  let nodeA = null
  let nodeB = null
  try {
    nodeA = await createNode({
      storage: dirA,
      masterSeed: SEED_A,
      found: true,
      bootstrap: testnet.bootstrap
    })
    const channelA = nodeA.status().channel

    // Pre-fix Device B acquired a song in `trackers/channels-v2` (dirOldB).
    nodeB = await createNode({ storage: dirOldB, bootstrap: testnet.bootstrap })
    const oldChannelB = nodeB.status().channel
    const payload = randomBytes(600 * 1024 + 42)
    const op = await nodeB.put(
      {
        id: 'yt:old98765432:s01e01',
        title: 'Stranded Legacy Track',
        music: { title: 'Stranded Song', artist: 'Old Artist' }
      },
      Readable.from([payload])
    )
    await nodeB.append(op)
    await nodeB.close()
    nodeB = null

    // Pre-fix pairing opened a brand-new dirNewB and added `oldChannelB` as a dead "Previous local channel" source.
    nodeB = await createNode({
      storage: dirNewB,
      tracker: channelA,
      masterSeed: SEED_A,
      join: true,
      sources: [{ key: oldChannelB, kind: 'channel', alias: 'Previous local channel' }],
      bootstrap: testnet.bootstrap
    })
    await nodeB.claimWithSeed(SEED_A, { alias: 'Pixel 9 Pro' })
    await nodeB.accountClaimDevice('Pixel 9 Pro')
    await nodeB.accountPut(`source:${oldChannelB}`, {
      key: oldChannelB,
      kind: 'channel',
      alias: 'Previous local channel',
      addedAt: Date.now()
    })

    const mig = await nodeB.migrateLocalLibrary({ legacyDirs: [dirOldB] })
    assert.equal(mig.copied, 1, `expected 1 copied entry, got ${JSON.stringify(mig)}`)
    assert.equal(mig.zeroCopy, 0)
    assert.ok(
      mig.cleanedSources.includes(oldChannelB),
      'dead Previous local channel must be cleaned'
    )

    const accState = await nodeB.accountState()
    assert.equal(
      accState.sources.some((s) => s.key === oldChannelB),
      false,
      'dead source removed from Account Sync'
    )
    assert.equal(
      nodeB.listSources().some((s) => s.key === oldChannelB),
      false,
      'dead source removed from followed sources'
    )

    // Device A receives the recovered item and streams exact bytes!
    const foundOnA = await waitFor(
      async () => {
        const list = await nodeA.search('yt:old98765432:s01e01')
        return list.find((e) => e.id === 'yt:old98765432:s01e01')
      },
      { label: 'legacy recovered entry visible on Device A' }
    )
    const got = await fetchBytes(foundOnA.streamUrl)
    assert.ok(b4a.equals(got, payload))

    // Second migration call skips via marker.
    const mig2 = await nodeB.migrateLocalLibrary({ legacyDirs: [dirOldB] })
    assert.equal(mig2.migrated, 0)
  } finally {
    await nodeB?.close().catch(() => {})
    await nodeA?.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirOldB, { recursive: true, force: true })
    rmSync(dirNewB, { recursive: true, force: true })
  }
})

test('post-pairing live co-writer sync: non-indexer device publish wakes founder laptop and streams bytes', async () => {
  const testnet = await createTestnet(3)
  const dirA = mkdtempSync(join(tmpdir(), 'pt-live-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-live-b-'))
  let nodeA = null
  let nodeB = null
  try {
    nodeA = await createNode({
      storage: dirA,
      masterSeed: SEED_A,
      found: true,
      bootstrap: testnet.bootstrap
    })
    const channelA = nodeA.status().channel

    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      masterSeed: SEED_A,
      join: true,
      bootstrap: testnet.bootstrap
    })
    await nodeB.claimWithSeed(SEED_A, { alias: 'Pixel 9 Pro' })

    // Wait for both nodes to connect on the channel before publishing.
    await waitFor(() => nodeA.status().peers > 0 && nodeB.status().peers > 0, {
      label: 'peers connected'
    })

    // Non-indexer Device B publishes a brand-new item while both devices are online.
    const payload = randomBytes(512 * 1024 + 99)
    const op = await nodeB.put(
      {
        id: 'yt:live11223344:s01e01',
        title: 'Live Co-Writer Album',
        music: { title: 'Live Track', artist: 'Live Artist' }
      },
      Readable.from([payload])
    )
    await nodeB.append(op)

    const foundOnA = await waitFor(
      async () => {
        const list = await nodeA.search('yt:live11223344:s01e01')
        return list.find((e) => e.id === 'yt:live11223344:s01e01')
      },
      { label: 'live co-writer entry visible on founder laptop' }
    )
    assert.equal(foundOnA.music?.title, 'Live Track')

    const got = await fetchBytes(foundOnA.streamUrl)
    assert.ok(b4a.equals(got, payload))
  } finally {
    await nodeB?.close().catch(() => {})
    await nodeA?.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('vault-protected device stays unlocked across single-Corestore pairing reopen, claims, and syncs to laptop', async () => {
  const testnet = await createTestnet(3)
  const dirA = mkdtempSync(join(tmpdir(), 'pt-vsync-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-vsync-b-'))
  let nodeA = null
  let nodeB = null
  try {
    nodeA = await createNode({
      storage: dirA,
      masterSeed: SEED_A,
      found: true,
      bootstrap: testnet.bootstrap
    })
    const channelA = nodeA.status().channel

    // Device B configures an encrypted vault.enc and acquires a file before pairing.
    nodeB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap })
    const setup = nodeB.setupVault({ slotKind: 'keychain', slotLabel: 'Test Keychain' })
    assert.equal(setup.status.configured, true)
    assert.equal(setup.status.locked, false)

    const payload = randomBytes(256 * 1024 + 19)
    const op = await nodeB.put(
      {
        id: 'yt:vault9988776:s01e01',
        title: 'Vault Pre-Pair Album',
        music: { title: 'Vault Track', artist: 'Vault Artist' }
      },
      Readable.from([payload])
    )
    await nodeB.append(op)

    // Simulate worklet/worker.js carrying reopenVaultKey across in-process pairing reopen on the same Corestore.
    const carryVaultKey = nodeB.reopenVaultKey()
    assert.equal(carryVaultKey, setup.vmkHex)
    await nodeB.close()
    nodeB = null

    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      masterSeed: SEED_A,
      // The app sends this mark when a person links or restores another account.
      replaceAccount: true,
      vaultKey: carryVaultKey,
      bestEffortVaultKey: true,
      join: true,
      bootstrap: testnet.bootstrap
    })
    assert.equal(nodeB.vaultStatus().configured, true)
    assert.equal(
      nodeB.vaultStatus().locked,
      false,
      'reopened vault-protected device must remain unlocked'
    )
    assert.equal(nodeB.status().channel, channelA)

    const claim = await nodeB.claimWithSeed(SEED_A, { alias: 'Pixel 9 Pro' })
    assert.equal(claim.claimed, true)
    await nodeB.accountClaimDevice('Pixel 9 Pro')

    const mig = await nodeB.migrateLocalLibrary()
    assert.equal(mig.zeroCopy, 1)

    const foundOnA = await waitFor(
      async () => {
        const list = await nodeA.search('yt:vault9988776:s01e01')
        return list.find((e) => e.id === 'yt:vault9988776:s01e01')
      },
      { label: 'vault-protected migrated entry visible on Device A' }
    )
    const got = await fetchBytes(foundOnA.streamUrl)
    assert.ok(b4a.equals(got, payload))
  } finally {
    await nodeB?.close().catch(() => {})
    await nodeA?.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('unclaimed locked device refuses silent append drop, auto-claims on unlock, and rescues unverified acquired jobs', async () => {
  const { createAcquirer } = await import('../src/acquire.js')
  const { writeFileSync } = await import('node:fs')
  const testnet = await createTestnet(3)
  const dirA = mkdtempSync(join(tmpdir(), 'pt-resc-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-resc-b-'))
  let nodeA = null
  let nodeB = null
  let acq = null
  try {
    nodeA = await createNode({
      storage: dirA,
      masterSeed: SEED_A,
      found: true,
      bootstrap: testnet.bootstrap
    })
    const channelA = nodeA.status().channel

    // Device B configures a vault and reopens locked BEFORE ever claiming write access.
    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      masterSeed: SEED_A,
      join: true,
      bootstrap: testnet.bootstrap
    })
    const setupB = nodeB.setupVault({ slotKind: 'keychain', slotLabel: 'Phone' })
    const payload = randomBytes(128 * 1024 + 7)
    const op = await nodeB.put(
      {
        id: 'yt:resc12345678:s01e01',
        title: 'Rescued Album',
        music: { title: 'Rescued Track', artist: 'Rescued Artist' }
      },
      Readable.from([payload])
    )
    await nodeB.close()
    nodeB = null

    nodeB = await createNode({
      storage: dirB,
      tracker: channelA,
      join: true,
      bootstrap: testnet.bootstrap
    })
    assert.equal(nodeB.vaultStatus().locked, true)

    // Attempting to append while locked and not yet writable MUST throw instead of silently dropping!
    await assert.rejects(() => nodeB.append(op), /Vault is locked/i)

    // Simulate a legacy jobs.json entry marked done before the fix (unverified & absent from channel).
    const jobsFile = join(dirB, 'jobs.json')
    writeFileSync(
      jobsFile,
      JSON.stringify([
        {
          jobId: '11111111-2222-3333-4444-555555555555',
          id: op.id,
          title: op.title,
          plugin: 'http-acquire',
          channel: true,
          private: false,
          music: op.music,
          status: 'done',
          created: Date.now(),
          announce: op,
          size: op.size,
          sha256: op.sha256
        }
      ])
    )
    acq = createAcquirer(nodeB, jobsFile, { allowPrivateUrls: true })
    nodeB.onVaultUnlock(() => acq.kick())

    // Unlocking the vault auto-claims Device B AND kicks acquirer to rescue the unannounced job!
    nodeB.unlockVault({ vmkHex: setupB.vmkHex })
    const foundOnA = await waitFor(
      async () => {
        const list = await nodeA.search('yt:resc12345678:s01e01')
        return list.find((e) => e.id === 'yt:resc12345678:s01e01')
      },
      { label: 'rescued acquisition synced to Device A after unlock' }
    )
    assert.equal(foundOnA.music?.title, 'Rescued Track')
    const got = await fetchBytes(foundOnA.streamUrl)
    assert.ok(b4a.equals(got, payload))
  } finally {
    acq?.close()
    await nodeB?.close().catch(() => {})
    await nodeA?.close().catch(() => {})
    await testnet.destroy().catch(() => {})
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})
