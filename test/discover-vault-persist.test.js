import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accountMergePlan, canonicalizeAccountWrite } from '../src/account-sync.js'
import { createDiscover } from '../src/discover.js'
import { createVaultManager } from '../src/vault.js'

const YT_CHAN = 'UCSJ4gkVC6NrvII8umztf0Ow'

test('vaulted discover persists creators in encrypted discover.enc across restarts and migrates legacy discover.json', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'discover-vault-enc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const noFetch = async () => {
    throw new Error('unexpected network fetch')
  }

  const plain = createDiscover({ storage: dir, fetchBytes: noFetch })
  await plain.followCreator({
    source: 'youtube',
    channelId: YT_CHAN,
    name: 'Lofi Girl',
    url: `https://www.youtube.com/channel/${YT_CHAN}`,
    handle: '@LofiGirl'
  })
  assert.equal(existsSync(join(dir, 'discover.json')), true)

  const vault = createVaultManager(dir)
  vault.setup({
    payload: { masterSeed: '11'.repeat(32) },
    metadata: {},
    slot: { kind: 'passphrase', passphrase: 'discover-vault-pass', iterations: 10_000 }
  })
  vault.lock()

  const lockedBoot = createDiscover({
    storage: dir,
    fetchBytes: noFetch,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => vault.isLocked(),
    encryptAtRest: (p) => vault.encryptPayload(p),
    decryptAtRest: (e) => (e ? vault.decryptPayload(e.nonce, e.ct) : null)
  })
  assert.deepEqual(lockedBoot.listCreators().creators, [])
  assert.equal(existsSync(join(dir, 'discover.json')), true)

  vault.unlock({ passphrase: 'discover-vault-pass' })
  assert.equal(lockedBoot.reloadFromVault(), true)
  assert.equal(lockedBoot.listCreators().creators.length, 1)
  assert.equal(lockedBoot.listCreators().creators[0].name, 'Lofi Girl')
  assert.equal(existsSync(join(dir, 'discover.json')), false)
  assert.equal(existsSync(join(dir, 'discover.enc')), true)
  assert.equal(statSync(join(dir, 'discover.enc')).mode & 0o777, 0o600)
  const encRaw = readFileSync(join(dir, 'discover.enc'), 'utf8')
  assert.equal(encRaw.includes('Lofi Girl'), false)
  assert.equal(encRaw.includes(YT_CHAN), false)

  await lockedBoot.followCreator({
    source: 'rumble',
    id: 'rumble:c/CreatorOne',
    name: 'Creator One',
    url: 'https://rumble.com/c/CreatorOne',
    followedAt: 1_764_000_123_000
  })
  assert.equal(lockedBoot.listCreators().creators.length, 2)
  lockedBoot.clearForVaultLock()
  assert.deepEqual(lockedBoot.listCreators().creators, [])

  const vaultAfterUpdate = createVaultManager(dir)
  const afterUpdate = createDiscover({
    storage: dir,
    fetchBytes: noFetch,
    isVaultConfigured: () => vaultAfterUpdate.isConfigured(),
    isVaultLocked: () => vaultAfterUpdate.isLocked(),
    encryptAtRest: (p) => vaultAfterUpdate.encryptPayload(p),
    decryptAtRest: (e) => (e ? vaultAfterUpdate.decryptPayload(e.nonce, e.ct) : null)
  })
  assert.deepEqual(afterUpdate.listCreators().creators, [])
  vaultAfterUpdate.unlock({ passphrase: 'discover-vault-pass' })
  assert.equal(afterUpdate.reloadFromVault(), true)
  const restored = afterUpdate.listCreators().creators
  assert.equal(restored.length, 2)
  assert.equal(
    restored.some((c) => c.id === `youtube:${YT_CHAN}` && c.name === 'Lofi Girl'),
    true
  )
  assert.equal(
    restored.some((c) => c.id === 'rumble:c/CreatorOne' && c.followedAt === 1_764_000_123_000),
    true
  )
})

test('accountMergePlan preserves discover channelId and deduplicates source-prefixed local creator ids', () => {
  const localSnapshot = {
    discoverCreators: [
      {
        source: 'youtube',
        id: 'youtube:UC_EXISTING',
        channelId: 'UC_EXISTING',
        url: 'https://www.youtube.com/channel/UC_EXISTING',
        name: 'Existing'
      }
    ]
  }
  const remoteState = {
    discoverCreators: [
      {
        source: 'youtube',
        id: 'UC_EXISTING',
        channelId: 'UC_EXISTING',
        url: 'https://www.youtube.com/channel/UC_EXISTING',
        name: 'Existing'
      },
      {
        source: 'rumble',
        id: 'rumble:c/CreatorTwo',
        channelId: 'c/CreatorTwo',
        url: 'https://rumble.com/c/CreatorTwo',
        name: 'Creator Two',
        addedAt: 1_700_000_500_000
      }
    ],
    tombstones: {}
  }
  const plan = accountMergePlan(localSnapshot, remoteState)
  assert.equal(plan.discoverCreators.follow.length, 1)
  assert.equal(plan.discoverCreators.follow[0].source, 'rumble')
  assert.equal(plan.discoverCreators.follow[0].channelId, 'c/CreatorTwo')
  assert.equal(plan.discoverCreators.follow[0].name, 'Creator Two')
})

test('canonicalizeAccountWrite preserves discover channelId and avatarUrl for offline restores', () => {
  const out = canonicalizeAccountWrite('discover:youtube:UC999', {
    source: 'youtube',
    id: 'youtube:UC999',
    channelId: 'UC999',
    avatarUrl: 'https://img.example/avatar.jpg',
    name: 'Offline Follow',
    url: 'https://www.youtube.com/channel/UC999',
    addedAt: 1_764_000_666_000
  })
  assert.equal(out.key, 'discover:youtube:UC999')
  assert.equal(out.value.channelId, 'UC999')
  assert.equal(out.value.avatarUrl, 'https://img.example/avatar.jpg')
})
