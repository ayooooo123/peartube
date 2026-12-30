// A title page asks the library about one IMDb id. It must read that title's rows, not the whole library, and it must
// answer what a full listing answers.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createCatalogService } from '../src/external/catalog.js'
import { generateMnemonic } from '../src/mnemonic.js'

const hex = (s) => createHash('sha256').update(s).digest('hex')
const FILM = 'tt0133093'
const SERIES = 'tt0903747'
const PRIVATE = 'tt0816692'
const REMOVED = 'tt0234215'
const ABSENT = 'tt0242653'

function announce(id, file = id, core = file) {
  const size = 1_000_000
  return {
    type: 'announce',
    id,
    title: `Title ${id}`,
    size,
    sha256: hex(`sha ${file}`),
    blobs: hex(`blobs ${core}`),
    blob: { blockOffset: 0, blockLength: 16, byteOffset: 0, byteLength: size }
  }
}

async function append(node, ops) {
  await node.channel.append(ops.map((op) => b4a.from(JSON.stringify(op))))
  await node.channel.updated()
}

const others = (n) =>
  Array.from({ length: n }, (_, i) => announce(`imdb:tt${String(2_000_000 + i)}`))

// Announces decoded while `fn` runs. Every catalog row that is read goes through JSON.parse (`decodeOp`).
async function decoded(fn) {
  const parse = JSON.parse
  let rows = 0
  JSON.parse = (...args) => {
    const value = parse(...args)
    if (value?.type === 'announce') rows++
    return value
  }
  try {
    return { value: await fn(), rows }
  } finally {
    JSON.parse = parse
  }
}

async function metadataServer(t) {
  const srv = createServer((req, res) => {
    const id = /tt\d+/.exec(req.url)[0]
    const series = id === SERIES
    if (series !== req.url.startsWith('/meta/series/')) return res.writeHead(404).end()
    const videos = [1, 2, 3].map((episode) => ({ season: 1, episode, name: `E${episode}` }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        meta: {
          id,
          name: `Name ${id}`,
          type: series ? 'series' : 'movie',
          ...(series && { videos })
        }
      })
    )
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  return `http://127.0.0.1:${srv.address().port}`
}

const service = (node, base) =>
  createCatalogService({ getNode: () => node, getCinemetaUrl: () => base, allowPrivate: true })

// The page as it is built from a listing of the whole library.
const fromFullListing = (node, base) => service({ ...node, search: () => node.search(null) }, base)

async function assertSamePages(node, base, label) {
  const page = service(node, base)
  const full = fromFullListing(node, base)
  // The first open of a page also stores its metadata, which changes the `source` of the next one.
  for (const id of [FILM, SERIES, PRIVATE, REMOVED, ABSENT]) await full.titleDetail(id)
  const copies = (rows, idPrefix) =>
    rows
      .filter((r) => r.id.startsWith(idPrefix))
      .map((r) => [r.key, r.source, r.locked, r.local, r.cachedBytes])
  const listing = await node.search(null)
  for (const id of [FILM, SERIES, PRIVATE, REMOVED, ABSENT]) {
    const want = await full.titleDetail(id)
    assert.deepEqual(await page.titleDetail(id), want, `${label}: ${id}`)
    assert.deepEqual(await page.titleDetail(`imdb:${id}`), want, `${label}: imdb:${id}`)
    assert.deepEqual(await page.titleDetail(`imdb:${id}:s01e02`), want, `${label}: ${id} episode`)
    const idPrefix = `imdb:${id}`
    assert.deepEqual(
      copies(await node.search(null, { idPrefix }), idPrefix),
      copies(listing, idPrefix),
      `${label}: the same copy of ${id} is listed`
    )
  }
  return page
}

async function until(fn, label) {
  const end = Date.now() + 60_000
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await sleep(100)
  }
}

test(
  'opening a title page reads only that title from the library',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-title-lookup-'))
    const node = await createNode({ storage: dir, bootstrap: [], streamServer: false })
    t.after(async () => {
      await node.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const base = await metadataServer(t)
    await append(node, [
      ...others(300),
      announce(`imdb:${SERIES}:s01e01`),
      announce(`imdb:${SERIES}:s01e03`)
    ])
    const page = service(node, base)
    await page.titleDetail(SERIES)

    const { value, rows } = await decoded(() => page.titleDetail(SERIES))
    assert.equal(value.libraryCopies, 2)
    assert.deepEqual(
      value.episodes.map((e) => e.inLibrary),
      [true, false, true]
    )
    assert.ok(rows <= 2, `read ${rows} library rows for a series with 2 files`)
  }
)

test(
  'a title page answers what a full listing answers, for own and followed channels',
  { timeout: 180_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-title-same-'))
    const testnet = await createTestnet(3)
    const open = []
    t.after(async () => {
      for (const node of open.reverse()) await node.close().catch(() => {})
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })
    const start = async (name, opts) => {
      const node = await createNode({
        storage: join(dir, name),
        bootstrap: testnet.bootstrap,
        ...opts
      })
      open.push(node)
      return node
    }
    const base = await metadataServer(t)
    const film = `imdb:${FILM}`

    const publisher = await start('publisher', { mnemonic: generateMnemonic(12) })
    await append(publisher, [
      ...others(20),
      announce(film, 'file a', 'followed copy'),
      announce(film, 'file b'),
      announce(`imdb:${SERIES}:s01e02`),
      // Longer than the page's id, so it is another title.
      announce(`${film}9`)
    ])
    await publisher.publish(
      { id: `imdb:${PRIVATE}`, title: 'Private', private: true },
      Readable.from([b4a.from('private followed bytes')])
    )

    const viewer = await start('viewer', { mnemonic: generateMnemonic(12) })
    viewer.setupVault({ passphrase: 'title-lookup', iterations: 10_000 })
    await append(viewer, [
      announce(film, 'file a', 'own copy'),
      announce(`imdb:${SERIES}:s01e01`),
      announce(`imdb:${REMOVED}`)
    ])
    await viewer.publish({ id: film, title: 'Saved' }, Readable.from([b4a.from('own film bytes')]))
    const [gone] = await viewer.search(`imdb:${REMOVED}`)
    await viewer.remove(gone.key)

    // Followed, but nothing of it has arrived: its publisher does not exist.
    await viewer.addSource({ key: hex('nobody'), kind: 'channel', alias: 'unsynced' })
    let page = await assertSamePages(viewer, base, 'own channel only')
    let detail = await page.titleDetail(FILM)
    assert.deepEqual([detail.libraryCopies, detail.savedLocally], [2, true])
    assert.equal((await page.titleDetail(REMOVED)).inLibrary, false)
    assert.equal((await page.titleDetail(ABSENT)).inLibrary, false)

    await viewer.addSource({ key: publisher.status().channel, kind: 'channel', alias: 'pub' })
    await until(
      async () => (await viewer.search(`imdb:${PRIVATE}`)).length === 1,
      'the followed channel to sync'
    )
    page = await assertSamePages(viewer, base, 'own and followed')
    detail = await page.titleDetail(FILM)
    assert.equal(detail.libraryCopies, 3, 'one file in two channels counts once')
    detail = await page.titleDetail(SERIES)
    assert.deepEqual(
      detail.episodes.map((e) => e.inLibrary),
      [true, true, false]
    )
    assert.equal((await page.titleDetail(PRIVATE)).inLibrary, true, 'a locked title is listed')

    viewer.lockVault()
    await assertSamePages(viewer, base, 'locked vault')

    await publisher.close()
    page = await assertSamePages(viewer, base, 'publisher offline')
    assert.equal((await page.titleDetail(FILM)).libraryCopies, 3)
  }
)

test(
  'a title page uses the last full listing when the channel blocks are out of reach',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-title-timeout-'))
    const node = await createNode({ storage: dir, bootstrap: [], streamServer: false })
    t.after(async () => {
      await node.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const base = await metadataServer(t)
    await append(node, [...others(5), announce(`imdb:${FILM}`)])
    await node.search(null)
    const { view } = node.channel
    const read = view.createReadStream
    const ranges = []
    view.createReadStream = (range) => {
      ranges.push(range)
      return (async function* () {
        yield* []
        throw Object.assign(new Error('no peer has the block'), { code: 'REQUEST_TIMEOUT' })
      })()
    }
    try {
      const detail = await service(node, base).titleDetail(FILM)
      assert.equal(detail.inLibrary, true)
      assert.equal(detail.libraryCopies, 1)
    } finally {
      view.createReadStream = read
    }
    assert.equal(ranges.length, 1)
    assert.ok(ranges[0].timeout > 0, 'the read gives up when no peer has the block')
  }
)
