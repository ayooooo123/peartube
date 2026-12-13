// A Soulseek mirror whose files were saved sat at "Saving" with a full bar for good when its library write never
// returned: the import (src/mirror.js `scanFolder` -> `ingestStream`) awaited node.append() with no limit. The job
// must show why within bounded time, must not claim "done" before the track is in the library, and must not
// download the album again. A write that lands finishes the job; one that fails, or never lands before the app
// closes, leaves the saved file for the next import.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(ok, what, ms = 10_000) {
  const end = Date.now() + ms
  while (!(await ok()) && Date.now() < end) await sleep(25)
  assert.ok(await ok(), what)
}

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

// The addon surface the provider uses. A download of `@@m\Artist\<Album> (<Year>)\<NN> - <Title>.flac` completes
// with those tags, so each album lands in its own folder.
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

    async download(_user, filename, dest, onProgress) {
      const [, album, year, track, title] = filename.match(
        /\\([^\\]+) \((\d{4})\)\\(\d+) - ([^\\]+)\.flac$/
      )
      onProgress({ phase: 'transferring', bytes: 50, total: 100, speed: 5000, queue: null })
      const tags = { TRACKNUMBER: track, TITLE: title, ALBUM: album, ARTIST: 'Artist', DATE: year }
      writeFileSync(dest, buildFlac(tags))
      return { path: dest, size: statSync(dest).size }
    }

    close() {}
  }
})

test(
  'a mirror whose library write stalls stays open with its reason until the track is in the library',
  { timeout: 180_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'slsk-stall-'))
    const storage = join(dir, 'storage')
    const watchDir = join(dir, 'import')
    for (const d of [storage, watchDir]) mkdirSync(d, { recursive: true })
    const testnet = await createTestnet(3)
    const node = await createNode({ storage, bootstrap: testnet.bootstrap })

    // The node as the mirror sees it. `hold`: a write waits until the test releases it (or never). `fail`: a write
    // fails after the limit. `pass`: writes go straight through.
    let mode = 'hold'
    const held = []
    const stalling = Object.create(node)
    stalling.append = (op) => {
      if (mode === 'pass') return node.append(op)
      const entry = { op }
      held.push(entry)
      if (mode === 'fail')
        return sleep(600).then(() => Promise.reject(new Error('Vault is locked')))
      entry.write = new Promise((resolve) => {
        entry.release = resolve
      }).then(() => node.append(op))
      return entry.write
    }
    const host = () =>
      createMirrorHost({
        node: stalling,
        storage,
        acquirer: null,
        watchDir,
        pollIntervalMs: 0,
        announceTimeoutMs: 200,
        slskUser: 'alice',
        slskPass: 'secret',
        soulseekOpts: { persistJobs: true, loadAddon: async () => fakeAddon() }
      })
    let mirror = await host()
    t.after(async () => {
      await mirror.close()
      await node.close()
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })

    const inLibrary = async (op) => (await node.search(null)).some((e) => e.sha256 === op.sha256)
    const mirrorAlbum = async (album) => {
      let limit = null
      const res = await Promise.race([
        mirror.mirrorProvider('soulseek', {
          username: 'bob',
          files: [{ filename: `@@m\\Artist\\${album} (2001)\\01 - One.flac`, size: 100 }],
          wait: true
        }),
        new Promise((_resolve, reject) => {
          limit = setTimeout(
            () => reject(new Error('the mirror never answered: its library write holds it')),
            20_000
          )
        })
      ]).finally(() => clearTimeout(limit))
      return res.jobId
    }
    const job = (jobId) => mirror.getProviderJob(jobId)

    // 1. The write stalls, then lands.
    const first = await mirrorAlbum('First')
    assert.equal(held.length, 1, 'the import wrote the track once')
    assert.equal(job(first).status, 'announcing', 'not done while the track is not in the library')
    assert.equal(job(first).phase, 'importing')
    assert.match(job(first).error, /took over 1 s/)
    await sleep(1_000)
    assert.equal(
      job(first).status,
      'announcing',
      'still open, still not done, after five times the limit'
    )
    assert.equal(job(first).retryable, undefined, 'a Retry would download the album a second time')
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'a scan while the write runs does not put it again'
    )
    assert.equal(held.length, 1)
    held[0].release()
    await until(() => job(first).status === 'done', 'the late write finishes the job')
    assert.equal(job(first).error, null)
    assert.deepEqual(job(first).sha256s, [held[0].op.sha256])
    assert.ok(await inLibrary(held[0].op), 'and the track is in the library')
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'the file is recorded: no scan imports it again'
    )

    // 2. The write fails after the limit: the job fails without a Retry that downloads again, and the next import adds
    // the saved file.
    mode = 'fail'
    const second = await mirrorAlbum('Second')
    await until(() => job(second).status === 'failed', 'a failed late write fails the job')
    assert.match(job(second).error, /next import adds it/)
    assert.equal(job(second).retryable, undefined)
    assert.equal(
      mirror.retryProviderJob(second).status,
      'failed',
      'Retry does not download it again'
    )
    mode = 'pass'
    const secondImport = await mirror.run('watch-dir')
    assert.equal(secondImport.ingested, 1, 'the next import adds the saved file')
    assert.ok(await inLibrary(secondImport.items[0]))

    // 3. The write never lands before the app closes: after a restart the job says so, offers no Retry that
    // downloads again, and the next import adds the saved file.
    mode = 'hold'
    const third = await mirrorAlbum('Third')
    assert.equal(job(third).status, 'announcing')
    await mirror.close()
    mode = 'pass'
    mirror = await host()
    assert.equal(job(third).status, 'failed')
    assert.match(job(third).error, /closed before the file reached the library/)
    assert.equal(job(third).retryable, undefined)
    // The reopened host imports on start, so this run may find the folder busy or the file already added.
    const neverLanded = held.at(-1).op
    await until(async () => {
      await mirror.run('watch-dir')
      return inLibrary(neverLanded)
    }, 'the next import adds the file whose write never landed')
  }
)
