// The error of a job is read by GET /v1/jobs and the apps, and it is stored in jobs.json: it says why the job failed,
// and never holds the link, which can hold a token.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAcquirer } from '../src/acquire.js'
import { failSave } from '../src/providers/save-jobs.js'
import { createRelayPersistence } from '../src/relay-helpers.js'

const SECRET = 'tok3nZq81'
const LINK = `https://user:${SECRET}@cdn.example.com/dl/${SECRET}/movie.mp4?sig=${SECRET}`

function jobsFile(t, jobs = []) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-job-error-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'jobs.json')
  writeFileSync(file, JSON.stringify(jobs))
  return file
}

test('a failed save says why, with the host in place of the link', async (t) => {
  const file = jobsFile(t)
  const node = {
    closing: false,
    put: async () => {
      throw Object.assign(new Error(`The link ${LINK} answered 403`), { status: 403 })
    }
  }
  const acq = createAcquirer(node, file, {
    openInternalStream: async () => {
      throw Object.assign(new Error(`The link ${LINK} answered 403`), { status: 403 })
    }
  })
  t.after(() => acq.close())
  const source = { url: 'http://peartube.internal/external/stream/x' }
  acq.add({ id: 'clip:0123456789abcdef', title: 'Film', source })
  for (let i = 0; i < 200 && acq.list()[0].status !== 'failed'; i++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(acq.list()[0].error, 'The link cdn.example.com answered 403')
  assert.ok(!readFileSync(file, 'utf8').includes(SECRET))
})

test('the error of a stored job loses its link when the list loads', (t) => {
  const base = { id: 'clip:0123456789abcdef', title: 'Film', status: 'failed', source: null }
  const file = jobsFile(t, [
    { ...base, jobId: 'a', error: `"${LINK}" is unsupported` },
    { ...base, jobId: 'b', error: `private video (magnet:?xt=urn:btih:00&tr=${LINK})` },
    { ...base, jobId: 'c', error: 'Source stalled' }
  ])
  const acq = createAcquirer({ closing: true }, file, {})
  t.after(() => acq.close())
  assert.deepEqual(
    acq.list().map((job) => job.error),
    ['"cdn.example.com" is unsupported', 'private video (magnet)', 'Source stalled']
  )
})

test('a failed provider save holds no link either', () => {
  const job = {}
  const err = failSave(job, new Error(`ERROR: ${LINK}: Video unavailable`), false)
  assert.equal(job.error, 'ERROR: cdn.example.com: Video unavailable')
  assert.equal(err.message, job.error)
})

test('a link that is only a host keeps its punctuation once', () => {
  const shown = (text) => failSave({}, new Error(text), false).message
  assert.equal(shown('https://cdn.example.com: timed out'), 'cdn.example.com: timed out')
  assert.equal(
    shown('No answer from http://cdn.example.com:81.'),
    'No answer from cdn.example.com:81.'
  )
})

test('the job list that a relay shows before its engine is open holds no link', (t) => {
  const job = {
    id: 'clip:0123456789abcdef',
    jobId: 'a',
    title: LINK,
    status: 'failed',
    source: null
  }
  const storage = dirname(
    jobsFile(t, [{ ...job, created: 1, error: `The link ${LINK} answered 403` }])
  )
  const { fallbackJobs } = createRelayPersistence({
    storage,
    env: {},
    cfg: () => null,
    getNode: () => null
  })
  const [shown] = fallbackJobs()
  assert.equal(shown.error, 'The link cdn.example.com answered 403')
  assert.ok(!JSON.stringify(shown).includes(SECRET), JSON.stringify(shown))
})
