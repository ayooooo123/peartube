// Verifies that following/unfollowing channels on a relay syncs bidirectionally with Account Sync.
import assert from 'node:assert/strict'
import test from 'node:test'
import * as httpMod from '../src/http.js'

const PRIMARY = '1'.repeat(64)
const ALICE = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const CAROL = 'c'.repeat(64)
const ACCOUNT_KEY = 'f'.repeat(64)

function makeFakeRelayNode({
  initialSources = [],
  remoteSources = [],
  remoteTombstones = {},
  open = true,
  writable = true,
  blindMirror = false
} = {}) {
  const sources = new Map([
    [PRIMARY, { key: PRIMARY, kind: 'channel', alias: 'My Relay', primary: true, writable: true }]
  ])
  for (const s of initialSources) {
    sources.set(s.key.toLowerCase(), {
      key: s.key.toLowerCase(),
      kind: s.kind || 'channel',
      alias: s.alias || '',
      primary: false,
      writable: false
    })
  }
  const puts = []
  const deletes = []
  const remoteMap = new Map(remoteSources.map((s) => [s.key.toLowerCase(), { ...s }]))
  const tombstones = { ...remoteTombstones }

  return {
    puts,
    deletes,
    sources,
    status() {
      return { tracker: PRIMARY, channel: PRIMARY }
    },
    listSources() {
      return [...sources.values()]
    },
    async addSource(spec) {
      const key = String(spec.key || '').toLowerCase()
      const rec = {
        key,
        kind: spec.kind || 'channel',
        alias: spec.alias || '',
        primary: false,
        writable: false
      }
      sources.set(key, rec)
      return rec
    },
    async removeSource(key) {
      const k = String(key || '').toLowerCase()
      const removed = sources.delete(k)
      return { removed }
    },
    async openUri(uri) {
      const m = uri.match(/([0-9a-f]{64})/i)
      const key = m[1].toLowerCase()
      const source = await this.addSource({ key, kind: 'channel', alias: 'ViaLink' })
      return { action: 'source', source }
    },
    async accountSyncStatus() {
      return { open, writable, blindMirror, accountKey: ACCOUNT_KEY }
    },
    async accountState() {
      return {
        sources: [...remoteMap.values()],
        tombstones: { ...tombstones }
      }
    },
    async accountPut(key, value) {
      puts.push({ key, value })
      if (key.startsWith('source:')) {
        remoteMap.set(key.slice(7), value)
        delete tombstones[key]
      }
      return { key, rev: puts.length }
    },
    async accountDelete(key) {
      deletes.push(key)
      if (key.startsWith('source:')) {
        remoteMap.delete(key.slice(7))
        tombstones[key] = { rev: deletes.length, ts: Date.now() }
      }
      return { key, deleted: true }
    }
  }
}

async function startApi(node) {
  const srv = httpMod.createApi({ node })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  return { srv, baseUrl: `http://127.0.0.1:${port}` }
}

test('POST/DELETE /v1/sources and POST /v1/open mirror followed channels into Account Sync', async (t) => {
  const node = makeFakeRelayNode()
  const { srv, baseUrl } = await startApi(node)
  t.after(() => new Promise((resolve) => srv.close(resolve)))

  const addRes = await fetch(`${baseUrl}/v1/sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: ALICE, kind: 'channel', alias: 'Alice' })
  })
  assert.equal(addRes.status, 200)
  assert.equal(node.puts.length, 1, 'POST /v1/sources should write source:<key> to Account Sync')
  assert.equal(node.puts[0].key, `source:${ALICE}`)
  assert.equal(node.puts[0].value.key, ALICE)
  assert.equal(node.puts[0].value.alias, 'Alice')

  const openRes = await fetch(`${baseUrl}/v1/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uri: `peartube://channel/${BOB}` })
  })
  assert.equal(openRes.status, 200)
  assert.equal(
    node.puts.length,
    2,
    'POST /v1/open source should write source:<key> to Account Sync'
  )
  assert.equal(node.puts[1].key, `source:${BOB}`)

  const delRes = await fetch(`${baseUrl}/v1/sources/${ALICE}`, { method: 'DELETE' })
  assert.equal(delRes.status, 200)
  assert.deepEqual(node.deletes, [`source:${ALICE}`])
})

test('reconcileRelaySourcesWithAccount pulls remote follows, removes tombstones, and backfills existing local follows once', async () => {
  assert.equal(typeof httpMod.reconcileRelaySourcesWithAccount, 'function')

  const node = makeFakeRelayNode({
    initialSources: [
      { key: ALICE, kind: 'channel', alias: 'LocalOnly' },
      { key: CAROL, kind: 'channel', alias: 'RemovedOnPhone' }
    ],
    remoteSources: [{ key: BOB, kind: 'channel', alias: 'FollowedOnPhone' }],
    remoteTombstones: { [`source:${CAROL}`]: { rev: 2, ts: 1234 } }
  })
  const backfilledAccounts = new Set()
  let localChangedCalls = 0

  const changed = await httpMod.reconcileRelaySourcesWithAccount(node, {
    backfilledAccounts,
    onLocalChanged: () => {
      localChangedCalls++
    }
  })

  assert.equal(changed, true)
  assert.equal(localChangedCalls, 1)
  assert.equal(node.sources.has(BOB), true, 'remote followed channel should be added locally')
  assert.equal(node.sources.get(BOB).alias, 'FollowedOnPhone')
  assert.equal(node.sources.has(CAROL), false, 'remotely tombstoned channel should be removed')
  assert.equal(node.sources.has(ALICE), true, 'existing local non-tombstoned follow should stay')
  assert.equal(node.puts.length, 1, 'existing local non-tombstoned follow should backfill once')
  assert.equal(node.puts[0].key, `source:${ALICE}`)
  assert.equal(node.puts[0].value.addedAt, 1, 'a record that arrives later must win')

  // Second pass for the same account key is idempotent (no duplicate puts, no local change).
  const changedAgain = await httpMod.reconcileRelaySourcesWithAccount(node, {
    backfilledAccounts,
    onLocalChanged: () => {
      localChangedCalls++
    }
  })
  assert.equal(changedAgain, false)
  assert.equal(node.puts.length, 1)
  assert.equal(localChangedCalls, 1)
})

test('createApi hooks state.node assignment and onAccountChange for relay followed sources', async (t) => {
  const listeners = new Set()
  const node = makeFakeRelayNode({
    initialSources: [{ key: ALICE, kind: 'channel', alias: 'ExistingOnRelay' }]
  })
  node.onAccountChange = (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  let savedSnapshots = 0
  const state = {
    node: null,
    onSourcesChanged() {
      savedSnapshots++
    }
  }
  const srv = httpMod.createApi(state)
  t.after(() => new Promise((resolve) => srv.close(resolve)))

  // Assigning state.node (like bin/relay.js does on start) automatically backfills local follows.
  state.node = node
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(node.puts.length, 1, 'attaching relay node should backfill local follows')
  assert.equal(node.puts[0].key, `source:${ALICE}`)

  // When a linked phone adds BOB to Account Sync, onAccountChange pulls it into the relay.
  await node.accountPut(`source:${BOB}`, { key: BOB, kind: 'channel', alias: 'PhoneFollow' })
  for (const fn of listeners) fn()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(node.sources.has(BOB), true, 'onAccountChange should pull remote follows into relay')
  assert.equal(savedSnapshots >= 1, true)
})
