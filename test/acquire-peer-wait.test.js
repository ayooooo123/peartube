// Saving a torrent on a phone sat at "Downloading 0%" and then failed, again and again: the save read the engine's stream
// with the 30 s stall timeout meant for HTTP hosts, so a first piece that took longer than that to come from peers
// failed the attempt, and each retry reopened the stream after the engine had paused the torrent and dropped its peers.
// The table drives the real in-process torrent stream (`openTorrentAcquireStream`, its HTTP branch) against a fake
// engine and pins what the job shows in each state and that the stream is opened once, with no reconnect.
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
    if (session === 'invalid-magnet') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Invalid magnet link' }))
      return
    }
    head()
    res.flushHeaders()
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
    name: 'invalid magnet',
    session: 'invalid-magnet',
    waiting: { status: 'failed', error: 'Source answered 400' },
    end: { status: 'failed', error: 'Source answered 400' }
  }
]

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
      // A retry inside this test would be a reconnect; a failed attempt stays failed long enough to be seen.
      retryDelay: 60_000,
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

    // Several stall timeouts in, and before the first piece: each torrent says what it waits for.
    await sleep(STALL * 4)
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
      assert.equal(opens.get(row.session), 1, `${row.name}: the engine stream is opened once`)
    }
  }
)
