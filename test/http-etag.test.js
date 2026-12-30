// The relay's page and library list answer "you already have this" (304), and never when anything changed, when the
// request failed, or on the owner's routes.
import test from 'node:test'
import assert from 'node:assert/strict'
import sodium from 'sodium-native'
import { request } from 'node:http'
import { createApi } from '../src/http.js'

const TOKEN = 'test-token'
const auth = { authorization: `Bearer ${TOKEN}` }

async function relay(t) {
  const node = {
    rows: [{ id: 'clip:one', title: 'One', streamUrl: 'http://127.0.0.1:1/?key=one' }],
    blobServer: { host: '127.0.0.1', port: 1 },
    search: async () => {
      if (node.failure) throw node.failure
      return node.rows
    },
    identity: async () => ({ secret: 'identity' }),
    vaultStatus: () => ({ secret: 'vault' })
  }
  const settings = { view: () => ({ secret: 'settings' }) }
  const api = createApi({ node, settings, acquirer: null, mirror: null, apiToken: TOKEN })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    api.close()
    api.closeAllConnections()
  })
  const ask = (path, headers = {}, method = 'GET') =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: api.address().port, path, method, headers },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          )
          res.on('error', reject)
        }
      )
      req.on('error', reject)
      req.end()
    })
  return { node, ask }
}

// Every form of If-None-Match a browser or a proxy may send for a copy it holds.
const matching = (etag) => [etag, `W/${etag}`, `"other", ${etag}`, `"other",W/${etag} , "b"`, '*']
const stale = (etag) => [
  `"${'0'.repeat(32)}"`,
  `W/"${'0'.repeat(32)}"`,
  etag.slice(1, -1),
  '""',
  ''
]

for (const path of ['/', '/v1/entries', '/web/player-worker.js']) {
  test(`GET ${path}: 304 for a copy the client holds, the whole body for any other`, async (t) => {
    const { ask } = await relay(t)
    const first = await ask(path)
    assert.equal(first.status, 200)
    assert.equal((await ask(path, { 'if-none-match': '*' })).status, 304, 'a second visit')
    const { etag } = first.headers
    // The library is for the browser that asked, never for a shared proxy.
    const cacheControl = path === '/v1/entries' ? 'private, no-cache' : 'no-cache'
    assert.equal(first.headers['cache-control'], cacheControl)
    const digest = Buffer.alloc(32)
    sodium.crypto_generichash(digest, first.body)
    assert.equal(
      etag,
      `"${digest.toString('hex').slice(0, 32)}"`,
      'the tag is the hash of the bytes sent'
    )

    for (const value of matching(etag)) {
      const res = await ask(path, { 'if-none-match': value })
      assert.equal(res.status, 304, value)
      assert.equal(res.body.length, 0, value)
      assert.equal(res.headers.etag, etag, value)
      assert.equal(res.headers['cache-control'], cacheControl, value)
      assert.equal(res.headers['access-control-allow-origin'], '*', value)
    }
    for (const value of stale(etag)) {
      const res = await ask(path, { 'if-none-match': value })
      assert.equal(res.status, 200, `"${value}" names another version`)
      assert.ok(res.body.equals(first.body))
    }
  })
}

test('a compressed web asset: the 304 names the same variant as the 200', async (t) => {
  const { ask } = await relay(t)
  const path = '/web/peartube_web_lite.wasm'
  const tags = new Set()
  for (const encoding of ['br', 'gzip']) {
    const accept = { 'accept-encoding': encoding }
    const full = await ask(path, accept)
    assert.equal(full.status, 200, encoding)
    assert.equal(full.headers['content-encoding'], encoding)
    assert.equal(full.headers.vary, 'accept-encoding', encoding)
    const { etag } = full.headers
    tags.add(etag)
    const held = await ask(path, { ...accept, 'if-none-match': etag })
    assert.equal(held.status, 304, encoding)
    assert.equal(held.headers.vary, 'accept-encoding', encoding)
    assert.equal(held.headers.etag, etag, encoding)
    const plain = await ask(path, { 'if-none-match': etag })
    assert.equal(plain.status, 200, 'a held compressed copy is not the plain one')
  }
  assert.equal(tags.size, 2, 'each encoding has its own tag')
})

test('/: keeps its headers, answers HEAD, and sends the whole page after a cut download', async (t) => {
  const { ask } = await relay(t)
  const get = await ask('/')
  const head = await ask('/', {}, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body.length, 0)
  for (const res of [get, head]) {
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8')
    assert.equal(res.headers['content-length'], String(get.body.length))
    assert.equal(res.headers['cache-control'], 'no-cache')
    assert.equal(res.headers['access-control-allow-origin'], '*')
    assert.equal(res.headers['cross-origin-opener-policy'], 'same-origin')
    assert.equal(res.headers['cross-origin-embedder-policy'], 'credentialless')
    assert.equal(res.headers.etag, get.headers.etag)
  }
  assert.equal((await ask('/', { 'if-none-match': get.headers.etag }, 'HEAD')).status, 304)
  // A browser that kept half of the page asks for the rest. The relay has no ranges here, so it sends all of it.
  const rest = await ask('/', { range: 'bytes=300000-', 'if-range': get.headers.etag })
  assert.equal(rest.status, 200)
  assert.ok(rest.body.equals(get.body))
})

test('/v1/entries: a changed row, another host or a failed read is never a 304', async (t) => {
  const { node, ask } = await relay(t)
  const { etag } = (await ask('/v1/entries')).headers
  assert.ok(etag)

  const other = await ask('/v1/entries', { host: 'relay.local:8174', 'if-none-match': etag })
  assert.equal(other.status, 200, 'the links name another host')
  assert.match(JSON.parse(other.body).results[0].streamUrl, /^http:\/\/relay\.local:8174\//)

  node.rows = [{ ...node.rows[0], seeders: 1 }]
  const changed = await ask('/v1/entries', { 'if-none-match': etag })
  assert.equal(changed.status, 200, 'one field of one row changed')
  assert.equal(JSON.parse(changed.body).results[0].seeders, 1)
  assert.notEqual(changed.headers.etag, etag)

  node.failure = Object.assign(new Error('refused'), { status: 403 })
  for (const value of ['*', changed.headers.etag]) {
    const refused = await ask('/v1/entries', { 'if-none-match': value })
    assert.equal(refused.status, 403)
    assert.deepEqual(JSON.parse(refused.body), { error: 'refused' })
    assert.equal(refused.headers.etag, undefined)
  }
})

test('owner routes carry no tag, are never a 304, and still refuse a caller without the token', async (t) => {
  const { ask } = await relay(t)
  for (const path of ['/v1/settings', '/v1/identity', '/v1/vault/status']) {
    const res = await ask(path, { ...auth, 'if-none-match': '*', 'accept-encoding': 'gzip, br' })
    assert.equal(res.status, 200, path)
    assert.ok(JSON.parse(res.body).secret, path)
    assert.equal(res.headers.etag, undefined, path)
    assert.equal(res.headers['content-encoding'], undefined, path)
    assert.equal((await ask(path, { 'if-none-match': '*' })).status, 401, path)
  }
  assert.equal((await ask('/v1/entries', { 'if-none-match': '*' }, 'POST')).status, 401)
})
