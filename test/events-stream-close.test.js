import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'

// A settings restart closes the peer API. A client that holds /v1/events open must neither keep it from closing nor
// wait on the old server for ever.
test('closing the peer API ends an open event stream', { timeout: 60_000 }, async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-events-close-'))
  const node = await createNode({ storage, bootstrap: [{ host: '127.0.0.1', port: 9 }] })
  let peerApi = null
  t.after(async () => {
    await peerApi?.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  peerApi = await openPeerApi({ node, storage, preferredPort: 0 })
  await peerApi.ready

  const res = await fetch(`${peerApi.url}/v1/events`)
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  assert.equal((await reader.read()).done, false, 'the stream sends data when it opens')

  const ended = (async () => {
    try {
      while (!(await reader.read()).done);
    } catch {
      // The server may also cut the connection.
    }
    return 'ended'
  })()
  const late = (name) => new Promise((resolve) => setTimeout(resolve, 10_000, name).unref())
  const closing = peerApi.close().then(() => 'closed')
  peerApi = null
  assert.equal(await Promise.race([closing, late('close hangs')]), 'closed')
  assert.equal(await Promise.race([ended, late('stream stays open')]), 'ended')
})
