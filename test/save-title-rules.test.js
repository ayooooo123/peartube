// Everybody with the channel link reads the title of every entry, private ones too. So a link, which can hold a token,
// is never a title, and a private save never takes a file name that the person did not see.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import b4a from 'b4a'
import { createNode } from '../src/index.js'
import { createAcquirer } from '../src/acquire.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { createMirrorHost } from '../src/mirror.js'
import { identify } from '../src/identify.js'
import { parseRssItems } from '../src/discover-feeds.js'
import { recentLog } from '../src/diagnostics.js'

// The sources are loopback HTTP servers: opt in to private URLs (src/ssrf.js).
process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'

const SECRET = 'tok3nZq81'
const LINK = `https://user:${SECRET}@cdn.example.com/dl/${SECRET}/movie.mp4?sig=${SECRET}`
const DAY = /^cdn\.example\.com \d{4}-\d\d-\d\d$/
const BODY = b4a.alloc(200_000, 7)

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-title-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A queue whose node stores nothing: `closing` keeps every job queued.
function queue(t, jobs = null) {
  const file = join(scratch(t), 'jobs.json')
  if (jobs) writeFileSync(file, JSON.stringify(jobs))
  const acq = createAcquirer({ closing: true }, file, {})
  t.after(() => acq.close())
  return { acq, file }
}

const save = (acq, fields) =>
  acq.add({ id: 'clip:0123456789abcdef', source: { url: LINK }, ...fields })

async function serve(t, handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const val = await fn()
    if (val) return val
    assert.ok(Date.now() < end, `timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function engine(t) {
  const testnet = await createTestnet(2)
  const storage = scratch(t)
  const node = await createNode({ storage, bootstrap: testnet.bootstrap })
  t.after(async () => {
    await node.close()
    await testnet.destroy()
  })
  return { node, storage }
}

async function rawLog(node) {
  const core = node.channel.local
  let out = ''
  for (let i = 0; i < core.length; i++) out += b4a.toString(await core.get(i), 'latin1')
  return out
}

test('a public save never gets its link as title', (t) => {
  const { acq } = queue(t)
  const noScheme = LINK.replace('https://', '')
  const titles = [
    undefined,
    '',
    '  ',
    LINK,
    ` ${LINK} `,
    noScheme,
    encodeURIComponent(LINK),
    'magnet:?xt=urn:btih:00'
  ]
  for (const title of titles)
    assert.match(String(save(acq, { title }).title), DAY, `title: ${title}`)
})

test('a link inside a title is cut and the rest stays', (t) => {
  const { acq } = queue(t)
  assert.equal(save(acq, { title: `Look ${LINK} here` }).title, 'Look here')
  assert.equal(save(acq, { title: `Look: https://other.example/x?token=${SECRET}` }).title, 'Look')
})

test('a title without a link stays as it is', (t) => {
  const { acq } = queue(t)
  for (const title of [
    'Big Buck Bunny 2008',
    'S01E02: The  end?',
    'AC/DC – Live',
    '1917',
    'example.com',
    '東京物語',
    '(500) Days'
  ])
    assert.equal(save(acq, { title }).title, title)
})

test('a private save without a title is a "Private video"', (t) => {
  const { acq } = queue(t)
  for (const title of ['', LINK]) {
    assert.equal(save(acq, { title, private: true }).title, 'Private video')
    assert.equal(save(acq, { title, source: { url: LINK, private: true } }).title, 'Private video')
  }
  assert.equal(save(acq, { title: 'My film', private: true }).title, 'My film')
})

test('the music fields of a save hold no link', (t) => {
  const { acq } = queue(t)
  const { music } = save(acq, { title: 'Song', music: { title: LINK, artist: `Band ${LINK}` } })
  assert.deepEqual(music, { artist: 'Band' })
})

test('a stored job that is not announced yet loses its link title', (t) => {
  const base = {
    id: 'clip:0123456789abcdef',
    title: LINK,
    created: Date.UTC(2026, 0, 2),
    private: false
  }
  const announce = {
    type: 'announce',
    id: base.id,
    title: LINK,
    music: { title: LINK, artist: 'Band' }
  }
  const { acq, file } = queue(t, [
    { ...base, jobId: 'a', status: 'queued', source: { url: LINK } },
    { ...base, jobId: 'b', status: 'announcing', source: null, announce },
    { ...base, jobId: 'c', status: 'queued', source: { url: LINK }, private: true },
    { ...base, jobId: 'd', status: 'queued', title: 'My film', source: { url: LINK } },
    { ...base, jobId: 'e', status: 'done', source: null, announce, announcedVerified: true }
  ])
  assert.deepEqual(
    acq.list().map((job) => job.title),
    [
      'cdn.example.com 2026-01-02',
      'cdn.example.com 2026-01-02',
      'Private video',
      'My film',
      'cdn.example.com 2026-01-02'
    ]
  )
  acq.close()
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  const announced = (id) => stored.find((job) => job.jobId === id).announce
  assert.equal(announced('b').title, 'cdn.example.com 2026-01-02')
  assert.deepEqual(announced('b').music, { artist: 'Band' })
  // This one is in the channel already: its record stays equal to the entry.
  assert.deepEqual(announced('e'), announce)
})

test('the home relay gets no link and no unseen private file name', async (t) => {
  const posts = []
  const base = await serve(t, (req, res) => {
    const json = (body) => res.end(JSON.stringify(body))
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/v1/acquire') {
      let text = ''
      req.on('data', (c) => (text += c))
      req.once('end', () => {
        posts.push(JSON.parse(text))
        json({ jobId: 'relay-job', status: 'queued' })
      })
    } else if (path === '/stremio/manifest.json') json({ id: 'x', name: 'Films', version: '1.0.0' })
    else if (path === '/stremio/stream/movie/tt0133093.json')
      json({ streams: [{ name: 'Direct', title: 'Secret.Name.1080p.mkv', url: LINK }] })
    else res.writeHead(404).end()
  })
  const ext = createExternalStreaming({
    storage: scratch(t),
    getNode: () => null,
    getAcquirer: () => null,
    allowPrivateUrls: true
  })
  t.after(() => ext.close())
  await ext.updateConfig({
    indexers: [
      { id: 'films', type: 'stremio', name: 'Films', url: `${base}/stremio`, enabled: true }
    ],
    homeRelay: { url: base, apiToken: 'relay', enabled: true }
  })
  const sent = async (req) => {
    await ext.saveToPearTube({ target: 'relay', ...req })
    return posts.pop().title
  }
  assert.match(await sent({ url: LINK }), DAY)
  assert.match(await sent({ url: LINK, title: LINK }), DAY)
  assert.equal(await sent({ url: LINK, private: true }), 'Private video')
  assert.equal(await sent({ url: LINK, title: 'My film' }), 'My film')

  const found = await ext.searchStreams({ id: 'imdb:tt0133093', type: 'movie', title: 'Matrix' })
  const { token } = await ext.resolveCandidate(found.candidates[0].id)
  assert.equal(await sent({ token, private: true }), 'Private video')
  assert.equal(await sent({ token, private: true, title: LINK }), 'Private video')
  assert.equal(await sent({ token, private: true, title: 'My film' }), 'My film')
  assert.ok(!(await sent({ token, title: LINK })).includes(SECRET))
})

test('the suggested title is a file name, never the token in the path', async (t) => {
  const base = await serve(t, (req, res) =>
    res.writeHead(200, { 'content-type': 'video/mp4' }).end()
  )
  assert.equal((await identify(`${base}/dl/${SECRET}?sig=${SECRET}`)).plain.title, 'Untitled')
  assert.equal((await identify(`${base}/dl/Metropolis.1927.mp4`)).plain.title, 'Metropolis')
})

test('a feed item without a title does not show its link', () => {
  const [item] = parseRssItems(
    `<rss><item><link>${LINK.replace('&', '&amp;')}</link><pubDate>Fri, 02 Jan 2026 10:00:00 GMT</pubDate></item></rss>`,
    { source: 'peertube' }
  )
  assert.equal(item.title, 'cdn.example.com 2026-01-02')
})

test(
  'the token of a saved link is in no place that others or the job list show',
  { timeout: 120_000 },
  async (t) => {
    const base = await serve(t, (req, res) =>
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': BODY.length }).end(BODY)
    )
    const { node, storage } = await engine(t)
    const acq = createAcquirer(node, join(storage, 'jobs.json'), {
      concurrency: 1,
      defaultChannel: true
    })
    t.after(() => acq.close())
    const url = `${base}/dl/${SECRET}?token=${SECRET}`
    acq.add({ id: 'clip:0123456789abcde1', title: url, source: { url } })
    acq.add({ id: 'clip:0123456789abcde2', title: url, private: true, source: { url } })
    await until(() => acq.list().every((job) => job.status === 'done'), 'both saves')
    const entries = await node.search(null)
    assert.deepEqual(entries.map((e) => e.title).sort(), ['Private video', 'Untitled'])
    const seen = {
      entries: JSON.stringify(entries),
      public: JSON.stringify(await node.publicEntries()),
      log: await rawLog(node),
      jobs: JSON.stringify(acq.list()),
      jobsFile: readFileSync(join(storage, 'jobs.json'), 'utf8'),
      diagnostics: JSON.stringify(recentLog())
    }
    for (const [place, text] of Object.entries(seen)) assert.ok(!text.includes(SECRET), place)
  }
)

test(
  'a restart between the announce and "done" leaves one entry, without the link',
  { timeout: 120_000 },
  async (t) => {
    const { node, storage } = await engine(t)
    const op = await node.put({ id: 'clip:0123456789abcdef', title: LINK }, Readable.from([BODY]))
    await node.append(op)
    assert.equal((await node.search(null)).length, 1)
    const file = join(storage, 'jobs.json')
    writeFileSync(
      file,
      JSON.stringify([
        {
          jobId: 'k',
          id: op.id,
          title: LINK,
          channel: true,
          private: false,
          status: 'announcing',
          created: Date.now(),
          source: null,
          announce: op
        }
      ])
    )
    const acq = createAcquirer(node, file, { concurrency: 1, defaultChannel: true })
    t.after(() => acq.close())
    await until(() => acq.list()[0].status === 'done', 'the repeated announce')
    const entries = await until(async () => {
      const rows = await node.search(null)
      return rows.every((e) => e.title !== LINK) && rows
    }, 'the new title')
    assert.equal(entries.length, 1)
    assert.match(entries[0].title, DAY)
  }
)

test('an import sidecar cannot make a link the title', { timeout: 120_000 }, async (t) => {
  const { node, storage } = await engine(t)
  const watchDir = join(scratch(t), 'import')
  mkdirSync(watchDir)
  writeFileSync(join(watchDir, 'film.mp4'), BODY)
  writeFileSync(
    join(watchDir, 'film.mp4.json'),
    JSON.stringify({ id: 'clip:0123456789abcdef', title: LINK })
  )
  const host = await createMirrorHost({
    node,
    storage,
    acquirer: null,
    watchDir,
    pollIntervalMs: 0
  })
  t.after(() => host.close())
  const row = await until(async () => {
    await host.run('watch-dir').catch(() => {})
    return (await node.search(null))[0]
  }, 'the import')
  assert.equal(row.id, 'clip:0123456789abcdef')
  assert.ok(!row.title.includes(SECRET), row.title)
})
