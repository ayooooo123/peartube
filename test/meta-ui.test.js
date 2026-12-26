import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'
import { createApi } from '../src/http.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

function makePeerMeta({ includePeerStats = true } = {}) {
  let p2pOnly = false
  let seedFull = false
  const sources = new Map([
    [
      KEY_A,
      {
        key: KEY_A,
        uri: `peartube://meta/${KEY_A}?name=Community`,
        alias: 'Community',
        writable: false,
        seedFull: false,
        active: true
      }
    ]
  ])
  const stats = { peers: 3, peerHits: 9, artHits: 4 }
  const meta = {
    listSources: () => [...sources.values()],
    addSource(spec, opts = {}) {
      const m = String(spec).match(/([0-9a-f]{64})/i)
      if (!m) throw Object.assign(new Error('Invalid metadata source key'), { status: 400 })
      const key = m[1].toLowerCase()
      const alias = opts.alias || ''
      const entry = {
        key,
        uri: `peartube://meta/${key}`,
        alias,
        writable: false,
        seedFull: Boolean(opts.seedFull),
        active: true
      }
      sources.set(key, entry)
      return entry
    },
    removeSource(key) {
      return { removed: sources.delete(String(key).toLowerCase()) }
    },
    isP2pOnly: () => p2pOnly,
    setP2pOnly: (v) => {
      p2pOnly = Boolean(v)
    },
    isSeedFull: () => seedFull,
    setSeedFull: (v) => {
      seedFull = Boolean(v)
    }
  }
  if (includePeerStats) meta.peerStats = () => ({ ...stats })
  return { meta, stats }
}

async function startMetaServer(t, opts = {}) {
  const { meta, stats } = makePeerMeta(opts)
  const srv = createApi({
    loopbackOwner: true,
    node: {
      privateRouting: false,
      meta,
      status: () => ({ tracker: KEY_A, channel: KEY_A }),
      listSources: () => []
    },
    apiToken: null
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  return { base: `http://127.0.0.1:${srv.address().port}`, stats }
}

test('Relay Web UI includes Metadata & artwork settings card and compiles cleanly', () => {
  assert.ok(
    page.includes('Metadata & artwork'),
    'page must include Metadata & artwork settings card'
  )
  assert.ok(page.includes('/v1/meta/sources'), 'page must wire /v1/meta/sources API')
  assert.ok(page.includes('P2P-only metadata'), 'page must include P2P-only metadata switch')
  assert.ok(
    page.includes('Seed full metadata catalog'),
    'page must include Seed full metadata catalog switch'
  )
  assert.ok(
    page.includes('Auto-mirror library metadata'),
    'page must include Auto-mirror library metadata switch'
  )
  assert.ok(
    page.includes('Peer metadata mesh: '),
    'page must include live peer metadata mesh status line'
  )

  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .filter((s) => s.trim())
  assert.ok(scripts.length >= 1, 'page contains at least one inline script')
  for (const [idx, code] of scripts.entries()) {
    assert.doesNotThrow(() => new Function(code), `inline script #${idx} must compile cleanly`)
  }
})

test('GET, POST, and DELETE /v1/meta/sources expose peerMesh stats from node.meta.peerStats()', async (t) => {
  const { base, stats } = await startMetaServer(t, { includePeerStats: true })

  const getRes = await fetch(`${base}/v1/meta/sources`)
  assert.equal(getRes.status, 200)
  const got = await getRes.json()
  assert.deepEqual(
    got.peerMesh,
    stats,
    'GET /v1/meta/sources returns peerMesh from node.meta.peerStats()'
  )

  const postRes = await fetch(`${base}/v1/meta/sources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uri: `peartube://meta/${KEY_B}` })
  })
  assert.equal(postRes.status, 200)
  const posted = await postRes.json()
  assert.deepEqual(
    posted.peerMesh,
    stats,
    'POST /v1/meta/sources returns peerMesh from node.meta.peerStats()'
  )

  const delRes = await fetch(`${base}/v1/meta/sources/${KEY_B}`, { method: 'DELETE' })
  assert.equal(delRes.status, 200)
  const deleted = await delRes.json()
  assert.deepEqual(
    deleted.peerMesh,
    stats,
    'DELETE /v1/meta/sources/:key returns peerMesh from node.meta.peerStats()'
  )

  const noStatsSrv = await startMetaServer(t, { includePeerStats: false })
  const fallbackRes = await fetch(`${noStatsSrv.base}/v1/meta/sources`)
  assert.equal(fallbackRes.status, 200)
  const fallback = await fallbackRes.json()
  assert.equal(
    fallback.peerMesh,
    null,
    'GET /v1/meta/sources returns peerMesh: null when peerStats is absent'
  )
})
