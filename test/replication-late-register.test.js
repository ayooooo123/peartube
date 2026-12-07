import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import b4a from 'b4a'
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import { createReplication } from '../src/node/replication.js'

test('registerKey retroactively attaches an already-open blob core to existing channel connections', (t) => {
  const ctx = {
    life: { closing: false },
    storage: {
      store: {
        get: () => null,
        watch: () => {},
        unwatch: () => {}
      }
    }
  }
  const rep = createReplication(ctx)
  const conn = Hypercore.createProtocolStream(true)
  t.after(() => {
    rep.destroy()
    conn.destroy()
  })

  const chHex = '1'.repeat(64)
  const blobHex = '2'.repeat(64)
  const chTopic = hypercoreCrypto.discoveryKey(b4a.from(chHex, 'hex'))
  const blobDisc = hypercoreCrypto.discoveryKey(b4a.from(blobHex, 'hex'))
  rep.registerTopic(chTopic, `channel:${chHex}`)

  // Open blob core BEFORE its channel scope is registered (hibernated catalog-cache race).
  const replicatedStreams = []
  const fakeCore = new EventEmitter()
  fakeCore.opened = true
  fakeCore.closed = false
  fakeCore.closing = false
  fakeCore.discoveryKey = blobDisc
  fakeCore.replicate = (stream) => replicatedStreams.push(stream)
  rep.registerBlobCore(fakeCore, blobHex)

  // Peer connects on the channel scope only; blob core is not yet in channel:<chHex>.
  rep.attach(conn, { topics: [chTopic] })
  assert.equal(
    replicatedStreams.length,
    0,
    'blob core registered only under watch:<hex> does not attach to channel peer yet'
  )

  // Once registerKey associates the blob with channel:<chHex>, the already-open core must attach immediately.
  rep.registerKey(blobHex, `channel:${chHex}`)
  assert.equal(
    replicatedStreams.length,
    1,
    'registerKey must retroactively attach already-open blob cores to existing channel peer connections'
  )
})
