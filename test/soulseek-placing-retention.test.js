// A Soulseek job with a pending `placing` holds the only full copy of its tracks in its download folder. Neither the
// seven-day expiry nor the job-list trim may delete that folder; both still clean up finished jobs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSoulseekPlugin } from '../src/providers/soulseek.js'

const DAY = 24 * 60 * 60 * 1000
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const track = (seed) => Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(64 * 1024, seed)])

function fakeAddon() {
  return async () => ({
    Soulseek: class {
      state() {
        return { connected: true, logged_in: true, listen_port: 0 }
      }

      async login() {
        return { connected: true, logged_in: true, listen_port: 0 }
      }

      async download(_user, _filename, dest, onProgress) {
        writeFileSync(dest, track(9))
        onProgress?.({ phase: 'completed', bytes: 4, total: 4 })
        return { size: 4 }
      }

      close() {}
    }
  })
}

// Writes one job to the job file and its download folder: `files` are the names and bytes left in that folder.
function jobFixture(storage, { id, status = 'failed', ageMs = 0, files = {}, placing = null }) {
  const workDir = join(storage, `.slsk-job-${id}`)
  mkdirSync(workDir, { recursive: true })
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(workDir, name), bytes)
  const at = Date.now() - ageMs
  return {
    entry: {
      id,
      request: { username: 'peer', rawTitle: `Artist - ${id}` },
      items: [{ base: '01 - One.flac', filename: `Music\\${id}\\01 - One.flac`, size: 4 }],
      completedFiles: [],
      status,
      created: at,
      updated: at,
      bytes: 4,
      total: 4,
      error: status === 'failed' ? 'earlier failure' : null,
      ...(placing ? { saved: true, placing } : {})
    },
    workDir
  }
}

function writeJobs(storage, entries) {
  writeFileSync(join(storage, 'soulseek-jobs.json'), JSON.stringify({ version: 1, jobs: entries }))
}

function plugin(storage, { failMoves = false } = {}) {
  return createSoulseekPlugin({
    storage,
    slskUser: 'tester',
    slskPass: 'secret',
    persistJobs: true,
    loadAddon: fakeAddon(),
    // `failMoves`: moves out of the pending job's download folder fail, as on a full disk.
    moveFile: (from, to) => {
      if (failMoves && from.includes('.slsk-job-pending')) throw new Error('disk is full')
      renameSync(from, to)
    }
  })
}

test('the seven-day expiry keeps a job whose files are not placed yet, and still removes finished jobs', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-expiry-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const full = track(1)
  const pending = jobFixture(storage, {
    id: 'pending',
    ageMs: 8 * DAY,
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  const finished = jobFixture(storage, {
    id: 'finished',
    status: 'done',
    ageMs: 8 * DAY,
    files: { 'leftover.part': Buffer.from('x') }
  })
  writeJobs(storage, [pending.entry, finished.entry])

  // The first restart cannot move the file: the plan and the only full copy stay.
  const first = plugin(storage, { failMoves: true })
  const ids = first.listJobs().map((j) => j.jobId)
  assert.ok(ids.includes('pending'), 'the expiry kept the job that holds the only copy')
  assert.ok(!ids.includes('finished'), 'the expiry removed the finished job')
  assert.equal(existsSync(finished.workDir), false, 'and its download folder')
  assert.match(first.getJob('pending').error, /import folder failed: disk is full/)
  assert.ok(existsSync(join(pending.workDir, '01 - One.flac')), 'the only full copy is kept')
  assert.equal(sha(readFileSync(join(pending.workDir, '01 - One.flac'))), sha(full))
  await first.stop()

  // The next restart moves it: every byte reaches the import folder.
  const second = plugin(storage)
  assert.match(second.getJob('pending').error, /closed before the file reached the library/)
  const placed = join(storage, 'staging', 'Artist', 'Album', '01 - One.flac')
  assert.ok(existsSync(placed), 'the restart placed the file')
  assert.equal(sha(readFileSync(placed)), sha(full), 'with every byte')
  assert.equal(existsSync(pending.workDir), false, 'and then removed the empty download folder')
  await second.stop()
})

test('the job-list trim keeps a job whose files are not placed yet, and still removes finished jobs', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-trim-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const full = track(2)
  // The pending job comes first, so the trim reaches it before any finished job.
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  const finished = Array.from({ length: 50 }, (_, i) =>
    jobFixture(storage, { id: `finished-${i}`, files: { 'leftover.part': Buffer.from('x') } })
  )
  writeJobs(storage, [pending.entry, ...finished.map((f) => f.entry)])

  const first = plugin(storage, { failMoves: true })
  assert.equal(first.listJobs().length, 51)
  // A new mirror trims the job list.
  await first.mirror({
    username: 'peer',
    title: 'Artist - New (2024)',
    files: [{ filename: 'Music\\New\\01 - New.flac', size: 4 }],
    wait: true
  })
  const ids = first.listJobs().map((j) => j.jobId)
  assert.ok(ids.includes('pending'), 'the trim kept the job that holds the only copy')
  const trimmed = finished.filter((f) => !ids.includes(f.entry.id))
  assert.ok(trimmed.length > 0, 'the trim removed finished jobs')
  for (const f of trimmed) assert.equal(existsSync(f.workDir), false, 'and their download folders')
  assert.ok(existsSync(join(pending.workDir, '01 - One.flac')), 'the only full copy is kept')
  assert.equal(sha(readFileSync(join(pending.workDir, '01 - One.flac'))), sha(full))
  await first.stop()

  const second = plugin(storage)
  assert.ok(second.getJob('pending'), 'the job is still in the saved job list')
  const placed = join(storage, 'staging', 'Artist', 'Album', '01 - One.flac')
  assert.ok(existsSync(placed), 'the restart placed the file')
  assert.equal(sha(readFileSync(placed)), sha(full), 'with every byte')
  await second.stop()
})
