import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import * as blobs from '../src/node/blobs.js'

// The count of whole peers that entryHealth reports.
const wholePeers = (core) =>
  core.peers.filter((p) => core.length > 0 && p.remoteContiguousLength >= core.length).length

const turn = () => new Promise((resolve) => setImmediate(resolve))

test('a seeder whose ranges have not arrived is not counted as known: 0 whole peers is no verdict yet', async (t) => {
  assert.equal(typeof blobs.rangesKnown, 'function', 'blobs exports rangesKnown')
  const dirs = [
    mkdtempSync(join(tmpdir(), 'pt-ranges-')),
    mkdtempSync(join(tmpdir(), 'pt-ranges-'))
  ]
  const seederStore = new Corestore(dirs[0])
  const readerStore = new Corestore(dirs[1])
  const seederCore = seederStore.get({ name: 'blob' })
  await seederCore.ready()
  await seederCore.append([Buffer.from('a'), Buffer.from('b'), Buffer.from('c'), Buffer.from('d')])

  // The connection is up, as after a swarm flush. From then on the seeder's frames wait in a queue, and the test
  // delivers them one at a time with event-loop turns between, as a slow link would: the seeder's channel open, its
  // sync, and its ranges each can arrive alone.
  const s1 = seederStore.replicate(true)
  const s2 = readerStore.replicate(false)
  let queue = null
  s1.on('data', (data) => (queue ? queue.push(data) : s2.write(data)))
  s2.on('data', (data) => s1.write(data))
  s1.on('error', () => {})
  s2.on('error', () => {})
  t.after(async () => {
    s1.destroy()
    s2.destroy()
    await seederStore.close()
    await readerStore.close()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  await Promise.all([s1.opened, s2.opened])
  queue = []

  const core = readerStore.get({ key: seederCore.key })
  await core.ready()
  const seeder = s1.publicKey
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(queue.length > 0, 'the seeder answered the request for the core')
  assert.equal(core.peers.length, 0, 'the seeder channel is not open on the reader yet')
  assert.equal(
    blobs.rangesKnown(core, [seeder]),
    false,
    'a connected seeder whose ranges have not arrived is not known'
  )

  // At every turn: a moment where known ranges count the seeder as 0 whole peers would hide a playable entry.
  const early = []
  let unsynced = 0
  let syncedWithoutRanges = 0
  const sample = () => {
    const [peer] = core.peers
    if (peer && !peer.remoteSynced) {
      unsynced++
      if (blobs.rangesKnown(core, [seeder])) early.push('before sync')
    }
    if (peer?.remoteSynced && peer.remoteContiguousLength === 0) syncedWithoutRanges++
    if (blobs.rangesKnown(core, [seeder]) && wholePeers(core) === 0) early.push(core.length)
  }
  for (let i = 0; i < 5000 && !(core.length === 4 && blobs.rangesKnown(core, [seeder])); i++) {
    if (queue.length > 0) s2.write(queue.shift())
    for (let j = 0; j < 3; j++) {
      sample()
      await turn()
    }
  }
  queue = null
  assert.ok(unsynced > 0, 'the seeder channel opened before its sync arrived')
  assert.equal(syncedWithoutRanges, 0, 'Hypercore delivers the first ranges with the sync')
  assert.deepEqual(early, [], 'known ranges never report the seeder as 0 whole peers')
  assert.equal(core.length, 4)
  assert.equal(blobs.rangesKnown(core, [seeder]), true, 'the ranges arrived')
  assert.equal(wholePeers(core), 1, 'the seeder holds the whole file')

  // A peer that discovery found and connected, but that has not opened the core yet, keeps the ranges unknown.
  assert.equal(
    blobs.rangesKnown(core, [seeder, Buffer.alloc(32, 7)]),
    false,
    'a found peer without the core channel is not known'
  )
})
