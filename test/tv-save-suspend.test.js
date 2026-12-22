import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Hyperblobs from 'hyperblobs'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { openPeerApi } from '../src/peer-api.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'
import { withTimeout } from '../worklet/helpers.js'
import { waitFor } from './e2e_unified/lib/assertions.mjs'

test(
  'Android TV: an in-progress save finishes on the same job after worklet resume',
  { timeout: 90_000 },
  async (t) => {
    // Cross one Hyperblobs commit (16 blocks) and leave part of the next block in flight.
    const split = 16 * BLOB_BLOCK_SIZE + 137
    const bytes = randomBytes(split + BLOB_BLOCK_SIZE)
    let held = null
    const source = createServer((req, res) => {
      if (held || req.method !== 'GET' || req.headers.range) return res.writeHead(400).end()
      held = res
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': bytes.length
      })
      res.write(bytes.subarray(0, split))
    })

    const storage = mkdtempSync(join(tmpdir(), 'peartube-tv-save-'))
    let node, api
    t.after(async () => {
      // An assertion can fail with the response still held. Never wait for its reader to drain.
      const stopped = new Promise((resolve) => source.close(resolve))
      source.closeAllConnections()
      try {
        await withTimeout(
          Promise.all([stopped, api?.close()]),
          5_000,
          'Peer API or source did not close'
        )
      } finally {
        if (node) await withTimeout(node.close(), 5_000, 'Node did not close')
        rmSync(storage, { recursive: true, force: true })
      }
    })

    source.listen(0, '127.0.0.1')
    await once(source, 'listening')
    node = await createNode({
      storage,
      worklet: true,
      suspendable: true,
      streamServer: false,
      join: false,
      bootstrap: [],
      p2pOnlyMetadata: true
    })
    const media = createMediaSessionManager({
      getStore: () => node.openStoreSession(),
      resolveBlob: node.resolveBlob,
      findEntry: node.findEntry,
      windowBytes: node.blobWindowBytes
    })
    node.registerMediaSessions(media)
    api = await openPeerApi({ node, storage, listen: false, allowPrivateUrls: true })
    await api.ready

    const { jobId, store } = api.acquirer.add({
      id: 'bytes:suspend',
      title: 'Storage sample',
      source: { url: `http://127.0.0.1:${source.address().port}/sample.bin` }
    })
    const job = () => api.acquirer.get(jobId)
    const probe = node.store.get({ name: store, active: false })
    try {
      await probe.ready()
      await waitFor(() => job().bytes === split && probe.byteLength > 0, {
        label: 'the running save to commit a partial blob'
      })
    } finally {
      await probe.close()
    }
    assert.equal(job().status, 'running')
    assert.equal(job().total, bytes.length)

    // Same order as worklet/worker.js with LAN discovery off and no player open.
    api.suspend()
    media.suspend()
    try {
      await withTimeout(node.suspend(), 10_000, 'Node did not suspend during the save')
      assert.equal(node.swarm.suspended, true)
      assert.equal(job().status, 'running')
    } finally {
      api.resume()
      media.resume()
      await withTimeout(node.resume(), 10_000, 'Node did not resume during the save')
    }
    assert.equal(node.swarm.suspended, false)
    assert.equal(job().status, 'running')
    held.end(bytes.subarray(split))

    const done = await waitFor(
      () => {
        const current = job()
        return ['done', 'failed', 'cancelled'].includes(current.status) && current
      },
      { label: 'the original save to finish after resume' }
    )
    assert.equal(done.status, 'done', done.error)
    assert.equal(done.size, bytes.length)

    // The public job omits the blob address. Read the durable record for this exact save.
    const jobs = JSON.parse(readFileSync(join(storage, 'jobs.json'), 'utf8'))
    const saved = jobs.find((entry) => entry.jobId === jobId)
    assert.equal(saved?.status, 'done')
    const core = await node.blobCore(saved.announce.blobs)
    const blobs = new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE })
    const stored = await blobs.get(saved.announce.blob, { wait: false })
    assert.ok(
      stored && bytes.equals(stored),
      'the local blob contains the exact prefix and released tail'
    )
  }
)
