// A relay without PEARTUBE_API_TOKEN: who counts as its owner.
// - A request that came through a proxy never does; reads through a TLS proxy go on, with https links.
// - Identity, devices, account, vault, diagnostics, saved keys and every removal are off over the network, loopback
//   included: a forwarder on the same machine looks exactly like loopback. The apps' own engine keeps its loopback.
// - Saving, following, casting and playback go on as v0.5.0 clients send them.
// - No route returns the recovery words, whoever asks.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createServer as createFileServer } from 'node:http'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { createSettings } from '../src/settings.js'
import { generateMnemonic, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { startRelay } from './e2e_unified/lib/relay-harness.mjs'

const KEY = 'a'.repeat(64)
const JOB = '11111111-1111-4111-8111-111111111111'
const LAN = '192.168.1.20'
// What a proxy in front of the relay adds.
const PROXY = {
  'x-forwarded-for': '203.0.113.9',
  'x-forwarded-host': 'relay.example',
  'x-forwarded-proto': 'https',
  'x-real-ip': '203.0.113.9',
  forwarded: 'for=203.0.113.9',
  via: '1.1 proxy'
}
const NEEDS_TOKEN = [
  ['GET', '/v1/settings'],
  ['PUT', '/v1/settings'],
  ['POST', '/v1/restart'],
  ['GET', '/v1/diagnostics'],
  ['GET', '/v1/identity'],
  ['GET', '/v1/identity?reveal=1'],
  ['POST', '/v1/identity/generate-phrase'],
  ['POST', '/v1/identity/ensure-vault'],
  ['POST', '/v1/identity/epoch'],
  ['POST', '/v1/identity/recover'],
  ['POST', '/v1/identity/writers'],
  ['PATCH', `/v1/identity/writers/${KEY}`],
  ['DELETE', `/v1/identity/writers/${KEY}`],
  ['GET', '/v1/vault/status'],
  ['POST', '/v1/vault/passkey/challenge'],
  ['POST', '/v1/vault/setup'],
  ['POST', '/v1/vault/unlock'],
  ['POST', '/v1/vault/lock'],
  ['POST', '/v1/vault/slots'],
  ['DELETE', '/v1/vault/slots/s1'],
  ['GET', '/v1/account/status'],
  ['GET', '/v1/account/state'],
  ['PUT', '/v1/account/item'],
  ['DELETE', '/v1/account/item'],
  ['GET', '/v1/pair/status'],
  ['POST', '/v1/pair/start'],
  ['POST', '/v1/pair/cancel'],
  ['POST', '/v1/pair/accept'],
  ['POST', '/v1/pair/approve'],
  ['POST', '/v1/pair/deny'],
  ['POST', '/v1/pair/join'],
  ['GET', '/v1/external/config'],
  ['PUT', '/v1/external/config'],
  ['POST', '/v1/external/test'],
  ['POST', '/v1/entries/remove'],
  ['POST', '/v1/channel/publish'],
  ['POST', '/v1/cache/clear'],
  ['DELETE', `/v1/sources/${KEY}`],
  ['DELETE', `/v1/channel/sources/${KEY}`],
  ['DELETE', `/v1/meta/sources/${KEY}`],
  ['DELETE', '/v1/discover/creators/c1'],
  ['DELETE', '/v1/cast/receivers/tv1']
]
// Sent as the v0.5.0 phone, web page and Apple TV send them.
const STAYS = [
  [
    'POST',
    '/v1/acquire',
    { id: 'clip:one', title: 'One', source: { url: 'http://192.168.1.9/a.mp4' } }
  ],
  ['POST', '/v1/mirror', { plugin: 'http-acquire' }],
  ['POST', '/v1/sources', { key: KEY, kind: 'channel' }],
  ['POST', '/v1/discover/watch', { url: 'https://video.example/1' }],
  ['POST', '/v1/external/search', { query: 'one' }],
  ['POST', '/v1/external/play', { candidateId: 'c' }],
  ['POST', '/v1/external/save', { candidateId: 'c' }],
  ['POST', '/v1/cast/pair', { code: 'K7M2QX' }],
  ['POST', '/v1/cast/play', { key: 'k1' }],
  ['POST', '/v1/cast/control', { action: 'pause' }],
  ['POST', '/v1/cast/stop', {}],
  ['POST', '/v1/chromecast/play', { key: 'k1' }],
  ['POST', `/v1/jobs/${JOB}/retry`, {}],
  ['DELETE', `/v1/jobs/${JOB}`]
]

// Any method, called with anything, answers `{ ok: true }`; one handed the response ends it.
const endReply = async (_token, _req, res) => res.end()
const STREAMS = {
  proxyStream: endReply,
  serveStream: endReply,
  serveSubtitle: endReply,
  thumb: async () => null
}
const anything = () =>
  new Proxy(STREAMS, {
    get: (own, name) => (name === 'then' ? undefined : (own[name] ?? (async () => ({ ok: true }))))
  })

function fakeState(calls = []) {
  const node = {
    status: () => ({ tracker: KEY, channel: KEY }),
    search: async () => [
      {
        key: 'k1',
        id: 'clip:one',
        title: 'One',
        size: 1,
        source: KEY,
        streamUrl: 'http://127.0.0.1:9/?key=k1'
      }
    ],
    listSources: () => [],
    addSource: async (spec) => spec,
    accountSyncStatus: async () => ({ open: false }),
    onPairChange: () => () => {}
  }
  return {
    node: new Proxy(node, {
      get: (own, name) => {
        if (name in own) return own[name]
        return async () => (calls.push(name), { ok: true })
      }
    }),
    settings: { view: () => ({ settings: {} }), update: () => [] },
    applySettings: async () => {},
    restart: async () => {},
    acquirer: {
      ...Object.fromEntries(
        ['add', 'cancel', 'get', 'retry'].map((k) => [k, () => ({ jobId: JOB })])
      ),
      list: () => [],
      kick() {}
    },
    mirror: {
      run: async () => ({ ok: true }),
      list: () => [],
      retryProviderJob: () => ({ jobId: JOB })
    },
    cast: anything(),
    chromecast: anything(),
    discover: anything(),
    external: anything()
  }
}

// `from` is the address the relay sees the client on.
async function serve(t, state, from = LAN) {
  const api = createApi(state)
  if (from) {
    api.prependListener('connection', (socket) =>
      Object.defineProperty(socket, 'remoteAddress', { value: from })
    )
  }
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    api.closeAllConnections()
    api.close()
  })
  return api.address().port
}

// Answers `status: 0` when no reply starts within `ms`; a reply still open then (events) is read up to there.
function send(
  port,
  method,
  path,
  { body, headers = {}, host = '192.168.1.5:8174', ms = 5000 } = {}
) {
  const payload = method === 'GET' ? '' : JSON.stringify(body ?? {})
  return new Promise((resolve, reject) => {
    let res = null
    let text = ''
    const done = () => {
      clearTimeout(timer)
      let data = null
      try {
        data = JSON.parse(text)
      } catch (err) {
        void err
      }
      resolve({
        status: res?.statusCode ?? 0,
        text: JSON.stringify(res?.headers ?? {}) + text,
        data
      })
      req.destroy()
    }
    const timer = setTimeout(done, ms)
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: {
          host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers
        }
      },
      (reply) => {
        res = reply
        res.on('data', (chunk) => (text += chunk))
        res.on('end', done)
        res.on('error', done)
      }
    )
    req.on('error', (err) => (res ? done() : reject(err)))
    req.end(payload)
  })
}

test('without a token, a request that came through a proxy changes nothing; reads and https links go on', async (t) => {
  const calls = []
  const port = await serve(t, fakeState(calls), '127.0.0.1')
  for (const [name, value] of Object.entries(PROXY)) {
    const headers = { [name]: value }
    for (const [method, path, body] of [...STAYS, ['GET', '/v1/settings']]) {
      const res = await send(port, method, path, { body, headers })
      assert.equal(res.status, 403, `${method} ${path} with ${name}: ${res.text}`)
      assert.match(res.data.error, /PEARTUBE_API_TOKEN/)
    }
    assert.equal(
      (await send(port, 'GET', '/v1/status', { headers })).data.settingsOpen,
      false,
      name
    )
    assert.equal(
      (await send(port, 'GET', '/v1/entries', { headers })).status,
      200,
      `a read with ${name}`
    )
  }
  assert.deepEqual(calls, [])
  const { results } = (
    await send(port, 'GET', '/v1/entries', { headers: { 'x-forwarded-proto': 'https' } })
  ).data
  assert.match(results[0].streamUrl, /^https:\/\//, 'behind a TLS proxy the links stay https')
})

test('with a token, the owner passes through a proxy', async (t) => {
  const port = await serve(t, { ...fakeState(), apiToken: 'synthetic' }, '127.0.0.1')
  const headers = { ...PROXY, authorization: 'Bearer synthetic' }
  for (const [method, path] of [
    ['GET', '/v1/settings'],
    ['POST', '/v1/entries/remove'],
    ['POST', '/v1/acquire']
  ]) {
    const { status } = await send(port, method, path, { headers })
    assert.ok(status !== 401 && status !== 403, `${method} ${path}: ${status}`)
  }
  assert.equal((await send(port, 'GET', '/v1/settings', { headers: PROXY })).status, 401)
})

for (const from of [LAN, '127.0.0.1', '172.17.0.1']) {
  test(`without a token, secrets and removals are off for ${from}, and the reply says how to set one`, async (t) => {
    const calls = []
    const port = await serve(t, fakeState(calls), from)
    for (const [method, path] of NEEDS_TOKEN) {
      const res = await send(port, method, path, { host: '127.0.0.1:8174' })
      assert.equal(res.status, 403, `${method} ${path}: ${res.text}`)
      assert.match(res.data.error, /PEARTUBE_API_TOKEN/, `${method} ${path}`)
    }
    assert.deepEqual(calls, [], 'nothing reached the node')
    assert.equal((await send(port, 'GET', '/v1/status')).data.settingsOpen, false)
  })
}

test('without a token, saves, follows, casts and job cancels go on as v0.5.0 clients send them', async (t) => {
  const port = await serve(t, fakeState())
  for (const [method, path, body] of STAYS) {
    const res = await send(port, method, path, { body })
    assert.equal(res.status, 200, `${method} ${path}: ${res.text}`)
  }
})

// Why loopback is refused too: a forwarder on this machine that adds no header (nginx without header lines, a
// container port) hands a stranger over with the same address and Host as the owner's own curl.
test('a stranger behind a plain forwarder on the same machine looks like loopback and reaches nothing secret', async (t) => {
  const seen = []
  const state = fakeState()
  const api = createApi(state)
  api.prependListener('request', (req) =>
    seen.push([req.socket.remoteAddress, req.headers.host, Object.keys(req.headers).length])
  )
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  const port = api.address().port
  const forwarder = createServer((client) => {
    const up = connect(port, '127.0.0.1')
    client.pipe(up).pipe(client)
    client.on('error', () => up.destroy())
    up.on('error', () => client.destroy())
  })
  await new Promise((resolve) => forwarder.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    forwarder.close()
    api.closeAllConnections()
    api.close()
  })
  const host = `127.0.0.1:${port}`
  const direct = await send(port, 'GET', '/v1/identity', { host })
  const stranger = await send(forwarder.address().port, 'GET', '/v1/identity', { host })
  assert.deepEqual(seen[0], seen[1], 'the relay sees no difference')
  assert.equal(stranger.status, 403)
  assert.equal(direct.status, 403)
})

test("the apps' own engine keeps its loopback, and only that", async (t) => {
  const own = await serve(t, { ...fakeState(), loopbackOwner: true }, '127.0.0.1')
  const host = '127.0.0.1:8174'
  assert.equal((await send(own, 'GET', '/v1/settings', { host })).status, 200)
  assert.equal((await send(own, 'GET', '/v1/status', { host })).data.settingsOpen, true)
  assert.equal(
    (await send(own, 'GET', '/v1/settings', { host: 'evil.example' })).status,
    403,
    'DNS rebinding'
  )
  assert.equal(
    (await send(own, 'GET', '/v1/settings', { host, headers: { via: '1.1 p' } })).status,
    403
  )
  // A phone's API listens on the network while it casts.
  const lan = await serve(t, { ...fakeState(), loopbackOwner: true }, LAN)
  assert.equal((await send(lan, 'GET', '/v1/settings')).status, 403)
  assert.equal((await send(lan, 'GET', '/v1/status')).data.settingsOpen, false)
})

test('only the token holder reads which build runs', async (t) => {
  const build = { engine: 'js', version: '1.2.3', commit: 'abc' }
  const open = await serve(t, { ...fakeState(), build })
  assert.equal((await send(open, 'GET', '/v1/status')).data.build, undefined)
  const locked = await serve(t, { ...fakeState(), build, apiToken: 'synthetic' })
  assert.equal((await send(locked, 'GET', '/v1/status')).data.build, undefined)
  const { data } = await send(locked, 'GET', '/v1/status', {
    headers: { authorization: 'Bearer synthetic' }
  })
  assert.deepEqual(data.build, build)
})

test(
  'a real relay without a token says so at start, saves, plays, keeps its cache limit, and keeps a finished file',
  { timeout: 120_000 },
  async (t) => {
    const file = Buffer.alloc(300_000, 'synthetic video ')
    const files = createFileServer((req, res) => {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
      const from = range ? Number(range[1]) : 0
      const to = range?.[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1
      res.writeHead(range ? 206 : 200, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-length': to - from + 1,
        ...(range ? { 'content-range': `bytes ${from}-${to}/${file.length}` } : {})
      })
      res.end(req.method === 'HEAD' ? undefined : file.subarray(from, to + 1))
    })
    await new Promise((resolve) => files.listen(0, '127.0.0.1', resolve))
    t.after(() => files.close())
    const relay = await startRelay({
      runtime: 'js',
      token: '',
      env: { PEARTUBE_CACHE_MAX_GB: '3' }
    })
    t.after(() => relay.close())
    const api = async (path, init) => (await relay.apiJson(path, init)).data

    const told = relay.logs.filter((line) => line.includes('no PEARTUBE_API_TOKEN'))
    assert.equal(told.length, 1, relay.logs.join('\n'))
    assert.match(
      told[0],
      /everybody who can reach this port can add videos to your channel in your name/
    )
    assert.equal(relay.ready.build.engine, 'js')
    assert.match(relay.ready.build.version, /^\d+\.\d+\.\d+/)
    const status = await api('/v1/status')
    assert.equal(status.build, undefined)
    assert.equal(status.cacheMaxBytes, 3_000_000_000, 'the cache limit needs no token')

    const source = { url: `http://127.0.0.1:${files.address().port}/one.mp4` }
    const { jobId } = await api('/v1/acquire', {
      method: 'POST',
      body: { id: 'clip:one', title: 'One', source }
    })
    let job = null
    for (let i = 0; i < 200 && job?.status !== 'done'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      job = await api(`/v1/jobs/${jobId}`)
      assert.notEqual(job?.status, 'failed', JSON.stringify(job))
    }
    assert.equal(job.status, 'done')
    const library = async () => (await api('/v1/entries')).results
    const [entry] = await library()
    const play = async () => Buffer.from(await (await fetch(entry.streamUrl)).arrayBuffer())
    assert.ok((await play()).equals(file))

    assert.equal((await relay.apiJson(`/v1/jobs/${jobId}`, { method: 'DELETE' })).status, 200)
    assert.ok(!(await api('/v1/jobs')).jobs.some((j) => j.jobId === jobId), 'the row is gone')
    assert.equal((await library())[0]?.key, entry.key, 'the entry stays')
    assert.ok((await play()).equals(file), 'the file stays')

    const removal = await relay.apiJson('/v1/entries/remove', {
      method: 'POST',
      body: { key: entry.key }
    })
    assert.equal(removal.status, 403)
    assert.match(removal.data.error, /PEARTUBE_API_TOKEN/)
    assert.equal((await library()).length, 1)
  }
)

// Every route the server names, taken from its source so that a new one is walked too, with a sample for each pattern.
function allPaths() {
  const src = ['http.js', 'meta-http.js']
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))
    .join('\n')
  const literals = [...src.matchAll(/path(?:name)? === '(\/[^']*)'/g)].map((m) => m[1])
  const patterns = [...src.matchAll(/\/\^((?:\\\/[^\n]*?))\$\/i?(?=[)\s,])/g)]
    .map((m) => m[1])
    .filter((p) => p.startsWith('\\/'))
  const samples = [
    `/v1/identity/writers/${KEY}`,
    '/v1/vault/slots/s1',
    '/v1/discover/creators/c1',
    '/v1/catalog/title/tt1234567',
    '/v1/catalog/similar/tt1234567',
    `/v1/sources/${KEY}`,
    `/v1/channel/sources/${KEY}`,
    `/v1/jobs/${JOB}`,
    `/v1/jobs/${JOB}/retry`,
    '/v1/plugins/none/run',
    '/v1/providers/youtube/search',
    '/v1/cast/receivers/tv1',
    '/catalog/movie/peartube.json',
    '/stream/movie/tt1234567.json',
    `/v1/external/stream/${'a'.repeat(48)}`,
    `/v1/discover/stream/${'a'.repeat(48)}`,
    `/v1/discover/sub/${'a'.repeat(48)}`,
    `/v1/discover/thumb/${'a'.repeat(20)}`,
    '/v1/providers/youtube/thumb/a1',
    `/v1/art/${KEY}`,
    '/v1/poster/tt1234567',
    '/v1/meta/card/tt1234567',
    '/v1/meta/detail/tt1234567',
    '/v1/meta/list/movie/top',
    `/v1/meta/sources/${KEY}`
  ]
  for (const p of patterns) {
    const re = new RegExp(`^${p}$`, 'i')
    assert.ok(
      samples.some((s) => re.test(s)),
      `add a sample path for the route ${re}`
    )
  }
  assert.ok(
    literals.length > 80 && patterns.length > 20,
    `${literals.length} routes and ${patterns.length} patterns found`
  )
  return [...new Set([...literals, ...samples])]
}

test(
  'no route returns the recovery words or the master seed, not even to the token holder',
  { timeout: 240_000 },
  async (t) => {
    const words = generateMnemonic()
    const seed = Buffer.from(mnemonicToMasterSeed(words)).toString('hex')
    const testnet = await createTestnet(3)
    const storage = mkdtempSync(join(tmpdir(), 'pt-owner-gate-'))
    const real = await createNode({ storage, mnemonic: words, bootstrap: testnet.bootstrap })
    t.after(async () => {
      await real.close()
      await testnet.destroy()
      rmSync(storage, { recursive: true, force: true })
    })
    // The node hands its words out when a route asks as v0.5.0's did.
    const node = {
      ...real,
      identity: async (opts = {}) => ({
        ...(await real.identity()),
        ...(opts?.revealMnemonic ? { mnemonic: words } : {})
      })
    }
    const state = {
      ...fakeState(),
      node,
      settings: createSettings(storage, {}),
      apiToken: 'synthetic'
    }
    const port = await serve(t, state, null)
    const tokens = words.split(' ')
    const holds = (text) =>
      text.toLowerCase().includes(seed) ||
      tokens
        .slice(2)
        .some((_, i) => new RegExp(tokens.slice(i, i + 3).join('[^a-z]+'), 'i').test(text))
    assert.ok(holds(JSON.stringify({ words: tokens })) && holds(words), 'the check sees the words')
    let answered = 0
    const silent = []
    for (const path of allPaths()) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const body = { mnemonic: words, masterSeed: '', code: 'PT-XXXX', key: 'none' }
        const res = await send(port, method, `${path}?reveal=1&revealMnemonic=1&mnemonic=1`, {
          body,
          headers: { authorization: 'Bearer synthetic' },
          ms: 1500
        })
        if (res.status === 200) answered++
        if (res.status === 0) silent.push(`${method} ${path}`)
        assert.ok(!holds(res.text), `${method} ${path} returned the words`)
      }
    }
    assert.deepEqual(silent, [], 'every route answered')
    assert.ok(answered > 60, `${answered} replies with content`)
  }
)
