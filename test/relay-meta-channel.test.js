import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { deleteMetaSource } from '../src/meta-http.js'
import { createMetaMirror } from '../src/meta-mirror.js'
import { parseMetaSpec } from '../src/node/meta-helpers.js'
import {
  applyLiveRelaySettings,
  createAutoMirrorController,
  createRelayPersistence
} from '../src/relay-helpers.js'

const OLD = 'ab'.repeat(32)
const NEW = 'cd'.repeat(32)
const TOKEN = 'relay-meta-channel-token'
// Cinemeta at a closed local port: every record the mirror fetches fails, and nothing leaves the machine.
const ON = {
  autoMirrorMetadata: true,
  privateRouting: false,
  p2pOnlyMetadata: false,
  cinemetaUrl: 'http://127.0.0.1:9'
}

const savedFile = (storage) => {
  const file = join(storage, 'meta-channel.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

// A relay as bin/relay.js wires it: createNode opens the followed metadata sources it is given (src/node/meta.js),
// then the controller runs; the meta UI's follow and unfollow land in the controller. `open` answers each open of the
// saved channel; `calls` records every open, every founding and every mirror run.
function relay(t, { saved, open: firstOpen, catalog = [], onLookup = () => {} }) {
  let open = firstOpen
  const storage = mkdtempSync(join(tmpdir(), 'relay-meta-channel-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  if (saved) writeFileSync(join(storage, 'meta-channel.json'), JSON.stringify(saved))
  const persistence = createRelayPersistence({
    storage,
    env: {},
    cfg: () => false,
    getNode: () => null
  })
  const calls = []
  // Each catalog record the mirror looks up without a card is then fetched from Cinemeta.
  const lookups = []
  let followedSources = []
  const node = {
    search: async () => {
      calls.push('mirror')
      return catalog.map((id) => ({ id }))
    },
    meta: {
      listSources: () => followedSources,
      getCard: async (id) => {
        lookups.push(id)
        await onLookup(lookups.length, r)
        return null
      },
      // The node takes a key in any case or a peartube://meta/ link, and opens it by its 64-hex key.
      addSource: async (spec) => {
        const key = parseMetaSpec(spec).key
        calls.push(`addSource ${key}`)
        return open(key)
      },
      createChannel: async () => {
        calls.push('createChannel')
        return { key: NEW }
      }
    }
  }
  const make = () =>
    createAutoMirrorController({
      cfg: (k) => ON[k],
      ...persistence,
      getStateNode: () => node,
      isShuttingDown: () => false
    })
  let ctrl = make()
  async function start(followed) {
    const opened = ctrl.nodeMetaSources ? ctrl.nodeMetaSources(followed) : followed
    for (const key of opened) await node.meta.addSource(key)
    ctrl.trigger()
    await ctrl.wait()
  }
  // The meta UI follows (`added`) or unfollows (`removed`) one source; `keys` is the followed list after it.
  async function follow({ keys, ...change }) {
    followedSources = keys.map((key) => ({ key, writable: true }))
    ctrl.noteMetaSources?.(followedSources, change)
    await ctrl.wait()
  }
  // A restart with the corestore restored: the saved channel opens as `nextOpen` answers.
  async function restart(nextOpen, followed) {
    open = nextOpen
    ctrl = make()
    await start(followed)
  }
  const r = {
    storage,
    calls,
    lookups,
    get ctrl() {
      return ctrl
    },
    start,
    follow,
    restart
  }
  return r
}

const writable = () => ({ writable: true })
const readOnly = () => ({ writable: false })
const failing = () => {
  throw new Error('boom')
}

// A relay's own metadata channel is founded only when none is saved. A saved one that cannot be written (its corestore
// is gone) or that the operator unfollowed is reported and never replaced: subscribers follow its key.
const LIFECYCLE = [
  {
    name: 'first setup founds a channel and mirrors into it',
    saved: null,
    followed: [],
    open: writable,
    calls: ['createChannel', 'mirror'],
    file: { key: NEW },
    status: { key: NEW, state: 'ok', error: '' }
  },
  {
    name: 'a saved writable channel opens once and mirrors',
    saved: { key: OLD },
    followed: [OLD],
    open: writable,
    calls: [`addSource ${OLD}`, 'mirror'],
    file: { key: OLD },
    status: { key: OLD, state: 'ok', error: '' }
  },
  {
    name: 'a saved channel that fails to open at startup is lost, and startup goes on',
    saved: { key: OLD },
    followed: [OLD, NEW],
    open: (key) => (key === OLD ? failing() : { writable: false }),
    calls: [`addSource ${NEW}`, `addSource ${OLD}`],
    file: { key: OLD },
    status: { key: OLD, state: 'lost' },
    error: /not writable here \(boom\)/
  },
  {
    name: 'a saved channel followed by an uppercase key opens only through recovery',
    saved: { key: OLD },
    followed: [OLD.toUpperCase(), NEW],
    open: (key) => (key === OLD ? failing() : { writable: false }),
    calls: [`addSource ${NEW}`, `addSource ${OLD}`],
    file: { key: OLD },
    status: { key: OLD, state: 'lost' },
    error: /not writable here \(boom\)/
  },
  {
    name: 'a saved channel followed by its link opens only through recovery',
    saved: { key: OLD },
    followed: [`peartube://meta/${OLD}?name=Local%20Relay`],
    open: failing,
    calls: [`addSource ${OLD}`],
    file: { key: OLD },
    status: { key: OLD, state: 'lost' },
    error: /not writable here \(boom\)/
  },
  {
    name: 'a lost channel stays unpaused when another source is followed, and mirrors once its store is back',
    saved: { key: OLD },
    followed: [],
    open: failing,
    steps: [{ keys: [NEW], added: NEW }],
    restart: { open: writable, followed: [NEW] },
    calls: [`addSource ${OLD}`, `addSource ${NEW}`, `addSource ${OLD}`, 'mirror'],
    file: { key: OLD },
    status: { key: OLD, state: 'ok', error: '' }
  },
  {
    name: 'a saved read-only channel is lost, never replaced',
    saved: { key: OLD },
    followed: [OLD],
    open: readOnly,
    calls: [`addSource ${OLD}`],
    file: { key: OLD },
    status: { key: OLD, state: 'lost' },
    error: /not writable here \(it opened read-only\)/
  },
  {
    name: 'unfollowing pauses the channel and keeps its key',
    saved: { key: OLD },
    followed: [OLD],
    open: writable,
    steps: [{ keys: [], removed: OLD.toUpperCase() }],
    calls: [`addSource ${OLD}`, 'mirror'],
    file: { key: OLD, paused: true },
    status: { key: OLD, state: 'paused', error: '' }
  },
  {
    name: 'following again resumes mirroring at once',
    saved: { key: OLD, paused: true },
    followed: [],
    open: writable,
    steps: [{ keys: [OLD], added: `peartube://meta/${OLD}` }],
    calls: ['mirror'],
    file: { key: OLD },
    status: { key: OLD, state: 'ok', error: '' }
  }
]

for (const c of LIFECYCLE) {
  test(`relay metadata channel: ${c.name}`, async (t) => {
    const r = relay(t, c)
    await assert.doesNotReject(r.start(c.followed), 'startup')
    for (const change of c.steps || []) await r.follow(change)
    if (c.restart) await r.restart(c.restart.open, c.restart.followed)
    assert.deepEqual(r.calls, c.calls, 'opens, foundings and mirror runs')
    assert.deepEqual(savedFile(r.storage), c.file, 'saved channel')
    const status = r.ctrl.status?.({ owner: true })
    assert.deepEqual(
      { key: status?.key, state: status?.state },
      { key: c.status.key, state: c.status.state }
    )
    if (c.error) {
      assert.match(status.error, c.error)
      assert.ok(status.error.includes(join(r.storage, 'meta-channel.json')), 'owner sees the file')
    } else assert.equal(status.error, c.status.error)
  })
}

// A mirror scan costs a bounded number of outside requests: an unfollow stops it before its next record, and records
// that fail count toward its limit of 25.
const catalog = (n) =>
  Array.from({ length: n }, (_, i) => `imdb:tt${String(i + 1).padStart(7, '0')}`)
const SCANS = [
  {
    name: 'an unfollow mid-scan stops it before its next record',
    catalog: catalog(5),
    onLookup: (n, r) => n === 2 && r.ctrl.noteMetaSources([], { removed: OLD }),
    lookups: 2,
    file: { key: OLD, paused: true },
    state: 'paused'
  },
  {
    name: 'records that all fail stop the scan at its limit',
    catalog: catalog(40),
    lookups: 25,
    file: { key: OLD },
    state: 'ok'
  }
]

for (const c of SCANS) {
  test(`relay metadata mirror: ${c.name}`, async (t) => {
    const r = relay(t, { saved: { key: OLD }, open: writable, ...c })
    await r.start([OLD])
    assert.equal(
      r.lookups.length,
      c.lookups,
      'records looked up; each one past an unfollow or the limit would be fetched'
    )
    assert.deepEqual(savedFile(r.storage), c.file, 'saved channel')
    assert.equal(r.ctrl.status({ owner: true })?.state, c.state)
  })
}

for (const refollow of [false, true]) {
  test(`unfollow during open preserves later ownership: refollow=${refollow}`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'meta-open-'))
    const node = await createNode({ storage, bootstrap: [] })
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const other = await node.meta.createChannel({ alias: 'unrelated' })
    const opening = node.meta.addSource(OLD)
    const removal = node.meta.removeSource(OLD)
    await opening
    const next = refollow && node.meta.addSource(OLD, { alias: 'new owner' })
    const [result] = await Promise.all([removal, next])
    const list = node.meta.listSources()
    assert.equal(list.find((s) => s.key === OLD)?.alias, refollow ? 'new owner' : undefined)
    assert.equal(list.find((s) => s.key === other.key)?.alias, 'unrelated')
    assert.equal(result.removed, true)
  })
}

for (const refollow of [false, true]) {
  test(`owner DELETE overtakes paused-channel follow; later follow=${refollow}`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'meta-owner-'))
    const node = await createNode({ storage, bootstrap: [] })
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const { key } = await node.meta.createChannel({ alias: 'Local Relay' })
    await node.meta.removeSource(key)
    const persistence = createRelayPersistence({
      storage,
      env: {},
      cfg: () => false,
      getNode: () => node
    })
    persistence.saveMetaChannelKey(key, { paused: true })
    const ctrl = createAutoMirrorController({
      ...persistence,
      cfg: (name) => ON[name],
      getStateNode: () => node,
      isShuttingDown: () => false
    })
    ctrl.trigger()
    await ctrl.wait()
    // Hold the POST while DELETE queues its removal. Deliver the POST notification
    // first, with its source snapshot, as the real per-key queue permits.
    const opened = Promise.withResolvers()
    const removing = Promise.withResolvers()
    const notified = Promise.withResolvers()
    let snapshot
    const meta = {
      ...node.meta,
      listSources: () => snapshot ?? node.meta.listSources(),
      async addSource(...args) {
        const source = await node.meta.addSource(...args)
        snapshot = node.meta.listSources()
        opened.resolve()
        await removing.promise
        return source
      },
      async removeSource(k) {
        const result = await node.meta.removeSource(k)
        removing.resolve()
        await notified.promise
        snapshot = null
        return result
      }
    }
    const api = createApi({
      node: { meta },
      apiToken: TOKEN,
      onMetaSourcesChanged: (list, change) => {
        ctrl.noteMetaSources?.(list, change)
        if (!change?.removed) notified.resolve()
      }
    })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    t.after(() => api.close())
    const url = `http://127.0.0.1:${api.address().port}/v1/meta/sources`
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
    const follow = () => fetch(url, { method: 'POST', headers, body: JSON.stringify({ key }) })
    const first = follow()
    await opened.promise
    const deletion = fetch(`${url}/${key}`, { method: 'DELETE', headers })
    assert.equal((await first).status, 200)
    assert.equal((await deletion).status, 200)
    await ctrl.wait()
    assert.equal(
      node.meta.listSources().some((s) => s.key === key),
      false
    )
    assert.equal(ctrl.status?.()?.state, 'paused')
    if (refollow) {
      assert.equal((await follow()).status, 200)
      await ctrl.wait()
      assert.equal(
        node.meta.listSources().some((s) => s.key === key),
        true
      )
      assert.equal(ctrl.status()?.state, 'ok')
    }
  })
}

for (const failed of [false, true]) {
  test(`enable mirroring during DELETE; removal fails=${failed}`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'meta-settings-'))
    const node = await createNode({ storage, bootstrap: [] })
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const { key } = await node.meta.createChannel({ alias: 'Local Relay' })
    const persistence = createRelayPersistence({
      storage,
      env: {},
      cfg: () => false,
      getNode: () => node
    })
    persistence.saveMetaChannelKey(key)
    let enabled = false
    const cfg = (k) => (k === 'autoMirrorMetadata' ? enabled : ON[k])
    const make = () =>
      createAutoMirrorController({
        ...persistence,
        cfg,
        getStateNode: () => node,
        isShuttingDown: () => false
      })
    const ctrl = make()
    ctrl.trigger()
    await ctrl.wait()
    const state = {
      node: {
        meta: {
          ...node.meta,
          async removeSource(k) {
            const result = await node.meta.removeSource(k)
            enabled = true
            await applyLiveRelaySettings({
              state,
              cfg,
              changed: ['autoMirrorMetadata'],
              triggerAutoMirrorMetadata: () => ctrl.trigger()
            })
            await ctrl.wait()
            if (failed) throw new Error('removal refused')
            return result
          }
        }
      },
      onMetaSourcesChanged: ctrl.noteMetaSources
    }
    const remove = () => deleteMetaSource(state, key, { requireNode: (n) => n })
    if (failed) await assert.rejects(remove(), /removal refused/)
    else await remove()
    const subscribed = () => node.meta.listSources().some((s) => s.key === key)
    assert.equal(subscribed(), false, 'settings never resurrect a removed source')
    assert.equal(Boolean(savedFile(storage).paused), !failed)
    const restarted = make()
    restarted.trigger()
    await restarted.wait()
    assert.equal(subscribed(), failed, 'restart respects the persisted decision')
    assert.equal(restarted.status?.()?.state, failed ? 'ok' : 'paused')
  })
}

test('unreadable channel state blocks founding until a valid record is restored', async (t) => {
  const r = relay(t, { open: writable })
  const file = join(r.storage, 'meta-channel.json')
  mkdirSync(file)
  await assert.rejects(r.start([]), /meta-channel.json/)
  assert.deepEqual(r.calls, [])
  rmSync(file, { recursive: true })
  writeFileSync(file, JSON.stringify({ key: OLD }))
  await r.start([])
  assert.deepEqual(r.calls, [`addSource ${OLD}`, 'mirror'])
})

for (const failure of ['read', 'write']) {
  test(`failed pause ${failure} stops the scan, rejects DELETE and allows retry`, async () => {
    let saved = { key: OLD }
    let failRead = false
    let writes = 0
    let lookups = 0
    let release
    const pending = new Promise((resolve) => {
      release = resolve
    })
    let started
    const scanning = new Promise((resolve) => {
      started = resolve
    })
    const node = {
      search: async () => catalog(3).map((id) => ({ id })),
      meta: {
        addSource: writable,
        removeSource: async () => ({ removed: false }),
        listSources: () => [],
        getCard: async () => {
          lookups++
          started()
          return pending
        }
      }
    }
    const ctrl = createAutoMirrorController({
      cfg: (key) => ON[key],
      getStateNode: () => node,
      isShuttingDown: () => false,
      readSavedMetaChannelKey: () => saved.key,
      readSavedMetaChannel: () => {
        if (failRead) throw new Error('disk unreadable')
        return saved
      },
      saveMetaChannelKey(key, { paused }) {
        if (++writes === 1 && failure === 'write') throw new Error('disk full')
        saved = { key, paused }
      }
    })
    const unfollow = () =>
      deleteMetaSource({ node, onMetaSourcesChanged: ctrl.noteMetaSources }, OLD, {
        requireNode: () => node
      })
    ctrl.trigger()
    await scanning
    failRead = failure === 'read'
    await assert.rejects(unfollow(), failure === 'read' ? /disk unreadable/ : /disk full/)
    failRead = false
    release(null)
    await ctrl.wait()
    ctrl.trigger()
    await ctrl.wait()
    assert.equal(lookups, 1)
    assert.match(ctrl.status({ owner: true }).error, /retry unfollow/)
    await unfollow()
    assert.deepEqual(saved, { key: OLD, paused: true })
    assert.equal(ctrl.status({ owner: true }).error, '')
  })
}

test('a Bare relay recovers its saved channel without a global AbortController', async (t) => {
  const r = relay(t, { saved: { key: OLD }, open: writable })
  const original = globalThis.AbortController
  try {
    globalThis.AbortController = undefined
    await r.start([OLD])
  } finally {
    globalThis.AbortController = original
  }
  assert.deepEqual(r.calls, [`addSource ${OLD}`, 'mirror'])
})

for (const paused of [true, false]) {
  test(`Cinemeta redirect while ${paused ? 'paused' : 'running'}`, async (t) => {
    const stop = new AbortController()
    const paths = []
    const server = createServer((req, res) => {
      paths.push(req.url)
      if (req.url === '/target') return res.end('{"meta":{"name":"Movie","videos":[]}}')
      res.writeHead(302, { location: '/target' })
      if (paused) stop.abort()
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const mirror = createMetaMirror({
      node: {
        search: async () => catalog(1).map((id) => ({ id })),
        meta: {
          getCard: async () => null,
          putCard: async (_, card) => card,
          putDetail: async (_, detail) => detail
        }
      },
      metaKey: OLD,
      signal: stop.signal,
      cinemetaUrl: `http://127.0.0.1:${server.address().port}`,
      allowPrivate: true
    })
    const result = await mirror.mirrorNodeCatalog()
    const first = '/meta/movie/tt0000001.json'
    assert.deepEqual(paths, paused ? [first] : [first, '/target'])
    assert.equal(result.mirrored, paused ? 0 : 1)
  })
}

// Count actual fetches, including a fallback request within the record interrupted by a pause.
for (const [name, pause, expected] of [
  ['pause during a movie lookup prevents even the series fallback', true, 1],
  ['failed writes spend the request budget', false, 25]
]) {
  test(`catalog mirror: ${name}`, async () => {
    const stop = new AbortController()
    let requests = 0
    let writes = 0
    const mirror = createMetaMirror({
      metaKey: OLD,
      signal: stop.signal,
      node: {
        search: async () => catalog(40).map((id) => ({ id })),
        meta: {
          getCard: async () => null,
          putCard: async () => {
            writes++
            throw new Error('channel no longer writable')
          }
        }
      },
      fetchBytes: async () => {
        requests++
        if (pause) stop.abort()
        return Buffer.from(pause ? '{}' : '{"meta":{"name":"Movie","videos":[]}}')
      }
    })
    await mirror.mirrorNodeCatalog({ limit: 25 })
    assert.equal(requests, expected, 'outside requests')
    assert.equal(writes, pause ? 0 : expected, 'attempted writes')
  })
}

// The public status names the state and a fixed code; the key, the saved file's path and the raw error are the owner's.
test('a lost metadata channel shows its path and error only to the owner', async (t) => {
  const r = relay(t, { saved: { key: OLD }, open: readOnly })
  await r.start([OLD])
  const api = createApi({
    node: { status: () => ({ peers: 0 }) },
    apiToken: TOKEN,
    extraStatus: (opts) => ({ metaChannel: r.ctrl.status?.(opts) ?? null })
  })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const url = `http://127.0.0.1:${api.address().port}/v1/status`
  const cases = [
    { name: 'public', headers: {}, owner: false },
    { name: 'owner', headers: { authorization: `Bearer ${TOKEN}` }, owner: true }
  ]
  for (const c of cases) {
    const text = await (await fetch(url, { headers: c.headers })).text()
    const { metaChannel } = JSON.parse(text)
    if (c.owner) {
      assert.equal(metaChannel?.state, 'lost', c.name)
      assert.equal(metaChannel?.key, OLD, c.name)
      assert.match(metaChannel?.error ?? '', /opened read-only/, c.name)
      assert.ok(text.includes(r.storage), `${c.name} sees the path`)
    } else {
      assert.deepEqual(metaChannel, { state: 'lost', code: 'meta_channel_lost' }, c.name)
      assert.equal(text.includes(r.storage), false, `${c.name} body names no local path`)
      assert.equal(text.includes('read-only'), false, `${c.name} body has no raw error`)
    }
  }
})
