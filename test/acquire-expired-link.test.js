// The phone saves a YouTube song from a signed stream link. The link expires in hours, so a save that the app was
// closed in finds a dead link at the next start. The save then asks the song's page for a fresh link once. If that
// fails too, the job shows as failed and Retry starts it again from the page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcquirer } from '../src/acquire.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'

const PAGE = 'https://www.youtube.com/watch?v=AAAAAAAAAA1'
const SONG = Buffer.alloc(1536 * 1024, 7)

// Stands in for `ubit`: records each page it is asked for, and fails while the file `down` exists.
const UBIT = (dir) => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
fs.appendFileSync(${JSON.stringify(join(dir, 'asked'))}, args[1] + '\\n')
if (fs.existsSync(${JSON.stringify(join(dir, 'down'))})) {
  say({ event: 'error', error: 'page is down' })
  process.exit(1)
}
const file = path.join(args[args.indexOf('-o') + 1], 'song.m4a')
fs.writeFileSync(file, 'a fresh copy of the song')
say({ event: 'done', path: file, size: 24 })
`

async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}`
}

// A save that started on a good link, was closed in the middle, and starts again with the link expired.
async function reopened(t, { pageDown }) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-expired-link-'))
  const ubit = join(dir, 'ubit-stub')
  writeFileSync(ubit, UBIT(dir))
  chmodSync(ubit, 0o755)
  if (pageDown) writeFileSync(join(dir, 'down'), '')
  let expired = false
  const origin = await listen(
    t,
    createServer((req, res) => {
      if (expired) return res.writeHead(403).end()
      res.writeHead(200, { 'content-length': SONG.length })
      res.write(SONG.subarray(0, SONG.length / 2))
    })
  )
  const node = await createNode({ storage: join(dir, 'store'), bootstrap: [] })
  const open = () =>
    createAcquirer(node, join(dir, 'jobs.json'), { ubit, retryDelay: 10, allowPrivateUrls: true })
  const first = open()
  const { jobId } = first.add({
    id: 'yt:0123456789abcdef0123:s01e01',
    title: 'Artist · Album',
    source: { url: `${origin}/signed`, audio: true, pageUrl: PAGE },
    music: { title: 'One', artist: 'Artist' }
  })
  await reaches(
    () => first.get(jobId),
    (job) => job.bytes > 0
  )
  first.close()
  expired = true
  const acquirer = open()
  t.after(async () => {
    acquirer.close()
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const asked = () =>
    existsSync(join(dir, 'asked'))
      ? readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n')
      : []
  return { acquirer, asked, dir, jobId, node }
}

async function reaches(read, ok) {
  const end = Date.now() + 10_000
  for (;;) {
    const job = read()
    if (ok(job)) return job
    if (Date.now() > end) assert.fail(`the save stays at ${JSON.stringify(job)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('a save whose link expired finishes from its page', async (t) => {
  const { acquirer, asked, dir, jobId, node } = await reopened(t, { pageDown: false })
  await reaches(
    () => acquirer.get(jobId),
    (job) => job.status === 'done'
  )
  assert.deepEqual(asked(), [PAGE])
  assert.ok(
    !readFileSync(join(dir, 'jobs.json'), 'utf8').includes(PAGE),
    'a done job keeps no link'
  )
  const songs = await node.search(null)
  assert.deepEqual(
    songs.map((e) => [e.music?.title, e.size]),
    [['One', 24]]
  )
})

test('when the page fails too, the save shows as failed and Retry finishes it', async (t) => {
  const { acquirer, asked, dir, jobId, node } = await reopened(t, { pageDown: true })
  const failed = await reaches(
    () => acquirer.get(jobId),
    (job) => job.status === 'failed' && asked().length > 0
  )
  assert.match(failed.error, /page is down/)
  assert.equal(failed.retryable, true)
  assert.ok(!JSON.stringify(failed).includes(PAGE), 'the job list does not show the link')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(asked().length, 1, 'the page is asked once, not in a loop')

  rmSync(join(dir, 'down'))
  const api = await listen(t, createApi({ node, acquirer, apiToken: null }))
  const res = await fetch(`${api}/v1/jobs/${jobId}/retry`, { method: 'POST' })
  assert.equal((await res.json())?.jobId, jobId)
  await reaches(
    () => acquirer.get(jobId),
    (job) => job.status === 'done'
  )
  assert.equal((await node.search(null)).length, 1)
})
