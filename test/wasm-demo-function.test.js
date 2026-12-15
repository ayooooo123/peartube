import test from 'node:test'
import assert from 'node:assert/strict'
// Dynamic import: on a base without the module, the tests fail by assertion instead of at load.
const fn = await import('../web/demo/cf-pages-assets-function.js').catch(() => ({}))

function exported(name) {
  assert.equal(typeof fn[name], 'function', `cf-pages-assets-function exports ${name}`)
  return fn[name]
}
const rankEncodings = (...args) => exported('rankEncodings')(...args)
const cacheControlFor = (...args) => exported('cacheControlFor')(...args)
const onRequest = (...args) => exported('onRequest')(...args)

function mockEnv(files) {
  const seen = []
  return {
    seen,
    ASSETS: {
      async fetch(req) {
        const url = new URL(req.url)
        seen.push({ pathname: url.pathname, method: req.method })
        const body = files[url.pathname]
        if (!body) return new Response('Not Found', { status: 404 })
        return new Response(body, {
          status: 200,
          headers: { 'content-length': String(body.length) }
        })
      }
    }
  }
}

test('rankEncodings follows RFC 9110 quality, aliases, q=0 exclusion, and tie-breaks', () => {
  assert.deepEqual(rankEncodings('gzip, deflate, br'), ['br', 'gzip', 'identity'])
  assert.deepEqual(rankEncodings('br;q=0, gzip;q=1'), ['gzip', 'identity'])
  assert.deepEqual(rankEncodings('x-gzip;q=0.8, br;q=0.4'), ['gzip', 'br', 'identity'])
  assert.deepEqual(rankEncodings('identity;q=1, gzip;q=0.5'), ['identity', 'gzip'])
  assert.deepEqual(rankEncodings('gzip;q=1, x-gzip;q=0'), ['identity'])
  assert.deepEqual(rankEncodings(null), ['br', 'gzip', 'identity'])
  assert.deepEqual(rankEncodings(''), ['identity'])
  assert.deepEqual(rankEncodings('*;q=0'), [])
})

test('cacheControlFor marks only versioned ?v= URLs immutable', () => {
  assert.match(cacheControlFor(new URL('https://example.com/assets/a.wasm?v=1')), /\bimmutable\b/)
  assert.doesNotMatch(
    cacheControlFor(new URL('https://example.com/assets/a.wasm')),
    /\bimmutable\b/
  )
})

test('onRequest serves .wasm.br for br, .wasm.gz for br;q=0, identity for empty header, and 406 for *;q=0', async () => {
  const files = {
    '/assets/peartube_web_lite.wasm': Buffer.from('raw-wasm-bytes'),
    '/assets/peartube_web_lite.wasm.gz': Buffer.from('gz-bytes'),
    '/assets/peartube_web_lite.wasm.br': Buffer.from('br-bytes')
  }

  const envBr = mockEnv(files)
  const resBr = await onRequest({
    request: new Request('https://example.com/assets/peartube_web_lite.wasm?v=abc', {
      headers: { 'Accept-Encoding': 'gzip, br' }
    }),
    env: envBr
  })
  assert.equal(resBr.status, 200)
  assert.equal(resBr.headers.get('content-encoding'), 'br')
  assert.equal(resBr.headers.get('content-type'), 'application/wasm')
  assert.equal(resBr.headers.get('content-length'), String(Buffer.from('br-bytes').length))
  assert.match(resBr.headers.get('cache-control') || '', /\bimmutable\b/)
  assert.equal(await resBr.text(), 'br-bytes')

  const resGz = await onRequest({
    request: new Request('https://example.com/assets/peartube_web_lite.wasm', {
      headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' }
    }),
    env: mockEnv(files)
  })
  assert.equal(resGz.status, 200)
  assert.equal(resGz.headers.get('content-encoding'), 'gzip')
  assert.equal(await resGz.text(), 'gz-bytes')

  const resId = await onRequest({
    request: new Request('https://example.com/assets/peartube_web_lite.wasm', {
      headers: { 'Accept-Encoding': '' }
    }),
    env: mockEnv(files)
  })
  assert.equal(resId.status, 200)
  assert.equal(resId.headers.get('content-encoding'), null)
  assert.equal(await resId.text(), 'raw-wasm-bytes')

  const res406 = await onRequest({
    request: new Request('https://example.com/assets/peartube_web_lite.wasm', {
      headers: { 'Accept-Encoding': '*;q=0' }
    }),
    env: mockEnv(files)
  })
  assert.equal(res406.status, 406)

  const resHead = await onRequest({
    request: new Request('https://example.com/assets/peartube_web_lite.wasm', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'br' }
    }),
    env: mockEnv(files)
  })
  assert.equal(resHead.status, 200)
  assert.equal(resHead.headers.get('content-encoding'), 'br')
  assert.equal(resHead.headers.get('content-length'), String(Buffer.from('br-bytes').length))
  assert.equal(await resHead.text(), '')
})

test('onRequest passes non-.wasm paths directly to ASSETS', async () => {
  const env = mockEnv({ '/assets/player-worker.js': Buffer.from('console.log(1)') })
  const res = await onRequest({
    request: new Request('https://example.com/assets/player-worker.js'),
    env
  })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'console.log(1)')
})
