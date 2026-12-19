// The Soulseek addon drops the pending replies of a client it closes. A settings change closes the client, so the
// browse, search and download waiting on it must end, and a retry must ask again on the new connection, rather than
// wait forever on the closed one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSoulseekPlugin } from '../src/providers/soulseek.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TRACK = '@@m\\Artist\\Album (2001)\\01 - One.flac'

// Resolves to `{ value }`, `{ err }`, or `{ pending: true }` when `p` has not settled within `ms`.
async function settled(p, ms) {
  let timer = null
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ pending: true }), ms)
  })
  try {
    return await Promise.race([
      p.then(
        (value) => ({ value }),
        (err) => ({ err })
      ),
      late
    ])
  } finally {
    clearTimeout(timer)
  }
}

// The first connection never answers, like the addon after `close()`; later ones answer at once.
function fakeAddon(clients) {
  class Soulseek {
    constructor() {
      this.index = clients.push(this) - 1
      this.browses = 0
    }

    state() {
      return { connected: true, logged_in: true, listen_port: 50300 }
    }

    async login() {
      return { logged_in: true }
    }

    search() {
      return this.index === 0 ? new Promise(() => {}) : Promise.resolve([])
    }

    browse(user) {
      this.browses++
      if (this.index === 0) return new Promise(() => {})
      return Promise.resolve([
        { username: user, slots: true, queue: 0, filename: TRACK, size: 100 }
      ])
    }

    download(user, filename, dest, onProgress) {
      // A queue place counts as an answer, so the job's own watchdog keeps waiting: only the close can end it.
      onProgress({ phase: 'queued', bytes: 0, total: 100, speed: 0, queue: 3 })
      if (this.index === 0) return new Promise(() => {})
      writeFileSync(dest, Buffer.alloc(100, 1))
      return Promise.resolve({ path: dest, size: statSync(dest).size })
    }

    close() {}
  }
  return { Soulseek }
}

test('a settings change ends the closed connection’s pending browse, search and download, and a retry asks again', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'slsk-reconf-'))
  const clients = []
  const plug = createSoulseekPlugin({
    node: { accountKey: 'alice' },
    storage: tmp,
    slskUser: 'alice',
    slskPass: 'secret',
    loadAddon: async () => fakeAddon(clients)
  })
  // The job watchdog is unref'd and the fake holds no socket: keep the loop open for the test's length.
  const keepAlive = setInterval(() => {}, 1000)
  try {
    const browsing = plug.browse({ username: 'bob' })
    const searching = plug.search({ query: 'album' })
    const mirroring = plug.mirror({
      username: 'bob',
      files: [{ filename: TRACK, size: 100 }],
      wait: true
    })
    for (let i = 0; i < 100; i++) {
      if (clients[0]?.browses && plug.listJobs()[0]?.queuePlace === 3) break
      await sleep(10)
    }
    assert.equal(clients[0].browses, 1, 'the browse reached the first connection')
    assert.equal(plug.listJobs()[0].queuePlace, 3, 'the download is waiting in the peer’s queue')

    plug.configure({ slskUser: 'carol', slskPass: 'other' })
    const browse = await settled(browsing, 1000)
    assert.ok(
      !browse.pending,
      'the browse on the closed connection ends within 1 s of the settings change'
    )
    assert.equal(browse.err?.reason, 'session-closed')
    assert.equal(browse.err?.status, 503)
    const search = await settled(searching, 1000)
    assert.ok(
      !search.pending,
      'the search on the closed connection ends within 1 s of the settings change'
    )
    assert.equal(search.err?.reason, 'session-closed')
    assert.equal(search.err?.status, 503)

    const retry = await settled(plug.browse({ username: 'bob' }), 1000)
    assert.ok(!retry.pending, 'a retried browse is not handed the closed connection’s request')
    assert.equal(retry.value?.cached, false)
    assert.equal(retry.value?.tracks, 1)
    assert.equal(clients.length, 2, 'the retry signs in on a new connection')
    assert.equal(clients[1].browses, 1, 'the retry asks the new connection')

    // The download starts again on the new connection after the job's short retry wait.
    const mirror = await settled(mirroring, 10_000)
    assert.ok(!mirror.pending, 'the download on the closed connection does not hang the mirror')
    assert.equal(mirror.err, undefined)
    assert.equal(mirror.value?.placed?.file, '01 - One.flac')
  } finally {
    clearInterval(keepAlive)
    await plug.stop()
    rmSync(tmp, { recursive: true, force: true })
  }
})
