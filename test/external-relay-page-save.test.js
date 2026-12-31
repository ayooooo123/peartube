// saveToPearTube with target 'relay': a Discover page URL with no stream token goes to the home relay's /v1/acquire.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalStreaming } from '../src/external/manager.js'

const PAGE = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const CLIP = 'clip:0123456789abcdef'
const MOVIE = 'imdb:tt0133093'
const UPSTREAM = 'https://cdn.example.com/movie.mkv'

async function setup(t, homeRelay) {
  const posts = []
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    const json = (body) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (path === '/v1/acquire' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.once('end', () => {
        posts.push({
          auth: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
        })
        json({ jobId: 'relay-job-1', status: 'queued' })
      })
      return
    }
    if (path === '/stremio/manifest.json')
      return json({ id: 'test.stremio', name: 'Films', version: '1.0.0' })
    if (path === '/stremio/stream/movie/tt0133093.json')
      return json({ streams: [{ name: 'Direct', title: 'Matrix 1080p', url: UPSTREAM }] })
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${srv.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'peartube-relay-page-'))
  const local = []
  const ext = createExternalStreaming({
    storage: dir,
    getNode: () => null,
    getAcquirer: () => ({ add: (job) => local.push(job) && { jobId: 'local-job' } }),
    allowPrivateUrls: true
  })
  t.after(async () => {
    await ext.close()
    await new Promise((resolve) => srv.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })
  await ext.updateConfig({
    indexers: [
      { id: 'films', type: 'stremio', name: 'Films', url: `${base}/stremio`, enabled: true }
    ],
    homeRelay: { url: base, apiToken: 'relay-tok', ...homeRelay }
  })
  return { ext, posts, local }
}

test('relay save of a page URL with no token posts the page to the home relay', async (t) => {
  const { ext, posts, local } = await setup(t, { enabled: true })
  const out = await ext
    .saveToPearTube({ url: PAGE, id: CLIP, title: 'A video', target: 'relay' })
    .catch((err) => err)
  assert.equal(posts.length, 1, 'one POST /v1/acquire')
  assert.deepEqual(posts[0].body, {
    id: CLIP,
    title: 'A video',
    source: { url: PAGE, page: true, audio: false },
    private: false
  })
  assert.equal(posts[0].auth, 'Bearer relay-tok')
  assert.equal(out.target, 'relay')
  assert.equal(local.length, 0)
})

test('relay save of a page URL with the relay switched off is refused before any POST', async (t) => {
  const { ext, posts, local } = await setup(t, { enabled: false })
  await assert.rejects(
    ext.saveToPearTube({ url: PAGE, id: CLIP, title: 'A video', target: 'relay' }),
    {
      status: 400,
      message: 'Home relay is not enabled or configured'
    }
  )
  assert.equal(posts.length, 0)
  assert.equal(local.length, 0)
})

test('a local save with no token still needs a stream token', async (t) => {
  const { ext, posts, local } = await setup(t, { enabled: true })
  await assert.rejects(
    ext.saveToPearTube({ url: PAGE, id: CLIP, title: 'A video', target: 'local' }),
    {
      status: 400,
      message: 'No stream token or candidateId provided'
    }
  )
  assert.equal(posts.length, 0)
  assert.equal(local.length, 0)
})

test('a relay save with a stream token posts the stream URL as before', async (t) => {
  const { ext, posts } = await setup(t, { enabled: true })
  const found = await ext.searchStreams({ id: MOVIE, type: 'movie', title: 'Matrix' })
  const { token } = await ext.resolveCandidate(found.candidates[0].id)
  const out = await ext.saveToPearTube({
    token,
    url: PAGE,
    id: MOVIE,
    title: 'Matrix',
    target: 'relay'
  })
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {
    id: MOVIE,
    title: 'Matrix',
    source: { url: UPSTREAM },
    private: false
  })
  assert.equal(posts[0].auth, 'Bearer relay-tok')
  assert.equal(out.target, 'relay')
  assert.equal(out.job.jobId, 'relay-job-1')
})
