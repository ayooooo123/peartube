// A Soulseek job with a pending `placing` holds the only full copy of its tracks in its download folder. Neither the
// seven-day expiry, the job-list trim, nor a dismissal may delete that folder; all still clean up finished jobs. A
// placement never puts one file over another: every copy keeps its bytes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createSoulseekPlugin } from '../src/providers/soulseek.js'

// Where the plugin's copy into `to` writes before its rename.
const partPath = (to) => join(dirname(to), `.${basename(to)}.slsk-part`)

const DAY = 24 * 60 * 60 * 1000
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const track = (seed) => Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(64 * 1024, seed)])

// `served`: the bytes each peer file name gives, one entry per download; any other file gives `track(9)`.
function fakeAddon(served = new Map()) {
  return async () => ({
    Soulseek: class {
      state() {
        return { connected: true, logged_in: true, listen_port: 0 }
      }

      async login() {
        return { connected: true, logged_in: true, listen_port: 0 }
      }

      async download(_user, filename, dest, onProgress) {
        const data = served.get(filename)?.shift() || track(9)
        writeFileSync(dest, data)
        onProgress?.({ phase: 'completed', bytes: data.length, total: data.length })
        return { size: data.length }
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

// `moves.fail`: moves out of the pending job's download folder fail, as on a full disk. `moves.stop`: the process
// stops before the next move.
function plugin(storage, { failMoves = false, moves = { fail: failMoves }, served } = {}) {
  return createSoulseekPlugin({
    storage,
    slskUser: 'tester',
    slskPass: 'secret',
    persistJobs: true,
    loadAddon: fakeAddon(served),
    moveFile: (from, to) => {
      if (moves.stop) throw new Error('the process stopped')
      if (moves.fail && from.includes('.slsk-job-pending')) throw new Error('disk is full')
      renameSync(from, to)
    }
  })
}

// The sha256 of every file in each album folder of the import folder.
function stagedShas(storage) {
  const root = join(storage, 'staging')
  const out = []
  for (const dir of readdirSync(root))
    for (const name of readdirSync(join(root, dir)))
      if (name.endsWith('.flac')) out.push(sha(readFileSync(join(root, dir, name))))
  return out.sort()
}

test('a dismissal keeps a job whose files are not placed yet until the moves succeed', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-dismiss-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const full = track(3)
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  const finished = jobFixture(storage, {
    id: 'finished',
    files: { 'leftover.part': Buffer.from('x') }
  })
  writeJobs(storage, [pending.entry, finished.entry])
  const moves = { fail: true }
  const first = plugin(storage, { moves })

  const kept = first.cancelJob('pending')
  assert.equal(kept.status, 'failed', 'the dismissal kept the job that holds the only copy')
  assert.match(kept.error, /import folder failed: disk is full/)
  assert.ok(first.getJob('pending'))
  assert.equal(sha(readFileSync(join(pending.workDir, '01 - One.flac'))), sha(full))
  assert.equal(first.cancelJob('finished').status, 'removed', 'a finished job is dismissed')
  assert.equal(existsSync(finished.workDir), false, 'with its download folder')

  // Once the move works, the dismissal places the file and removes the job.
  moves.fail = false
  assert.equal(first.cancelJob('pending').status, 'removed')
  const placed = join(storage, 'staging', 'Artist', 'Album', '01 - One.flac')
  assert.equal(sha(readFileSync(placed)), sha(full), 'with every byte')
  assert.equal(existsSync(pending.workDir), false)
  await first.stop()

  const second = plugin(storage)
  assert.ok(!second.getJob('pending'), 'the dismissal holds across a restart')
  assert.equal(sha(readFileSync(placed)), sha(full))
  await second.stop()
})

test('a placement gives each file its own name: One.flac in the folder, then One.flac and One (2).flac', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-names-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const [zero, oldOne, newOne, newTwo, twoOne, twoTwo] = [10, 11, 12, 13, 14, 15].map(track)
  const served = new Map([
    ['Music\\Artist - Album\\Zero.flac', [zero]],
    ['Music\\Artist - Album\\One.flac', [oldOne, newOne, twoOne]],
    ['Music\\Artist - Album\\One (2).flac', [newTwo, twoTwo]]
  ])
  const files = (...names) =>
    names.map((n) => ({ filename: `Music\\Artist - Album\\${n}`, size: track(0).length }))
  const moves = { stop: false }
  const first = plugin(storage, { moves, served })
  const album = { username: 'peer', title: 'Artist - Album (2024)', wait: true }
  await first.mirror({ ...album, files: files('Zero.flac', 'One.flac') })
  await first.mirror({ ...album, files: files('One.flac', 'One (2).flac') })
  assert.deepEqual(
    stagedShas(storage),
    [zero, oldOne, newOne, newTwo].map(sha).sort(),
    'every copy kept'
  )

  // The same album again, and the process stops after the plan is saved, before any file moves.
  moves.stop = true
  await assert.rejects(first.mirror({ ...album, files: files('One.flac', 'One (2).flac') }))
  await first.stop()
  const second = plugin(storage, { served })
  assert.deepEqual(
    stagedShas(storage),
    [zero, oldOne, newOne, newTwo, twoOne, twoTwo].map(sha).sort(),
    'the restart placed both files, each under its own name'
  )
  await second.stop()
})

test('a restore keeps every file it did not put at a planned name, and removes only its own part copy', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-restore-names-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const ours = { one: track(20), two: track(21), three: track(22), four: track(23) }
  const albumDir = join(storage, 'staging', 'Artist', 'Album')
  mkdirSync(albumDir, { recursive: true })
  // Another file with the same size, a larger file, a shorter file that holds exactly the start of ours, and a copy of
  // ours that stopped part way where the copy writes it.
  const sameSize = track(30)
  const larger = Buffer.concat([track(31), Buffer.alloc(1024, 1)])
  const shorterPrefix = ours.three.subarray(0, 1000)
  writeFileSync(join(albumDir, 'One.flac'), sameSize)
  writeFileSync(join(albumDir, 'Two.flac'), larger)
  writeFileSync(join(albumDir, 'Three.flac'), shorterPrefix)
  writeFileSync(partPath(join(albumDir, 'Four.flac')), ours.four.subarray(0, 1000))
  const pending = jobFixture(storage, {
    id: 'pending',
    files: {
      'One.flac': ours.one,
      'Two.flac': ours.two,
      'Three.flac': ours.three,
      'Four.flac': ours.four
    },
    placing: ['One.flac', 'Two.flac', 'Three.flac', 'Four.flac'].map((name) => ({
      from: name,
      to: join('Artist', 'Album', name)
    }))
  })
  writeJobs(storage, [pending.entry])

  const restored = plugin(storage)
  const shaOf = (name) => {
    assert.ok(existsSync(join(albumDir, name)), `${name} is in the album folder`)
    return sha(readFileSync(join(albumDir, name)))
  }
  assert.equal(shaOf('One.flac'), sha(sameSize), 'a file with the same size keeps its bytes')
  assert.equal(shaOf('One (2).flac'), sha(ours.one), 'and the download takes a free name')
  assert.equal(shaOf('Two.flac'), sha(larger), 'a larger file keeps its bytes')
  assert.equal(shaOf('Two (2).flac'), sha(ours.two))
  assert.equal(
    shaOf('Three.flac'),
    sha(shorterPrefix),
    'a shorter file with the same start keeps its bytes'
  )
  assert.equal(shaOf('Three (2).flac'), sha(ours.three))
  assert.equal(shaOf('Four.flac'), sha(ours.four), 'the full download took its own name')
  assert.equal(
    existsSync(partPath(join(albumDir, 'Four.flac'))),
    false,
    'and its part copy was removed'
  )
  assert.equal(existsSync(join(albumDir, 'Four (2).flac')), false)
  assert.equal(existsSync(pending.workDir), false, 'every file moved, so the download folder went')
  await restored.stop()
})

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
