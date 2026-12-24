import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createCatalogService } from '../src/external/catalog.js'

const WALTONS = { id: 'tt0068149', type: 'series', name: 'The Waltons', releaseInfo: '1972-1981' }
const SAVED = { id: 'tt0133093', type: 'series', name: 'Saved Show' }

// A Cinemeta stand-in that answers after `delayMs` and records when each answer went out.
async function cinemeta(t, delayMs = 150) {
  const answered = []
  const srv = http.createServer((req, res) => {
    setTimeout(() => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ metas: [WALTONS, SAVED] }))
      answered.push(performance.now())
    }, delayMs)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  return { url: `http://127.0.0.1:${srv.address().port}`, answered }
}

async function timedBrowse(catalog, query) {
  const res = await catalog.browse(query)
  return { res, at: performance.now() }
}

test('catalog results arrive within 1 s of the catalog answer while the library listing never finishes', async (t) => {
  const { url, answered } = await cinemeta(t)
  let listings = 0
  let finishListing = null
  const node = {
    search: () => {
      listings++
      return new Promise((resolve) => {
        finishListing = resolve
      })
    }
  }
  const catalog = createCatalogService({
    getNode: () => node,
    getCinemetaUrl: () => url,
    allowPrivate: true
  })
  const query = { type: 'series', query: 'waltons' }

  const fresh = await Promise.race([
    timedBrowse(catalog, query),
    new Promise((resolve) => setTimeout(() => resolve(null), 3_000))
  ])
  assert.ok(fresh, 'a fresh search must not wait for the library listing')
  assert.ok(
    fresh.at - answered[0] < 1_000,
    `results came ${Math.round(fresh.at - answered[0])} ms after the catalog answered`
  )
  assert.equal(fresh.res.source, 'cinemeta')
  assert.equal(fresh.res.items[0].title, 'The Waltons')
  assert.equal(fresh.res.items[0].inLibrary, false, 'no badge is invented without a listing')

  const startCached = performance.now()
  const cached = await Promise.race([
    catalog.browse(query),
    new Promise((resolve) => setTimeout(() => resolve(null), 3_000))
  ])
  assert.ok(cached, 'a cached search must not wait for the library listing')
  assert.ok(
    performance.now() - startCached < 100,
    'a repeat search while the first listing is stuck returns at once'
  )
  assert.equal(cached.items[0].title, 'The Waltons')
  assert.equal(listings, 1, 'searches share the one listing that is still running')

  // The listing lands later: the next search carries its badges.
  finishListing([{ id: `imdb:${SAVED.id}:s01e01`, local: true, size: 10, cachedBytes: 10 }])
  await new Promise((resolve) => setImmediate(resolve))
  const badged = await catalog.browse(query)
  const saved = badged.items.find((item) => item.imdbId === SAVED.id)
  assert.equal(saved.inLibrary, true)
  assert.equal(saved.savedLocally, true)
  assert.equal(saved.libraryCopies, 1)
})

test('catalog results arrive within 1 s of the catalog answer with every followed channel offline', async (t) => {
  const testnet = await createTestnet(3)
  const dirs = []
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-catalog-fast-'))
    dirs.push(dir)
    return dir
  }
  const keys = []
  for (let i = 0; i < 2; i++) {
    const holder = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    keys.push(holder.status().channel)
    await holder.close()
  }
  const node = await createNode({
    storage: tmp(),
    bootstrap: testnet.bootstrap,
    worklet: true,
    sources: keys.map((key, i) => ({ key, kind: 'channel', alias: `Offline ${i}` }))
  })
  t.after(async () => {
    await node.close()
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  const { url, answered } = await cinemeta(t)
  const catalog = createCatalogService({
    getNode: () => node,
    getCinemetaUrl: () => url,
    allowPrivate: true
  })

  const [series, movie] = await Promise.all([
    timedBrowse(catalog, { type: 'series', query: 'waltons' }),
    timedBrowse(catalog, { type: 'movie', query: 'waltons' })
  ])
  const lastAnswer = Math.max(...answered)
  for (const { res, at } of [series, movie]) {
    assert.ok(
      at - lastAnswer < 1_000,
      `results came ${Math.round(at - lastAnswer)} ms after the catalog answered`
    )
    assert.equal(res.items[0].title, 'The Waltons')
  }
})
