import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPlayableLibraryEntry } from '../src/external/ids.js'

test('pickPlayableLibraryEntry warms and selects library copy when only LAN peers are connected', async () => {
  let warmed = false
  const remote = {
    key: 'channel:' + '1'.repeat(64) + '/imdb:tt15239678',
    id: 'imdb:tt15239678',
    size: 66_935_604_754,
    local: false,
    cachedBytes: 0
  }
  const raw = {
    ...remote,
    blobs: '2'.repeat(64),
    blob: { blockOffset: 0, blockLength: 127670, byteOffset: 0, byteLength: 66_935_604_754 }
  }
  const node = {
    status: () => ({ peers: 0, lanPeers: 2 }),
    findEntry: async () => raw,
    entryHealth: () => ({ peers: warmed ? 2 : 0 }),
    warm: async () => {
      warmed = true
    }
  }

  const picked = await pickPlayableLibraryEntry(node, [remote], true)
  assert.equal(
    picked,
    remote,
    'LAN-only peers must allow warming and picking the PearTube library copy'
  )
  assert.equal(warmed, true)
})
