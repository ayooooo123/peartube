// A publisher removes a song that a follower has streamed. The follower still holds the blob core, so it asks the
// publisher for that core again while the publisher deletes it. If the publisher opens the core during the delete,
// the new core reads a half-deleted header, Hypercore throws a TypeError for it, and the relay process stops. The test
// pauses the publisher's storage delete so the follower's request always arrives inside that window.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import hypercoreCrypto from 'hypercore-crypto'
import { createNode } from '../src/index.js'

const ID = 'music:followedremove'
const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-followed-remove-${label}-`))

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out: ${label}`)
    await delay(100)
  }
}

test(
  'remove after a follower streamed the song: the publisher never opens the core it deletes',
  { timeout: 120_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const pub = await createNode({ storage: tmp('pub'), bootstrap: testnet.bootstrap })
    const viewer = await createNode({ storage: tmp('viewer'), bootstrap: testnet.bootstrap })
    let release = () => {}
    t.after(async () => {
      release()
      await viewer.close().catch(() => {})
      await pub.close().catch(() => {})
      await testnet.destroy()
    })

    const song = randomBytes(256 * 1024)
    const published = await pub.publish({ id: ID, title: 'Followed Remove' }, Readable.from([song]))
    const channel = pub.status().channel
    await viewer.addSource(channel)
    await until(
      async () => (await viewer.search(ID)).length === 1,
      30_000,
      'the follower syncs the song'
    )
    const streamed = await viewer.blobCore(published.blobs, { sourceKey: channel })
    const first = await streamed.get(0, { timeout: 30_000 })
    assert.ok(b4a.equals(first, song.subarray(0, first.length)), 'the follower streams the song')

    // Pause the publisher's storage delete and record every storage lookup of the song's core while it waits.
    const storage = pub.store.storage
    const discHex = b4a.toString(
      hypercoreCrypto.discoveryKey(b4a.from(published.blobs, 'hex')),
      'hex'
    )
    const gate = new Promise((resolve) => {
      release = resolve
    })
    let deleting = null
    const reached = new Promise((resolve) => {
      deleting = resolve
    })
    let paused = false
    const lookups = []
    const deleteCore = storage.deleteCore
    storage.deleteCore = async function (ptr) {
      storage.deleteCore = deleteCore
      paused = true
      deleting()
      await gate
      paused = false
      return deleteCore.call(this, ptr)
    }
    for (const method of ['hasCore', 'resumeCore']) {
      const original = storage[method]
      storage[method] = function (discoveryKey, ...rest) {
        if (paused && discoveryKey && b4a.toString(discoveryKey, 'hex') === discHex)
          lookups.push(method)
        return original.call(this, discoveryKey, ...rest)
      }
    }

    const [{ key }] = await pub.search(ID)
    const removing = pub.remove(key)
    await reached
    // The follower still holds the core and asks for it again once the publisher's copy closes.
    await delay(1500)
    const seen = [...lookups]
    release()
    await removing

    assert.deepEqual(seen, [], 'the publisher opened the core it was deleting')
    assert.equal((await pub.search(ID)).length, 0, 'the song leaves the publisher')
    await until(
      async () => (await viewer.search(ID)).length === 0,
      30_000,
      'the song leaves the follower'
    )
  }
)
