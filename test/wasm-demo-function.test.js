import test from 'node:test'
import assert from 'node:assert/strict'
// Dynamic import: on a base without the module, the tests fail by assertion instead of at load.
const fn = await import('../web/demo/cf-pages-assets-function.js').catch(() => ({}))

const FILES = {
  '/assets/peartube_web_lite.wasm': Buffer.from('raw-wasm-bytes'),
  '/assets/peartube_web_lite.wasm.gz': Buffer.from('gz-bytes'),
  '/assets/peartube_web_lite.wasm.br': Buffer.from('br-bytes')
}

function mockEnv(files, bodyFor = (body) => body) {
  const seen = []
  return {
    seen,
    ASSETS: {
      async fetch(req) {
        const url = new URL(req.url)
        seen.push({
          pathname: url.pathname,
          method: req.method,
          acceptEncoding: req.headers.get('accept-encoding')
        })
        const body = files[url.pathname]
        if (!body) return new Response('Not Found', { status: 404 })
        return new Response(bodyFor(body), {
          status: 200,
          headers: { 'content-length': String(body.length) }
        })
      }
    }
  }
}

// Calls the Pages function the way Cloudflare does. `accept: undefined` sends no Accept-Encoding header.
async function serve(
  accept,
  { path = '/assets/peartube_web_lite.wasm', method = 'GET', env, cf } = {}
) {
  assert.equal(typeof fn.onRequest, 'function', 'cf-pages-assets-function exports onRequest')
  const headers = accept === undefined ? {} : { 'Accept-Encoding': accept }
  const request = new Request(`https://example.com${path}`, { method, headers })
  if (cf) Object.defineProperty(request, 'cf', { value: cf })
  return fn.onRequest({ request, env: env || mockEnv(FILES) })
}

// Records the Workers-only `encodeBody` init option, which Node's Response ignores.
async function withWorkersGlobals(run) {
  const NodeResponse = globalThis.Response
  const hadFixed = 'FixedLengthStream' in globalThis
  const savedFixed = globalThis.FixedLengthStream
  const encodeBodies = []
  const fixedLengths = []
  globalThis.Response = class extends NodeResponse {
    constructor(body, init) {
      super(body, init)
      encodeBodies.push(init?.encodeBody)
    }
  }
  globalThis.FixedLengthStream = class {
    constructor(length) {
      fixedLengths.push(length)
      const { readable, writable } = new TransformStream()
      this.readable = readable
      this.writable = writable
    }
  }
  try {
    return await run({ encodeBodies, fixedLengths })
  } finally {
    globalThis.Response = NodeResponse
    if (hadFixed) globalThis.FixedLengthStream = savedFixed
    else delete globalThis.FixedLengthStream
  }
}

test('onRequest picks the encoding by RFC 9110 quality, aliases, q=0 exclusion and tie-breaks', async () => {
  const cases = [
    ['gzip, deflate, br', 'br', 'br-bytes'],
    ['br;q=0, gzip;q=1', 'gzip', 'gz-bytes'],
    ['x-gzip;q=0.8, br;q=0.4', 'gzip', 'gz-bytes'],
    ['identity;q=1, gzip;q=0.5', null, 'raw-wasm-bytes'],
    ['gzip;q=1, x-gzip;q=0', null, 'raw-wasm-bytes'],
    [undefined, 'br', 'br-bytes'],
    ['', null, 'raw-wasm-bytes']
  ]
  for (const [accept, encoding, body] of cases) {
    const res = await serve(accept)
    assert.equal(res.status, 200, `Accept-Encoding ${JSON.stringify(accept)}`)
    assert.equal(
      res.headers.get('content-encoding'),
      encoding,
      `Accept-Encoding ${JSON.stringify(accept)}`
    )
    assert.equal(res.headers.get('content-type'), 'application/wasm')
    assert.equal(res.headers.get('vary'), 'Accept-Encoding')
    assert.equal(await res.text(), body, `Accept-Encoding ${JSON.stringify(accept)}`)
  }

  const res406 = await serve('*;q=0')
  assert.equal(res406.status, 406)
  assert.equal(res406.headers.get('cache-control'), 'no-store')
})

test('onRequest prefers cf.clientAcceptEncoding and falls back to the next acceptable sibling', async () => {
  const fromCf = await serve('br', { cf: { clientAcceptEncoding: 'gzip' } })
  assert.equal(fromCf.headers.get('content-encoding'), 'gzip')
  assert.equal(await fromCf.text(), 'gz-bytes')

  const noGzip = { ...FILES }
  delete noGzip['/assets/peartube_web_lite.wasm.gz']
  const env = mockEnv(noGzip)
  const fallback = await serve('x-gzip;q=0.8, br;q=0.4', { env })
  assert.equal(fallback.headers.get('content-encoding'), 'br')
  assert.equal(await fallback.text(), 'br-bytes')
  assert.deepEqual(
    env.seen.map((s) => [s.pathname, s.acceptEncoding]),
    [
      ['/assets/peartube_web_lite.wasm.gz', 'identity'],
      ['/assets/peartube_web_lite.wasm.br', 'identity']
    ]
  )
})

test('onRequest marks only versioned ?v= URLs immutable', async () => {
  const versioned = await serve('br', { path: '/assets/peartube_web_lite.wasm?v=abc' })
  assert.match(versioned.headers.get('cache-control') || '', /\bimmutable\b/)
  assert.match(versioned.headers.get('cache-control') || '', /\bno-transform\b/)

  const plain = await serve('br')
  assert.doesNotMatch(plain.headers.get('cache-control') || '', /\bimmutable\b/)
  assert.match(plain.headers.get('cache-control') || '', /\bmax-age=3600\b/)

  const missing = await serve('br', { path: '/assets/missing.wasm' })
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('cache-control'), 'no-store')
})

test('onRequest answers HEAD with the chosen representation headers and no body', async () => {
  await withWorkersGlobals(async ({ encodeBodies }) => {
    const res = await serve('br', { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-encoding'), 'br')
    assert.equal(
      res.headers.get('content-length'),
      String(FILES['/assets/peartube_web_lite.wasm.br'].length)
    )
    assert.equal(await res.text(), '')
    assert.equal(encodeBodies.at(-1), 'manual', 'HEAD must not let the edge recompress')
  })
})

test('onRequest streams precompressed siblings through FixedLengthStream with encodeBody manual', async () => {
  await withWorkersGlobals(async ({ encodeBodies, fixedLengths }) => {
    const br = await serve('br')
    assert.equal(br.headers.get('content-encoding'), 'br')
    assert.equal(await br.text(), 'br-bytes')
    assert.equal(encodeBodies.at(-1), 'manual', 'a precompressed body must use encodeBody: manual')
    assert.deepEqual(fixedLengths, [FILES['/assets/peartube_web_lite.wasm.br'].length])

    const gz = await serve('gzip')
    assert.equal(gz.headers.get('content-encoding'), 'gzip')
    assert.equal(await gz.text(), 'gz-bytes')
    assert.equal(encodeBodies.at(-1), 'manual', 'a precompressed body must use encodeBody: manual')

    // Identity carries no Content-Encoding; a missing encodeBody is Cloudflare's default, automatic.
    const identity = await serve('')
    assert.equal(identity.headers.get('content-encoding'), null)
    assert.equal(await identity.text(), 'raw-wasm-bytes')
    assert.equal(encodeBodies.at(-1) ?? 'automatic', 'automatic')
  })
})

// A swallowed failure would leave the client's read hanging, so the test is bounded.
test(
  'onRequest surfaces a failed sibling stream to the client and the log',
  { timeout: 5000 },
  async () => {
    const failure = new Error('asset stream broke')
    const env = mockEnv(
      FILES,
      (body) =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(body.subarray(0, 2)))
            controller.error(failure)
          }
        })
    )
    const logged = []
    const consoleError = console.error
    console.error = (...args) => logged.push(args)
    try {
      await withWorkersGlobals(async () => {
        const res = await serve('br', { env })
        assert.equal(res.status, 200)
        await assert.rejects(res.text(), /asset stream broke/)
        await new Promise((resolve) => setImmediate(resolve))
      })
    } finally {
      console.error = consoleError
    }
    assert.ok(
      logged.some((args) => args.includes(failure)),
      'a pipeTo failure must be logged with its error, not swallowed'
    )
  }
)

test('onRequest passes non-.wasm paths directly to ASSETS', async () => {
  const env = mockEnv({ '/assets/player-worker.js': Buffer.from('console.log(1)') })
  const res = await serve(undefined, { path: '/assets/player-worker.js', env })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'console.log(1)')
  assert.deepEqual(env.seen, [
    { pathname: '/assets/player-worker.js', method: 'GET', acceptEncoding: null }
  ])
})
