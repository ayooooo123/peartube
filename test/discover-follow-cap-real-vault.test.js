// 200 encrypted follows plus 1 leftover plaintext follow, merged and saved with the real vault cipher, must stay
// 201 follows across restarts and an update of an existing follow, and no follow may stay on disk in plaintext.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscover } from '../src/discover.js'
import { createVaultManager } from '../src/vault.js'

const PASSPHRASE = 'follow-cap-real-vault'

const creator = (n) => {
  const channelId = `UCfollowcap${String(n).padStart(13, '0')}`
  return {
    id: `youtube:${channelId}`,
    source: 'youtube',
    name: `Cap Creator ${n}`,
    url: `https://www.youtube.com/channel/${channelId}`,
    channelId,
    avatarUrl: '',
    followedAt: 1_000 + n
  }
}

const noFetch = async () => {
  throw new Error('unexpected network fetch')
}

// One app start: a fresh vault manager that reads vault.enc from disk, unlocked, then a fresh discover.
function boot(dir) {
  const vault = createVaultManager(dir)
  vault.unlock({ passphrase: PASSPHRASE })
  const discover = createDiscover({
    storage: dir,
    fetchBytes: noFetch,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => vault.isLocked(),
    encryptAtRest: (p) => vault.encryptPayload(p),
    decryptAtRest: (e) => (e ? vault.decryptPayload(e.nonce, e.ct) : null)
  })
  return { vault, discover }
}

function assertKept(dir, { vault, discover }, expectedIds, step) {
  const listed = discover.listCreators().creators
  assert.equal(listed.length, 201, `${step}: 201 follows are listed`)
  assert.deepEqual(listed.map((c) => c.id).sort(), expectedIds, `${step}: the listed IDs are exact`)
  const envelope = JSON.parse(readFileSync(join(dir, 'discover.enc'), 'utf8'))
  const saved = vault.decryptPayload(envelope.nonce, envelope.ct).creators
  assert.deepEqual(
    saved.map((c) => c.id).sort(),
    expectedIds,
    `${step}: discover.enc holds the exact IDs`
  )
  assert.equal(existsSync(join(dir, 'discover.json')), false, `${step}: discover.json is gone`)
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
  assert.ok(
    files.some((f) => f.name === 'discover.enc'),
    `${step}: the scan reaches discover.enc`
  )
  for (const file of files) {
    const raw = readFileSync(join(file.parentPath, file.name), 'utf8')
    for (const marker of ['UCfollowcap', 'Cap Creator', 'Renamed Creator']) {
      assert.equal(
        raw.includes(marker),
        false,
        `${step}: ${file.name} has no plaintext "${marker}"`
      )
    }
  }
  return saved
}

test('real vault: 200+1 follow merge keeps 201 encrypted follows across restarts and an update', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-follow-cap-real-vault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const setupVault = createVaultManager(dir)
  setupVault.setup({
    payload: { masterSeed: '22'.repeat(32) },
    metadata: {},
    slot: { kind: 'passphrase', passphrase: PASSPHRASE, iterations: 10_000 }
  })
  const encrypted = Array.from({ length: 200 }, (_, i) => creator(i))
  const extra = creator(500)
  writeFileSync(
    join(dir, 'discover.enc'),
    JSON.stringify(setupVault.encryptPayload({ version: 1, creators: encrypted }))
  )
  writeFileSync(join(dir, 'discover.json'), JSON.stringify({ version: 1, creators: [extra] }))
  setupVault.lock()
  const expectedIds = [...encrypted, extra].map((c) => c.id).sort()
  // Control for the plaintext scan: before the merge, the leftover follow is readable and the cipher text is not.
  assert.equal(readFileSync(join(dir, 'discover.json'), 'utf8').includes('Cap Creator 500'), true)
  assert.equal(readFileSync(join(dir, 'discover.enc'), 'utf8').includes('Cap Creator'), false)

  assertKept(dir, boot(dir), expectedIds, 'merge')
  const restarted = boot(dir)
  assertKept(dir, restarted, expectedIds, 'restart')

  // Past the follow cap, an update of a follow that is already saved must still succeed.
  await restarted.discover.followCreator({
    source: 'youtube',
    channelId: extra.channelId,
    name: 'Renamed Creator',
    url: extra.url
  })
  const afterUpdate = assertKept(dir, restarted, expectedIds, 'update')
  assert.equal(afterUpdate.find((c) => c.id === extra.id).name, 'Renamed Creator')

  const final = assertKept(dir, boot(dir), expectedIds, 'second restart')
  assert.equal(final.find((c) => c.id === extra.id).name, 'Renamed Creator')
  assert.equal(final.find((c) => c.id === extra.id).followedAt, extra.followedAt)
})
