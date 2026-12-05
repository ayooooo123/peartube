// The title page and the catalog sheet only add details from /v1/catalog/title. For a title that no source knows,
// they ask with optional=1 and get 204, not a 404 that the browser console reports (ui-browser consoleClean).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi } from '../src/http.js'

test('GET /v1/catalog/title answers an unknown title with 204 when optional=1, and 404 without it', async (t) => {
  const external = {
    titleDetail: async (id) => {
      if (id === 'tt0133093') return { imdbId: id, title: 'The Matrix' }
      if (id === 'tt0000000') throw Object.assign(new Error('Cinemeta is down'), { status: 502 })
      throw Object.assign(new Error('Title metadata not found'), { status: 404 })
    }
  }
  const srv = createApi({ node: null, external, fallbackStatus: { peers: 0 } })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const base = `http://127.0.0.1:${srv.address().port}/v1/catalog/title/`

  const missing = await fetch(base + 'tt9999999?optional=1&type=movie')
  assert.equal(missing.status, 204)
  assert.equal(await missing.text(), '')

  const strict = await fetch(base + 'tt9999999?type=movie')
  assert.equal(strict.status, 404)
  assert.equal((await strict.json()).error, 'Title metadata not found')

  const known = await fetch(base + 'tt0133093?optional=1')
  assert.equal(known.status, 200)
  assert.equal((await known.json()).title, 'The Matrix')

  // Only "not found" is empty: a failing source is still an error.
  const down = await fetch(base + 'tt0000000?optional=1')
  assert.equal(down.status, 502)
})
