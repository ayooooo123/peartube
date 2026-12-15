import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'

const OPTS = { bootstrap: [], worklet: true, streamServer: false }
const SEED_A = 'ab'.repeat(32)
const SEED_B = 'cd'.repeat(32)

const announce = (id, title) => ({
  type: 'announce',
  id,
  title,
  blobs: 'a'.repeat(64),
  blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1024 },
  size: 1024,
  sha256: 'd'.repeat(64)
})

// A channel that a build before #769 founded and wrote to, left in `trackers/<folder>`.
async function oldChannel(trackers, folderFor) {
  const pending = join(trackers, 'pending')
  const n = await createNode({ storage: pending, ...OPTS })
  const key = n.status().channel
  await n.append(announce('music:old', 'Old song'))
  await n.close()
  const dir = join(trackers, folderFor(key))
  renameSync(pending, dir)
  return { key, dir }
}

test('the old channel folder moves into node/ and the node can still write', async (t) => {
  const { adoptLegacyNodeStore } = await import('../worklet/helpers.js')
  assert.equal(typeof adoptLegacyNodeStore, 'function')
  const root = mkdtempSync(join(tmpdir(), 'pt-legacy-node-'))
  const open = []
  t.after(async () => {
    for (const n of open) await n.close().catch(() => {})
    rmSync(root, { recursive: true, force: true })
  })
  const trackers = join(root, 'trackers')
  const own = await oldChannel(trackers, (key) => key)
  const other = await oldChannel(trackers, () => 'channels-v2')

  // Control: a fresh store mints a new seed, and that seed cannot write to the channel that the settings name.
  const fresh = await createNode({ storage: join(root, 'fresh'), tracker: own.key, ...OPTS })
  open.push(fresh)
  await assert.rejects(
    fresh.append(announce('music:new', 'New song'), { unadmittedWaitMs: 1000 }),
    { code: 'CHANNEL_NOT_WRITABLE' }
  )

  const nodeDir = join(root, 'node')
  mkdirSync(nodeDir) // iOS creates node/ before the first start.
  assert.equal(adoptLegacyNodeStore(nodeDir, { tracker: own.key }), own.dir)
  assert.equal(existsSync(own.dir), false)
  assert.equal(existsSync(join(other.dir, 'corestore')), true, "another account's folder stays")

  const n = await createNode({ storage: nodeDir, tracker: own.key, ...OPTS })
  open.push(n)
  assert.equal(n.status().channel, own.key)
  assert.ok((await n.search('music:old')).some((e) => e.title === 'Old song'))
  await n.append(announce('music:new', 'New song'), { unadmittedWaitMs: 5000 })
  assert.ok((await n.search('music:new')).some((e) => e.title === 'New song'))

  // A store in use is never replaced.
  assert.equal(adoptLegacyNodeStore(nodeDir, { tracker: other.key }), null)
  assert.equal(existsSync(join(other.dir, 'corestore')), true)
})

test('without a channel folder, only the old folder of this account moves', async () => {
  const { adoptLegacyNodeStore } = await import('../worklet/helpers.js')
  assert.equal(typeof adoptLegacyNodeStore, 'function')
  const root = mkdtempSync(join(tmpdir(), 'pt-legacy-node-'))
  try {
    const trackers = join(root, 'trackers')
    const oldStore = (name, masterSeed) => {
      const dir = join(trackers, name)
      mkdirSync(join(dir, 'corestore'), { recursive: true })
      writeFileSync(join(dir, 'identity.json'), JSON.stringify({ masterSeed, founded: '' }))
      return dir
    }
    const a = oldStore('channels-v2', SEED_A)
    const b = oldStore('linked', SEED_B)
    const nodeDir = join(root, 'node')

    // Two accounts and nothing to choose by: neither folder moves.
    assert.equal(adoptLegacyNodeStore(nodeDir), null)
    assert.ok(existsSync(a) && existsSync(b))

    // The seed names the account, not the folder.
    assert.equal(adoptLegacyNodeStore(nodeDir, { masterSeed: SEED_B }), b)
    assert.ok(existsSync(join(nodeDir, 'corestore')))
    assert.ok(existsSync(a))

    // With one old account left, it moves without a tracker or a seed.
    rmSync(nodeDir, { recursive: true })
    assert.equal(adoptLegacyNodeStore(nodeDir), a)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
