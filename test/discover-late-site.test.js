import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { createDiscoverBrowse } from '../src/discover-browse.js'
import { createApi } from '../src/http.js'

const DEAD = Infinity
const SITES = ['youtube', 'odysee', 'peertube']
const CLAIM = 'c'.repeat(40)

const youtubeReply = (rows) => ({
  contents: {
    twoColumnSearchResultsRenderer: {
      primaryContents: {
        sectionListRenderer: {
          contents: [
            {
              itemSectionRenderer: {
                contents: rows
                  ? [{ videoRenderer: { videoId: 'aaaaaaaaaaa', title: { simpleText: 'YT' } } }]
                  : []
              }
            }
          ]
        }
      }
    }
  }
})
const peertubeReply = (rows) => ({
  data: rows ? [{ uuid: 'u1', url: 'https://tube.example/w/u1', name: 'PT' }] : []
})

// `ms`: how long one request to a site takes. Odysee needs two in a row. `status`: the site refuses at once.
function setup(t, plan) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const reply = (url) => {
    if (url.includes('youtube.com')) return ['youtube', youtubeReply(plan.youtube?.rows !== 0)]
    if (url.includes('sepiasearch.org/api/v1/search/videos'))
      return ['peertube', peertubeReply(plan.peertube?.rows !== 0)]
    if (url.includes('sepiasearch.org')) return ['peertube', { data: [] }]
    if (url.includes('claimType=channel')) return ['odysee', []]
    if (url.includes('lighthouse.odysee.tv')) return ['odysee', [{ name: 'n', claimId: CLAIM }]]
    const claim = { claim_id: CLAIM, name: 'n', value: { title: 'OD' } }
    return ['odysee', { result: { [`lbry://n#${CLAIM}`]: claim } }]
  }
  const fetchBytes = (url, { timeoutMs }) =>
    new Promise((resolve, reject) => {
      const [site, body] = reply(url)
      const { ms = 100, status = 200 } = plan[site] || {}
      if (ms > timeoutMs) setTimeout(() => reject(new Error('Timed out')), timeoutMs)
      else
        setTimeout(() => resolve({ status, headers: {}, body: b4a.from(JSON.stringify(body)) }), ms)
    })
  const browse = createDiscoverBrowse({
    fetchBytes,
    getCreators: () => [],
    registerThumb: () => '',
    youtubeSiteBase: 'https://www.youtube.com',
    soundcloudSiteBase: 'https://soundcloud.com'
  })
  // Runs a search on the fake clock and says when it answered.
  const search = async (sources = SITES) => {
    const from = Date.now()
    let out = null
    browse({ query: 'cats', sources }).then((res) => {
      out = { res, at: Date.now() - from, shown: res.items.map((i) => i.source).sort() }
    })
    for (let i = 0; i < 500 && !out; i++) await step(t)
    assert.ok(out, 'the search answered')
    return out
  }
  return { browse, search }
}

async function step(t, ms = 100) {
  t.mock.timers.tick(ms)
  await new Promise((resolve) => setImmediate(resolve))
}

const late = (source, message) => ({ source, status: 504, message })

test('all sites healthy: the search answers with the slowest one, without errors', async (t) => {
  const { search } = setup(t, { peertube: { ms: 900 } })
  const { res, at, shown } = await search()
  assert.equal(at, 900)
  assert.deepEqual(shown, ['odysee', 'peertube', 'youtube'])
  assert.deepEqual(res.errors, [])
})

test('one dead site is listed as late 3 s after the first rows, and the other rows show', async (t) => {
  const { search } = setup(t, { peertube: { ms: DEAD } })
  const { res, at, shown } = await search()
  assert.equal(at, 3100)
  assert.deepEqual(shown, ['odysee', 'youtube'])
  assert.deepEqual(res.errors, [late('peertube', 'No answer in 3 s')])
})

test('two dead sites are both listed', async (t) => {
  const { search } = setup(t, { odysee: { ms: DEAD }, peertube: { ms: DEAD } })
  const { res, at, shown } = await search()
  assert.equal(at, 3100)
  assert.deepEqual(shown, ['youtube'])
  assert.deepEqual(
    res.errors.map((e) => e.source),
    ['odysee', 'peertube']
  )
})

test('all sites dead: the search keeps the full time limits', async (t) => {
  const dead = { ms: DEAD }
  const { search } = setup(t, { youtube: dead, odysee: dead, peertube: dead })
  const { res, at } = await search()
  assert.ok(at >= 20_000, `answered after ${at} ms`)
  assert.deepEqual(res.items, [])
  assert.deepEqual(
    res.errors.map((e) => [e.source, e.message]).sort(),
    SITES.map((s) => [s, 'Timed out']).sort()
  )
})

test('a site that answers just before the cut-off is shown', async (t) => {
  const { search } = setup(t, { peertube: { ms: 3000 } })
  const { res, at, shown } = await search()
  assert.equal(at, 3000)
  assert.ok(shown.includes('peertube'))
  assert.deepEqual(res.errors, [])
})

test('a site that answers just after the cut-off changes nothing in the answer', async (t) => {
  const { search } = setup(t, { peertube: { ms: 3200 } })
  const { res, at, shown } = await search()
  assert.equal(at, 3100)
  assert.ok(!shown.includes('peertube'))
  const before = structuredClone(res)
  await step(t, 20_000)
  assert.deepEqual(res, before)
  assert.equal(res.errors.length, 1)
})

test('a slow line moves the cut-off: Odysee still shows when each request takes 4 s', async (t) => {
  const { search } = setup(t, {
    youtube: { ms: 4000 },
    peertube: { ms: DEAD },
    odysee: { ms: 4000 }
  })
  const { res, at, shown } = await search()
  assert.equal(at, 12_000)
  assert.deepEqual(shown, ['odysee', 'youtube'])
  assert.deepEqual(res.errors, [late('peertube', 'No answer in 12 s')])
})

test('a site with zero rows does not start the clock', async (t) => {
  const { search } = setup(t, {
    youtube: { rows: 0 },
    odysee: { ms: DEAD },
    peertube: { ms: 8000 }
  })
  const { at, shown } = await search()
  assert.deepEqual(shown, ['peertube'])
  // 8 s for the first rows, then twice that; Odysee's own limit of 20 s comes first.
  assert.equal(at, 20_000)
})

test('a single selected site keeps its full time limit', async (t) => {
  const slow = setup(t, { peertube: { ms: 9000 } })
  const { res, at, shown } = await slow.search(['peertube'])
  assert.equal(at, 9000)
  assert.deepEqual(shown, ['peertube'])
  assert.deepEqual(res.errors, [])
})

test('a site that fails at once keeps its own error and holds nothing up', async (t) => {
  const { search } = setup(t, { peertube: { status: 500 } })
  const { res, at } = await search()
  assert.equal(at, 200)
  assert.deepEqual(res.errors, [
    { source: 'peertube', status: 502, message: 'PeerTube search answered 500' }
  ])
})

test('YouTube, which may not be late, is waited for and a late site that arrives meanwhile shows', async (t) => {
  const { search } = setup(t, { youtube: { ms: 9000 }, peertube: { ms: 5000 } })
  const { res, at, shown } = await search()
  assert.equal(at, 9000)
  assert.deepEqual(shown, ['odysee', 'peertube', 'youtube'])
  assert.deepEqual(res.errors, [])
})

test('a search the caller gave up on does not touch the next one', async (t) => {
  const { browse } = setup(t, { peertube: { ms: DEAD } })
  const srv = createApi({ node: null, discover: { browse }, fallbackStatus: { peers: 0 } })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    srv.closeAllConnections()
    return new Promise((resolve) => srv.close(resolve))
  })
  const post = (query, signal) =>
    fetch(`http://127.0.0.1:${srv.address().port}/v1/discover/browse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, sources: SITES }),
      signal
    })
  const gone = new AbortController()
  const first = post('dogs', gone.signal)
  first.catch(() => {})
  for (let i = 0; i < 10; i++) await step(t)
  gone.abort()
  await assert.rejects(first, { name: 'AbortError' })

  const from = Date.now()
  let res = null
  const second = post('cats').then((r) => {
    res = r
  })
  for (let i = 0; i < 500 && !res; i++) await step(t)
  await second
  assert.ok(Date.now() - from < 8000, `answered after ${Date.now() - from} ms`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.query, 'cats')
  assert.deepEqual(
    body.errors.map((e) => e.source),
    ['peertube']
  )
})
