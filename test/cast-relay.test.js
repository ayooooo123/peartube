import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createCastStreamRelay, isHttpStreamUrl, isLoopbackHost, urlIsLoopback } from '../src/cast-relay.js'

test('cast-relay classifies HTTP and loopback URLs', () => {
  assert.equal(isHttpStreamUrl('http://127.0.0.1:8174/v1/discover/stream/abc'), true)
  assert.equal(isHttpStreamUrl('HTTPS://cdn.example.com/video.mp4'), true)
  assert.equal(isHttpStreamUrl('peartube://watch/abc'), false)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('192.168.1.20'), false)
  assert.equal(urlIsLoopback('http://127.0.0.1:8174/stream'), true)
  assert.equal(urlIsLoopback('http://192.168.1.20:8174/stream'), false)
})

test('cast-relay proxies loopback Range requests and revokes on clear', async t => {
  const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
  const upstream = createServer((req, res) => {
    if (req.headers.range === 'bytes=4-9') {
      res.writeHead(206, {
        'content-type': 'video/mp2t',
        'content-range': `bytes 4-9/${payload.length}`,
        'accept-ranges': 'bytes',
        'content-length': '6'
      })
      if (req.method === 'HEAD') return res.end()
      return res.end(payload.subarray(4, 10))
    }
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'accept-ranges': 'bytes',
      'content-length': String(payload.length)
    })
    if (req.method === 'HEAD') return res.end()
    res.end(payload)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upPort = upstream.address().port
  const relay = createCastStreamRelay()
  t.after(async () => {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  })

  await assert.rejects(() => relay.expose(`http://192.168.1.5:${upPort}/x`, '192.168.1.25'))
  await assert.rejects(() => relay.expose(`http://127.0.0.1:${upPort}/x`, '127.0.0.1'))

  const exposed = await relay.expose(`http://127.0.0.1:${upPort}/v1/discover/stream/abc`, '192.168.1.25')
  assert.match(exposed, /^http:\/\/192\.168\.1\.25:\d+\/cast-relay\/[0-9a-f]{32}$/)
  const localUrl = exposed.replace('192.168.1.25', '127.0.0.1')

  const headRes = await fetch(localUrl, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-type'), 'video/mp2t')
  assert.equal(headRes.headers.get('content-length'), String(payload.length))

  const rangeRes = await fetch(localUrl, { headers: { range: 'bytes=4-9' } })
  assert.equal(rangeRes.status, 206)
  assert.equal(await rangeRes.text(), '456789')

  const badMethod = await fetch(localUrl, { method: 'POST' })
  assert.equal(badMethod.status, 405)

  const badToken = await fetch(localUrl.replace(/[0-9a-f]{32}$/, '0'.repeat(32)))
  assert.equal(badToken.status, 404)

  relay.clear()
  const revoked = await fetch(localUrl)
  assert.equal(revoked.status, 404)
})
