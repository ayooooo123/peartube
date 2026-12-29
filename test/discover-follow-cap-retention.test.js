// A vault merge of discover.enc and a leftover discover.json must keep every follow, even past the follow cap,
// and must not leave the follows in plaintext.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscoverStore } from '../src/discover-store.js'

// Stand-in for the vault AEAD: these tests check which follows reach disk, not the cipher.
const encryptAtRest = (obj) => ({ nonce: '00', ct: JSON.stringify(obj) })
const decryptAtRest = (env) => JSON.parse(env.ct)

const creator = (n) => {
  const channelId = `UC${String(n).padStart(22, '0')}`
  return {
    id: `youtube:${channelId}`,
    source: 'youtube',
    name: `Creator ${n}`,
    url: `https://www.youtube.com/channel/${channelId}`,
    channelId,
    avatarUrl: '',
    followedAt: 1_000 + n
  }
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-follow-cap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const encrypted = Array.from({ length: 200 }, (_, i) => creator(i))
  const extra = creator(500)
  writeFileSync(
    join(dir, 'discover.enc'),
    JSON.stringify(encryptAtRest({ version: 1, creators: encrypted }))
  )
  writeFileSync(join(dir, 'discover.json'), JSON.stringify({ version: 1, creators: [extra] }))
  const vault = { locked: false }
  const store = createDiscoverStore({
    storage: dir,
    isVaultConfigured: () => true,
    isVaultLocked: () => vault.locked,
    encryptAtRest,
    decryptAtRest
  })
  const expectedIds = [...encrypted, extra].map((c) => c.id).sort()
  const encryptedIds = () =>
    decryptAtRest(JSON.parse(readFileSync(join(dir, 'discover.enc'), 'utf8')))
      .creators.map((c) => c.id)
      .sort()
  return { dir, vault, store, expectedIds, encryptedIds }
}

function assertKeptEncrypted({ dir, expectedIds, encryptedIds }, loaded) {
  assert.deepEqual(
    loaded.map((c) => c.id).sort(),
    expectedIds,
    'every follow stays in the loaded list'
  )
  assert.deepEqual(encryptedIds(), expectedIds, 'every follow is saved in discover.enc')
  assert.equal(existsSync(join(dir, 'discover.json')), false, 'no follow stays in plaintext')
}

test('boot merge past the follow cap keeps every follow encrypted', (t) => {
  const fx = fixture(t)
  assertKeptEncrypted(fx, fx.store.loadInitial())
})

// The desktop app sets the list of an account aside and puts it back later, but never over another file.
test('an empty list makes no new file, and an existing one is still replaced', (t) => {
  const { dir, vault, store } = fixture(t)
  const enc = join(dir, 'discover.enc')
  rmSync(enc)
  rmSync(join(dir, 'discover.json'))
  assert.deepEqual(store.loadInitial(), [])
  assert.deepEqual(store.loadForVaultUnlock([]), [])
  assert.equal(vault.locked, false)
  assert.equal(existsSync(enc), false)
  writeFileSync(join(dir, 'discover.json'), JSON.stringify({ version: 1, creators: [] }))
  store.loadInitial()
  assert.deepEqual([existsSync(enc), existsSync(join(dir, 'discover.json'))], [true, false])
})

test('unlock merge past the follow cap keeps every follow encrypted', (t) => {
  const fx = fixture(t)
  fx.vault.locked = true
  assert.deepEqual(fx.store.loadInitial(), [])
  fx.vault.locked = false
  assertKeptEncrypted(fx, fx.store.loadForVaultUnlock([]))
})
