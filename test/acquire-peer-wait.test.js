// Saving a torrent on a phone sat at "Downloading 0%" and then failed, again and again: the save read the engine's stream
// with the 30 s stall timeout meant for HTTP hosts, so a first piece that took longer than that to come from peers
// failed the attempt, and each retry reopened the stream after the engine had paused the torrent and dropped its peers.
// The table drives the real in-process torrent stream (`openTorrentAcquireStream`, its HTTP branch) against a fake
// engine and pins what the job shows in each state, and that no open (the first or a Range reopen after a drop)
// is retried once its peer wait ran out.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcquirer } from '../src/acquire.js'
import { openTorrentAcquireStream } from '../src/external/embedded-torrent.js'

const STALL = 100
const PEER_WAIT = 2_000
const FIRST_PIECE_AT = 800
const SIZE = 8

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, ms) {
  const until = Date.now() + ms
  for (;;) {
    const value = check()
    if (value || Date.now() > until) return value
    await sleep(20)
  }
}

// The engine's `/stream/<session>` answers as a torrent in each state would.
function fakeEngine() {
  const opens = new Map()
  const server = createServer((req, res) => {
    const session = decodeURIComponent(req.url.split('/').pop())
    opens.set(session, (opens.get(session) || 0) + 1)
    const head = () =>
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
    if (session === 'no-metadata') return // no peer sent the metadata: no answer at all
    if (session === 'partial-drop' && opens.get(session) > 1) return // the Range reopen: the peers are gone
    if (session === 'invalid-magnet') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid magnet link' }))
      return
    }
    head()
    res.flushHeaders()
    if (session === 'partial-drop') {
      res.write(Buffer.alloc(SIZE / 2, 1))
      setTimeout(() => res.destroy(), 50)
    }
    if (session === 'slow-first-piece') {
      setTimeout(() => res.write(Buffer.alloc(SIZE / 2, 1)), FIRST_PIECE_AT)
      setTimeout(() => res.end(Buffer.alloc(SIZE / 2, 2)), FIRST_PIECE_AT + 500)
    }
    // 'no-pieces': headers, then nothing.
  })
  return { server, opens }
}

function fakeNode() {
  return {
    closing: false,
    async put(meta, factory, onProgress) {
      let bytes = 0
      for await (const chunk of await factory(0)) {
        bytes += chunk.byteLength
        onProgress(bytes)
      }
      return {
        id: meta.id,
        size: bytes,
        sha256: 'a'.repeat(64),
        blobs: 'b'.repeat(64),
        blob: { blockOffset: 0 }
      }
    },
    async append() {},
    async dropStore() {},
    async keepCopy() {}
  }
}

const finding = { status: 'running', phase: 'finding-peers', error: null }
const findingNote = /^Finding BitTorrent peers · waited \d+s$/
const noPeers = `No BitTorrent peer sent data in ${PEER_WAIT / 1000}s`

const rows = [
  {
    name: 'no metadata yet',
    session: 'no-metadata',
    waiting: { ...finding, note: findingNote },
    end: { status: 'failed', error: noPeers }
  },
  {
    name: 'metadata but no pieces',
    session: 'no-pieces',
    waiting: { ...finding, total: SIZE, bytes: 0, note: findingNote },
    end: { status: 'failed', error: noPeers }
  },
  {
    name: 'slow first piece',
    session: 'slow-first-piece',
    waiting: { ...finding, total: SIZE, bytes: 0, note: findingNote },
    flowing: {
      status: 'running',
      phase: null,
      error: null,
      note: /^\d+ B\/s from BitTorrent peers$/
    },
    end: { status: 'done', error: null }
  },
  {
    // Half the file, then the connection drops; the Range reopen waits for a peer that never comes.
    name: 'partial transfer, then no peer',
    session: 'partial-drop',
    waiting: { status: 'running', error: null },
    end: { status: 'failed', error: noPeers },
    opens: 2
  },
  {
    name: 'invalid magnet',
    session: 'invalid-magnet',
    waiting: { status: 'failed', error: 'Source answered 400' },
    end: { status: 'failed', error: 'Source answered 400' }
  }
]

const shows = (job, want) =>
  Object.entries(want).every(([key, value]) =>
    value instanceof RegExp ? value.test(String(job[key])) : (job[key] ?? null) === value
  )

function assertShows(job, want, label) {
  for (const [key, value] of Object.entries(want)) {
    if (value instanceof RegExp) assert.match(String(job[key]), value, `${label}: ${key}`)
    else assert.equal(job[key] ?? null, value, `${label}: ${key}`)
  }
}

test(
  'a BitTorrent save shows why it waits and never reconnects in a loop',
  { timeout: 20_000 },
  async (t) => {
    const { server, opens } = fakeEngine()
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const dir = mkdtempSync(join(tmpdir(), 'peartube-peer-wait-'))
    const acquirer = createAcquirer(fakeNode(), join(dir, 'jobs.json'), {
      concurrency: rows.length,
      stallTimeout: STALL,
      peerWaitTimeout: PEER_WAIT,
      openInternalStream: (url, headers, controller) =>
        openTorrentAcquireStream({
          resolved: { sessionId: url.split('/').pop(), httpPort: port, sizeBytes: SIZE },
          headers,
          controller
        })
    })
    t.after(() => {
      acquirer.close()
      server.closeAllConnections?.()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const ids = new Map()
    for (const row of rows) {
      const job = acquirer.add({
        id: `torrent:${row.session}`,
        title: row.name,
        source: { url: `http://peartube.internal/external/stream/${row.session}` }
      })
      ids.set(row, job.jobId)
    }
    const jobOf = (row) => acquirer.get(ids.get(row))

    // A fixed sleep is timing-fragile: a loaded host can stretch it past the peer wait, and the wait state is
    // then already gone. Poll for it instead, bounded by the leash, and assert the state in the same tick.
    await waitFor(() => rows.every((row) => shows(jobOf(row), row.waiting)), PEER_WAIT)
    for (const row of rows) assertShows(jobOf(row), row.waiting, `${row.name} while waiting`)

    // The first piece lands on the reader opened at the start, and the job shows the rate instead.
    const slow = rows.find((r) => r.flowing)
    const flowing = await waitFor(
      () => (jobOf(slow).bytes > 0 ? jobOf(slow) : null),
      FIRST_PIECE_AT * 3
    )
    assert.ok(flowing, 'the slow first piece arrives on the open reader')
    assertShows(flowing, slow.flowing, `${slow.name} once bytes flow`)
    assert.ok(flowing.speed > 0, `${slow.name}: speed`)

    await waitFor(() => rows.every((row) => jobOf(row).status === row.end.status), PEER_WAIT * 3)
    for (const row of rows) {
      assertShows(jobOf(row), row.end, `${row.name} at the end`)
      const want = row.opens ?? 1
      assert.equal(
        opens.get(row.session),
        want,
        `${row.name}: the engine stream is opened ${want}x`
      )
    }
  }
)

// Real I/O (the jobs file) still runs while setTimeout is faked: poll on setImmediate against the real clock.
async function until(check, ms = 5_000) {
  const deadline = Date.now() + ms
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve))
}

test('a BitTorrent wait that ran out ends the save: no silent re-run', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let opens = 0
  const dir = mkdtempSync(join(tmpdir(), 'peartube-peer-wait-'))
  const acquirer = createAcquirer(fakeNode(), join(dir, 'jobs.json'), {
    peerWaitTimeout: PEER_WAIT,
    // No peer ever sends the torrent's metadata, so the engine never answers.
    openInternalStream: () => {
      opens++
      return new Promise(() => {})
    }
  })
  t.after(() => {
    acquirer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { jobId } = acquirer.add({
    id: 'torrent:no-metadata',
    title: 'no peers',
    source: { url: 'http://peartube.internal/external/stream/no-metadata' }
  })
  await until(() => opens === 1)
  assert.equal(opens, 1, 'the save opens the engine stream')

  t.mock.timers.tick(PEER_WAIT)
  await until(() => acquirer.get(jobId).status === 'failed')
  assertShows(acquirer.get(jobId), { status: 'failed', error: noPeers }, 'when the wait runs out')

  // Past the longest retry timer (5 min): the job stays failed with its reason and opens nothing again.
  t.mock.timers.tick(300_000)
  // A retry would requeue within a few event loop turns; half a second is ample.
  await until(() => opens > 1 || acquirer.get(jobId).status !== 'failed', 500)
  assertShows(acquirer.get(jobId), { status: 'failed', error: noPeers }, 'past the retry timer')
  assert.equal(opens, 1, 'no second attempt opens the engine stream')
})
