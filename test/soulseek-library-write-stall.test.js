// A Soulseek mirror whose files were saved sat at "Saving" with a full bar for good when its library write never
// returned: the import (src/mirror.js `scanFolder` -> `ingestStream`) awaited node.append() with no limit. The mirror
// must finish in bounded time, a scan while that write still runs must not put the file a second time, and the write
// must add the track once it lands.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const u32le = (n) => {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32LE(n >>> 0, 0)
  return b
}

// A FLAC header with Vorbis comments and filler audio: enough for the tag reader that places the track.
function buildFlac(tags) {
  const enc = (s) => Buffer.from(s, 'utf8')
  const vendor = enc('peartube-slsk-stub')
  const entries = Object.entries(tags).map(([k, v]) => enc(`${k}=${v}`))
  const parts = [u32le(vendor.length), vendor, u32le(entries.length)]
  for (const e of entries) parts.push(u32le(e.length), e)
  const comment = Buffer.concat(parts)
  const len = comment.length
  const header = Buffer.from([0x84, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])
  const payload = Buffer.alloc(32 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff
  return Buffer.concat([enc('fLaC'), header, comment, payload])
}

// The addon surface the provider uses: logged in, and every download completes with a tagged track.
const fakeAddon = () => ({
  Soulseek: class {
    state() {
      return { connected: true, logged_in: true, listen_port: 50300 }
    }

    async login() {
      return { logged_in: true }
    }

    async search() {
      return []
    }

    async browse() {
      return []
    }

    async download(_user, _filename, dest, onProgress) {
      onProgress({ phase: 'transferring', bytes: 50, total: 100, speed: 5000, queue: null })
      writeFileSync(
        dest,
        buildFlac({ TRACKNUMBER: '1', TITLE: 'One', ALBUM: 'Album', ARTIST: 'Artist' })
      )
      return { path: dest, size: statSync(dest).size }
    }

    close() {}
  }
})

test(
  'a mirror whose library write stalls finishes, and the write adds the track once it lands',
  { timeout: 120_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'slsk-stall-'))
    const storage = join(dir, 'storage')
    const watchDir = join(dir, 'import')
    for (const d of [storage, watchDir]) mkdirSync(d, { recursive: true })
    const testnet = await createTestnet(3)
    const node = await createNode({ storage, bootstrap: testnet.bootstrap })
    let release = null
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const held = []
    const writes = []
    // The node as the mirror sees it: every channel write waits until the test lets it through.
    const stalling = Object.create(node)
    stalling.append = (op) => {
      held.push(op)
      const write = gate.then(() => node.append(op))
      writes.push(write)
      return write
    }
    const mirror = await createMirrorHost({
      node: stalling,
      storage,
      acquirer: null,
      watchDir,
      pollIntervalMs: 0,
      announceTimeoutMs: 200,
      slskUser: 'alice',
      slskPass: 'secret',
      soulseekOpts: { loadAddon: async () => fakeAddon() }
    })
    t.after(async () => {
      release()
      await mirror.close()
      await node.close()
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })

    let limit = null
    const res = await Promise.race([
      mirror.mirrorProvider('soulseek', {
        username: 'bob',
        files: [{ filename: '@@m\\Artist\\Album (2001)\\01 - One.flac', size: 100 }],
        wait: true
      }),
      new Promise((_resolve, reject) => {
        limit = setTimeout(
          () => reject(new Error('the mirror never finished: its library write holds it')),
          20_000
        )
      })
    ]).finally(() => clearTimeout(limit))
    const job = mirror.listProviderJobs().find((j) => j.jobId === res.jobId)
    assert.equal(job.status, 'done')
    assert.match(job.note, /appears in your library soon/)
    assert.equal(held.length, 1, 'the import wrote the track once')

    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'a scan while the write runs does not put the file again'
    )
    assert.equal(held.length, 1)

    release()
    await Promise.all(writes)
    const listed = async () => (await node.search(null)).some((e) => e.sha256 === held[0].sha256)
    for (let i = 0; i < 100 && !(await listed()); i++) await sleep(50)
    assert.ok(await listed(), 'the late write adds the track to the library')
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'and the file is recorded, so no scan imports it again'
    )
    assert.equal(held.length, 1)
  }
)
