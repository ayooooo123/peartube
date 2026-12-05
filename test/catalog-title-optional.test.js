// The title page and the catalog sheet only add details from /v1/catalog/title. For a title that no source knows,
// they ask with optional=1 and get 204, not a 404 that the browser console reports (ui-browser consoleClean).
// A metadata source that fails must still show as an error, also with optional=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createApi } from '../src/http.js'
import { createCatalogService } from '../src/external/catalog.js'

const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
const close = (srv) => new Promise((resolve) => srv.close(resolve))

test('GET /v1/catalog/title: 204 for an unknown title with optional=1, 502 when the metadata source fails', async (t) => {
  // A local Cinemeta. tt0133093 exists, tt0000404 is unknown, tt0000503 hits an outage, tt0000200 answers non-JSON.
  const cinemeta = createServer((req, res) => {
    if (req.url === '/meta/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({ meta: { id: 'tt0133093', name: 'The Matrix', type: 'movie' } })
      )
    }
    if (req.url.includes('tt0000503')) {
      res.writeHead(503)
      return res.end('down')
    }
    if (req.url.includes('tt0000200')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<html>captive portal</html>')
    }
    res.writeHead(404)
    res.end()
  })
  await listen(cinemeta)
  t.after(() => close(cinemeta))

  let cinemetaUrl = `http://127.0.0.1:${cinemeta.address().port}`
  const external = createCatalogService({
    getNode: () => null,
    getCinemetaUrl: () => cinemetaUrl,
    allowPrivate: true
  })
  const srv = createApi({ node: null, external, fallbackStatus: { peers: 0 } })
  await listen(srv)
  t.after(() => close(srv))
  const base = `http://127.0.0.1:${srv.address().port}/v1/catalog/title/`

  const missing = await fetch(base + 'tt0000404?optional=1&type=movie')
  assert.equal(missing.status, 204)
  assert.equal(await missing.text(), '')

  const strict = await fetch(base + 'tt0000404?type=movie')
  assert.equal(strict.status, 404)
  assert.equal((await strict.json()).error, 'Title metadata not found')

  const known = await fetch(base + 'tt0133093?optional=1')
  assert.equal(known.status, 200)
  assert.equal((await known.json()).title, 'The Matrix')

  const outage = await fetch(base + 'tt0000503?optional=1')
  assert.equal(outage.status, 502)
  assert.match((await outage.json()).error, /HTTP 503/)

  const garbage = await fetch(base + 'tt0000200?optional=1')
  assert.equal(garbage.status, 502)

  // Nothing listens: the lookup throws, which is a failure, not an absent title.
  const dead = createServer()
  await listen(dead)
  cinemetaUrl = `http://127.0.0.1:${dead.address().port}`
  await close(dead)
  const refused = await fetch(base + 'tt0000405?optional=1')
  assert.equal(refused.status, 502)
})
