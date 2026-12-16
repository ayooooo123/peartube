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

  // The connection is up, as after a swarm flush, but the reader's bytes to the seeder wait at a gate. The
  // seeder opens the core channel only when the reader asks for it, so until the gate opens the reader has a
  // connected seeder and no ranges from it.
  const s1 = seederStore.replicate(true)
  const s2 = readerStore.replicate(false)
  let held = null
  s1.on('data', (data) => s2.write(data))
  s2.on('data', (data) => (held ? held.push(data) : s1.write(data)))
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
  held = []

  const core = readerStore.get({ key: seederCore.key })
  await core.ready()
  const seeder = s1.publicKey
  await new Promise((r) => setTimeout(r, 200))
  assert.ok(held.length > 0, 'the reader asked the seeder for the core')
  assert.equal(core.peers.length, 0, 'the seeder has not opened the core channel yet')
  assert.equal(wholePeers(core), 0, 'without its ranges the seeder counts as 0 whole peers')
  assert.equal(
    blobs.rangesKnown(core, [seeder]),
    false,
    'a connected seeder whose ranges have not arrived is not known'
  )

  // The ranges arrive. Until the reader has the channel, the sync, the ranges and the seeder's length, whole
  // peers are counted too early, so every moment that reports known ranges must also count the seeder whole.
  const early = []
  const s = held
  held = null
  for (const data of s) s1.write(data)
  for (let i = 0; i < 5000 && !(core.length === 4 && blobs.rangesKnown(core, [seeder])); i++) {
    if (blobs.rangesKnown(core, [seeder]) && wholePeers(core) === 0) early.push(core.length)
    await new Promise((r) => setImmediate(r))
  }
  assert.equal(blobs.rangesKnown(core, [seeder]), true, 'the ranges arrived')
  assert.deepEqual(early, [], 'known ranges never report the seeder as 0 whole peers')
  assert.equal(core.length, 4)
  assert.equal(wholePeers(core), 1, 'the seeder holds the whole file')

  // A peer that discovery found and connected, but that has not opened the core yet, keeps the ranges unknown.
  assert.equal(
    blobs.rangesKnown(core, [seeder, Buffer.alloc(32, 7)]),
    false,
    'a found peer without the core channel is not known'
  )
})
