// A Soulseek job with a pending `placing` holds the only full copy of its tracks in its download folder. Neither the
// seven-day expiry, the job-list trim, nor a dismissal may delete that folder; all still clean up finished jobs. A
// placement never puts one file over another: every copy keeps its bytes. A copy that stops part way is only in the
// placement's own temp folder, so a file of another program keeps its bytes, whatever its name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createSoulseekPlugin, moveIntoPlace } from '../src/providers/soulseek.js'
import { MIRRORED_LIST, freePath } from '../src/providers/staging.js'

// `A (2).flac` to `A (<last>).flac`: the numbered names that `freePath` gives after `A.flac`.
const numbered = (dir, stem, last) =>
  Array.from({ length: last - 1 }, (_, i) => join(dir, `${stem} (${i + 2}).flac`))

// A file of another program, under the name that the copy of an earlier version wrote its part copy to.
const namedPart = (dir, name) => join(dir, `.${name}.slsk-part`)
// A rename that cannot move a file out of a download folder, as between two file systems.
const crossDeviceRename = (from, to) => {
  if (from.includes('.slsk-job-'))
    throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
  renameSync(from, to)
}

const DAY = 24 * 60 * 60 * 1000
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
const shaAt = (path) => {
  assert.ok(existsSync(path), `${path} is there`)
  return sha(readFileSync(path))
}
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
function jobFixture(
  storage,
  { id, status = 'failed', ageMs = 0, files = {}, placing = null, partDir = null }
) {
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
      ...(placing ? { saved: true, placing } : {}),
      ...(partDir ? { partDir } : {})
    },
    workDir
  }
}

function writeJobs(storage, entries) {
  writeFileSync(join(storage, 'soulseek-jobs.json'), JSON.stringify({ version: 1, jobs: entries }))
}

// `moves.fail`: moves out of the pending job's download folder fail, as on a full disk. `moves.stop`: the process
// stops before the next move. `move`: the move that runs when neither applies.
function plugin(
  storage,
  {
    failMoves = false,
    moves = { fail: failMoves },
    served,
    move = (from, to) => renameSync(from, to),
    // The import folder, as the host passes a writable `watch-dir`.
    stagingRoot = join(storage, 'staging')
  } = {}
) {
  return createSoulseekPlugin({
    storage,
    stagingRoot,
    slskUser: 'tester',
    slskPass: 'secret',
    persistJobs: true,
    loadAddon: fakeAddon(served),
    moveFile: (from, to, partDir) => {
      if (moves.stop) throw new Error('the process stopped')
      if (moves.fail && from.includes('.slsk-job-pending')) throw new Error('disk is full')
      move(from, to, partDir)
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

test('a placement that fails part way lists the files it moved as mirrored, and a restart lists the rest', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-part-moved-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const served = new Map([
    ['Music\\Artist - Album\\One.flac', [track(80)]],
    ['Music\\Artist - Album\\Two.flac', [track(81)]]
  ])
  let calls = 0
  const first = plugin(storage, {
    served,
    move: (from, to) => {
      if (++calls === 2) throw new Error('disk is full')
      renameSync(from, to)
    }
  })
  await assert.rejects(
    first.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: ['One.flac', 'Two.flac'].map((n) => ({
        filename: `Music\\Artist - Album\\${n}`,
        size: track(0).length
      }))
    }),
    /disk is full/
  )
  const list = join(storage, 'staging', 'Artist - Album', MIRRORED_LIST)
  const listed = () => (existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')).sort() : [])
  assert.deepEqual(listed(), ['One.flac'], 'the moved track is listed as mirrored')
  await first.stop()

  const second = plugin(storage, { served })
  assert.deepEqual(listed(), ['One.flac', 'Two.flac'], 'the restart placed and listed the rest')
  await second.stop()
})

// Off Unix a file has no identity (`fileIdentity`): the restart cannot tell the moved track from another file at its
// name, so it leaves that file unlisted and lists only the track that it moves itself.
test('a track whose list write failed after its move is listed by the restart', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-list-write-'))
  const albumDir = join(storage, 'staging', 'Artist - Album')
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const served = new Map([
    ['Music\\Artist - Album\\One.flac', [track(74)]],
    ['Music\\Artist - Album\\Two.flac', [track(75)]]
  ])
  const moved = []
  const list = join(albumDir, MIRRORED_LIST)
  // The first move lands; then the disk is full for the list, so the list write after the move fails.
  const rename = fs.renameSync
  let full = false
  fs.renameSync = (from, to) => {
    if (full && to === list)
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    return rename(from, to)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fs.renameSync = rename
    syncBuiltinESMExports()
  })
  const first = plugin(storage, {
    served,
    move: (from, to) => {
      rename(from, to)
      moved.push(to)
      full = true
    }
  })
  await assert.rejects(
    first.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: ['One.flac', 'Two.flac'].map((n) => ({
        filename: `Music\\Artist - Album\\${n}`,
        size: track(0).length
      }))
    })
  )
  full = false
  assert.deepEqual(moved, [join(albumDir, 'One.flac')], 'one track moved')
  const listed = () => (existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')).sort() : [])
  assert.deepEqual(listed(), [], 'the failed write listed nothing')
  await first.stop()

  const second = plugin(storage, { served })
  assert.deepEqual(
    readdirSync(albumDir)
      .filter((n) => n.endsWith('.flac'))
      .sort(),
    ['One.flac', 'Two.flac'],
    'the restart moved the second track'
  )
  assert.deepEqual(
    listed(),
    process.platform === 'win32' ? ['Two.flac'] : ['One.flac', 'Two.flac'],
    'the moved track is listed where it has an identity, and the track the restart moved is listed'
  )
  await second.stop()
})

test('a placement whose plan cannot be saved moves no file, and a restart keeps the download', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-plan-save-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const rename = fs.renameSync
  const restore = () => {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  t.after(restore)
  // Each save of the job list that holds a placement plan fails, as on a full disk; every other save works.
  fs.renameSync = (from, to) => {
    if (to === jobsFile && readFileSync(from, 'utf8').includes('"placing"'))
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    return rename(from, to)
  }
  syncBuiltinESMExports()
  const ours = { one: track(70), two: track(71) }
  const served = new Map([
    ['Music\\Artist - Album\\One.flac', [ours.one]],
    ['Music\\Artist - Album\\Two.flac', [ours.two]]
  ])
  const moved = []
  const first = plugin(storage, {
    served,
    move: (from, to) => {
      moved.push(to)
      renameSync(from, to)
    }
  })
  await assert.rejects(
    first.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: ['One.flac', 'Two.flac'].map((n) => ({
        filename: `Music\\Artist - Album\\${n}`,
        size: track(0).length
      }))
    }),
    /could not be saved, so no file was moved/
  )
  assert.deepEqual(moved, [], 'no file moved')
  // Before any restart: the placement removed its temp folder and its record. A record left behind is removed only
  // at a restart, and a second placement of the job overwrites it, so its folder would stay for good.
  assert.deepEqual(
    readdirSync(join(storage, 'staging')).filter((n) => n.startsWith('.slsk-part-')),
    [],
    'the temp folder is gone before a restart'
  )
  assert.equal(
    JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].partDir ?? null,
    null,
    'no temp folder is recorded'
  )
  await first.stop()
  restore()

  const second = plugin(storage, { served })
  const workDirs = readdirSync(storage).filter((n) => n.startsWith('.slsk-job-'))
  assert.equal(workDirs.length, 1, 'the download folder is still there')
  const kept = readdirSync(join(storage, workDirs[0])).map((n) =>
    sha(readFileSync(join(storage, workDirs[0], n)))
  )
  for (const [name, bytes] of Object.entries(ours))
    assert.ok(kept.includes(sha(bytes)), `the download of ${name} keeps its bytes`)
  assert.deepEqual(stagedShas(storage), [], 'no track is in an album folder')
  const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs
  assert.deepEqual(
    saved.map((j) => [j.status, j.saved ?? false, j.placing ?? null]),
    [['failed', false, null]],
    'the job is kept as failed, with no plan and not marked as saved'
  )
  assert.ok(
    readdirSync(join(storage, 'staging')).every((n) => !n.startsWith('.slsk-part-')),
    'the temp folder of the placement is gone'
  )
  await second.stop()
})

// A restart with an empty mount folder for the plan's import folder (an unmounted drive, its album folder missing)
// places nothing there and keeps the plan and the download, until the folder holds any entry.
test('a plan waits while its import folder is an empty mount folder', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-mount-wait-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const watch = join(storage, 'watch')
  mkdirSync(watch)
  const full = track(82)
  const mount = jobFixture(storage, {
    id: 'mount',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }]
  })
  writeJobs(storage, [mount.entry])
  await plugin(storage).stop()
  assert.deepEqual(readdirSync(watch), [], 'nothing went to the mount folder')
  const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.ok(Array.isArray(saved.placing), 'the plan stays')
  assert.match(saved.error, /is not available/)
  assert.equal(sha(readFileSync(join(mount.workDir, '01 - One.flac'))), sha(full))

  // The drive is mounted: its folder holds something.
  writeFileSync(join(watch, 'library.txt'), '')
  await plugin(storage).stop()
  const album = join(watch, 'Artist', 'Album')
  assert.equal(sha(readFileSync(join(album, '01 - One.flac'))), sha(full))
  assert.deepEqual(JSON.parse(readFileSync(join(album, MIRRORED_LIST), 'utf8')), ['01 - One.flac'])
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].placing, undefined)
})

// The host takes a writable empty mount folder (an unmounted drive) as the import folder: a restart places nothing
// there while the album folder of the plan is missing, and keeps the plan and the download until the folder holds any
// entry.
test('a plan waits while the current import folder is an empty mount folder', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-current-mount-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const watch = resolve(storage, 'watch')
  mkdirSync(watch)
  const full = track(83)
  const current = jobFixture(storage, {
    id: 'current',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }]
  })
  writeJobs(storage, [current.entry])
  await plugin(storage, { stagingRoot: watch }).stop()
  assert.deepEqual(readdirSync(watch), [], 'nothing went to the mount folder')
  const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.ok(Array.isArray(saved.placing), 'the plan stays')
  assert.match(saved.error, /is not available/)
  assert.equal(sha(readFileSync(join(current.workDir, '01 - One.flac'))), sha(full))

  // The drive is mounted: its folder holds something.
  writeFileSync(join(watch, 'library.txt'), '')
  await plugin(storage, { stagingRoot: watch }).stop()
  assert.equal(sha(readFileSync(join(watch, 'Artist', 'Album', '01 - One.flac'))), sha(full))
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].placing, undefined)
})

// The current import folder can go after the start (an unmounted drive): a restart and a dismissal wait and make no
// folder there, and the dismissal places the plan once the folder is back.
test('a plan waits while the current import folder is gone after the start', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-current-gone-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const watch = resolve(storage, 'watch')
  const full = track(85)
  const gone = jobFixture(storage, {
    id: 'gone',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }]
  })
  writeJobs(storage, [gone.entry])
  const first = plugin(storage, { stagingRoot: watch })
  t.after(() => first.stop())
  assert.equal(existsSync(watch), false, 'the restart made no import folder')
  const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.ok(Array.isArray(saved.placing), 'the restart kept the plan')
  assert.match(saved.error, /is not available/)

  const kept = first.cancelJob('gone')
  assert.equal(kept.status, 'failed', 'the dismissal kept the job')
  assert.match(kept.error, /is not available/)
  assert.equal(existsSync(watch), false, 'the dismissal made no import folder')
  assert.equal(sha(readFileSync(join(gone.workDir, '01 - One.flac'))), sha(full))

  // The drive is back: its folder holds something.
  mkdirSync(watch)
  writeFileSync(join(watch, 'library.txt'), '')
  assert.equal(first.cancelJob('gone').status, 'removed')
  assert.equal(sha(readFileSync(join(watch, 'Artist', 'Album', '01 - One.flac'))), sha(full))
})

// The storage's own `staging` folder is never a mount: a plan for it places even while it is empty and the import
// folder is another one.
test('an empty storage staging folder still takes its plan', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-own-staging-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const staging = resolve(storage, 'staging')
  mkdirSync(staging)
  const watch = join(storage, 'watch')
  mkdirSync(watch)
  writeFileSync(join(watch, 'library.txt'), '')
  const full = track(84)
  const own = jobFixture(storage, {
    id: 'own',
    files: { '01 - One.flac': full },
    placing: [
      { from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: staging }
    ]
  })
  writeJobs(storage, [own.entry])
  await plugin(storage, { stagingRoot: watch }).stop()
  const placed = join(staging, 'Artist', 'Album', '01 - One.flac')
  assert.ok(existsSync(placed), 'the plan placed into the storage’s staging folder')
  assert.equal(sha(readFileSync(placed)), sha(full))
  assert.equal(
    JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0].placing,
    undefined
  )
})

// An unmounted drive can leave an empty mount folder: a temp folder that is not found there is not proven gone, so the
// restart keeps its record.
test('an empty mount folder keeps the record of a temp folder', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-empty-mount-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const watch = join(storage, 'watch')
  mkdirSync(watch)
  const part = join(watch, '.slsk-part-Abc123')
  const unmounted = jobFixture(storage, {
    id: 'unmounted',
    files: { '01 - One.flac': track(80) },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }],
    partDir: { dir: part, token: 'token' }
  })
  writeJobs(storage, [unmounted.entry])
  await plugin(storage).stop()
  assert.deepEqual(
    JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0].partDir,
    { dir: part, token: 'token' },
    'the record of the temp folder stays'
  )
})

// The temp folder that a stopped copy left goes before the placement is tried again: its part copy could take the
// room that the new copy needs.
test('a stopped copy’s temp folder goes before the placement is tried again', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-part-first-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const staging = join(storage, 'staging')
  const part = join(staging, '.slsk-part-Abc123')
  mkdirSync(part, { recursive: true })
  writeFileSync(join(part, 'owner'), 'token')
  writeFileSync(join(part, 'part'), 'half a copy')
  const full = track(81)
  const stopped = jobFixture(storage, {
    id: 'stopped',
    files: { '01 - One.flac': full },
    placing: [
      { from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: staging }
    ],
    partDir: { dir: part, token: 'token' }
  })
  writeJobs(storage, [stopped.entry])
  const seen = []
  await plugin(storage, {
    move: (from, to) => {
      seen.push(existsSync(part))
      renameSync(from, to)
    }
  }).stop()
  assert.deepEqual(seen, [false], 'the old temp folder was gone when the move ran')
  assert.equal(sha(readFileSync(join(staging, 'Artist', 'Album', '01 - One.flac'))), sha(full))
  assert.equal(
    JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0].partDir,
    undefined
  )
})

// A restart that finishes a plan saves the record of its new temp folder before it copies into it: a stop in the
// middle of that copy leaves a part copy that the next restart removes before it places the file.
test('a recovery stopped in the middle of a copy leaves a part copy that the next restart removes', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-recovery-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const full = track(86)
  const job = jobFixture(storage, {
    id: 'stopped',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  writeJobs(storage, [job.entry])
  // The process stops while it copies: the job list and the temp folder stay as they are at that moment.
  let stop = null
  await plugin(storage, {
    move: (from, to, partDir) => {
      writeFileSync(join(partDir, 'part'), full.subarray(0, 10))
      stop = { partDir, jobs: readFileSync(jobsFile, 'utf8') }
      throw new Error('the process stopped')
    }
  }).stop()
  assert.ok(stop, 'the recovery copied')
  const record = JSON.parse(stop.jobs).jobs[0].partDir
  assert.equal(record?.dir, stop.partDir, 'the temp folder was on the job list before the copy')
  writeFileSync(jobsFile, stop.jobs)
  mkdirSync(stop.partDir, { recursive: true })
  writeFileSync(join(stop.partDir, 'owner'), record.token)
  writeFileSync(join(stop.partDir, 'part'), full.subarray(0, 10))

  const seen = []
  await plugin(storage, {
    move: (from, to) => {
      seen.push(existsSync(stop.partDir))
      renameSync(from, to)
    }
  }).stop()
  assert.deepEqual(seen, [false], 'the part copy was gone when the move ran')
  assert.equal(
    sha(readFileSync(join(storage, 'staging', 'Artist', 'Album', '01 - One.flac'))),
    sha(full)
  )
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].partDir, undefined)
})

// A plan from before plans named their import folder takes the one that its recovery places into, saved with the
// record of the temp folder: a later start that falls back to another folder while the drive is offline keeps both,
// and once the drive is back a start removes the part copy and places the file there.
test('a recovery of a plan without its import folder saves that folder with its temp folder', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-legacy-root-'))
  const watch = join(storage, 'watch')
  const offline = join(storage, 'watch-offline')
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const full = track(87)
  mkdirSync(watch)
  writeFileSync(join(watch, 'library.txt'), 'the library')
  const legacy = jobFixture(storage, {
    id: 'legacy',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  writeJobs(storage, [legacy.entry])
  // The process stops while it copies: the job list and the temp folder stay as they are at that moment.
  let stop = null
  await plugin(storage, {
    stagingRoot: watch,
    move: (from, to, partDir) => {
      writeFileSync(join(partDir, 'part'), full.subarray(0, 10))
      stop = { partDir, jobs: readFileSync(jobsFile, 'utf8') }
      throw new Error('the process stopped')
    }
  }).stop()
  assert.ok(stop, 'the recovery copied')
  const saved = JSON.parse(stop.jobs).jobs[0]
  assert.equal(saved.placing[0].root, resolve(watch), 'the plan names the folder it places into')
  assert.equal(
    saved.partDir?.dir,
    stop.partDir,
    'the temp folder was on the job list before the copy'
  )
  writeFileSync(jobsFile, stop.jobs)
  mkdirSync(stop.partDir, { recursive: true })
  writeFileSync(join(stop.partDir, 'owner'), saved.partDir.token)
  writeFileSync(join(stop.partDir, 'part'), full.subarray(0, 10))

  // The drive is offline: the start falls back to the storage's own folder.
  renameSync(watch, offline)
  await plugin(storage).stop()
  const waiting = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.deepEqual(waiting.partDir, saved.partDir, 'the record of the temp folder stays')
  assert.ok(Array.isArray(waiting.placing), 'the plan stays')
  assert.equal(
    sha(readFileSync(join(legacy.workDir, '01 - One.flac'))),
    sha(full),
    'the download stays'
  )
  assert.equal(
    existsSync(join(storage, 'staging', 'Artist')),
    false,
    'nothing went to the fallback folder'
  )

  // The drive is back; the start still falls back, and the plan's own folder is used.
  renameSync(offline, watch)
  await plugin(storage).stop()
  assert.equal(existsSync(stop.partDir), false, 'the temp folder and its copy are gone')
  assert.equal(sha(readFileSync(join(watch, 'Artist', 'Album', '01 - One.flac'))), sha(full))
  const placed = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.equal(placed.partDir, undefined)
  assert.equal(placed.placing, undefined)
})

// A restart while the drive of the plan's import folder is offline or read-only keeps the record of the temp folder
// that a stopped copy left there, and removes it once it can.
test('a temp folder on an offline drive keeps its record', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-part-offline-'))
  const watch = join(storage, 'watch')
  const part = join(watch, '.slsk-part-Abc123')
  t.after(() => {
    if (existsSync(watch)) chmodSync(watch, 0o755)
    if (existsSync(part)) chmodSync(part, 0o755)
    rmSync(storage, { recursive: true, force: true })
  })
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const full = track(79)
  const offline = jobFixture(storage, {
    id: 'offline',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }],
    partDir: { dir: part, token: 'token' }
  })
  writeJobs(storage, [offline.entry])
  const kept = async (why) => {
    await plugin(storage).stop()
    assert.deepEqual(
      JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].partDir,
      { dir: part, token: 'token' },
      `${why}: the record of the temp folder stays`
    )
  }

  await kept('offline')
  // The drive is back, with the album folder that the placement made, and the temp folder and the copy that the
  // stopped move left.
  mkdirSync(join(watch, 'Artist', 'Album'), { recursive: true })
  mkdirSync(part, { recursive: true })
  writeFileSync(join(part, 'owner'), 'token')
  writeFileSync(join(part, 'part'), full.subarray(0, 10))
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    // A read-only drive: neither folder takes a change.
    chmodSync(part, 0o555)
    chmodSync(watch, 0o555)
    await kept('read-only')
    assert.ok(existsSync(join(part, 'part')))
    chmodSync(watch, 0o755)
    chmodSync(part, 0o755)
  }

  await plugin(storage).stop()
  assert.equal(existsSync(part), false, 'the temp folder and its copy are gone')
  assert.equal(sha(readFileSync(join(watch, 'Artist', 'Album', '01 - One.flac'))), sha(full))
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].partDir, undefined)
})

// A restart that sweeps another import folder (the one of the plan is gone or read-only) keeps the plan and the
// download until that folder is back, then places the files there.
test('a plan for an import folder that is gone waits for it', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-plan-root-'))
  const watch = join(storage, 'watch')
  t.after(() => {
    if (existsSync(watch)) chmodSync(watch, 0o755)
    rmSync(storage, { recursive: true, force: true })
  })
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const full = track(76)
  const away = jobFixture(storage, {
    id: 'away',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac'), root: watch }]
  })
  writeJobs(storage, [away.entry])
  const waits = async (why) => {
    await plugin(storage).stop()
    const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
    assert.ok(Array.isArray(saved.placing), `${why}: the plan stays`)
    assert.equal(
      sha(readFileSync(join(away.workDir, '01 - One.flac'))),
      sha(full),
      `${why}: the download stays`
    )
    assert.equal(
      existsSync(join(storage, 'staging', 'Artist')),
      false,
      `${why}: nothing went to the folder of this start`
    )
    return saved.error
  }

  assert.match(await waits('gone'), /is not available/)
  mkdirSync(watch)
  // A mounted drive: its folder holds something.
  writeFileSync(join(watch, 'library.txt'), '')
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(watch, 0o555)
    await waits('read-only')
    chmodSync(watch, 0o755)
  }

  await plugin(storage).stop()
  const album = join(watch, 'Artist', 'Album')
  assert.equal(sha(readFileSync(join(album, '01 - One.flac'))), sha(full))
  assert.deepEqual(JSON.parse(readFileSync(join(album, MIRRORED_LIST), 'utf8')), ['01 - One.flac'])
  assert.equal(JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0].placing, undefined)
  assert.equal(existsSync(away.workDir), false)
})

// A plan without identities (an earlier version wrote none) whose recovery stops after a rename and before the next
// save: the download is gone from the download folder, and only the identity that the recovery saved with its temp
// folder shows which file at the planned name is the download, so the next start puts it on the list of mirrored files.
// Windows has no identity (`fileIdentity`): there a recovery lists only the files that it moves itself.
test('a restart that stops after a rename lists the file that it moved', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-rename-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const watch = join(storage, 'watch')
  mkdirSync(watch)
  writeFileSync(join(watch, 'library.txt'), 'the library')
  const full = track(89)
  const job = jobFixture(storage, {
    id: 'renamed',
    files: { '01 - One.flac': full },
    placing: [
      {
        from: '01 - One.flac',
        to: join('Artist', 'Album', '01 - One.flac'),
        root: resolve(watch)
      }
    ]
  })
  writeJobs(storage, [job.entry])
  // The process stops right after the rename: nothing after it runs.
  const stopping = (from, to) => {
    renameSync(from, to)
    throw new Error('the process stopped')
  }
  await plugin(storage, { stagingRoot: watch, move: stopping }).stop()
  await plugin(storage, { stagingRoot: watch }).stop()
  const album = join(watch, 'Artist', 'Album')
  assert.deepEqual(
    readdirSync(album).filter((n) => n.endsWith('.flac')),
    ['01 - One.flac']
  )
  const list = join(album, MIRRORED_LIST)
  assert.deepEqual(
    existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : [],
    process.platform === 'win32' ? [] : ['01 - One.flac'],
    'the moved file is on the list of mirrored files'
  )
  const saved = JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0]
  assert.equal(saved.placing, undefined, 'the plan is done')
})

// A placement whose temp folder cannot be made has set no plan: a restart does not move the download of a job that a
// retry may download again.
test('a placement whose temp folder fails keeps no plan', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-part-fail-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const made = { mkdirSync: fs.mkdirSync, mkdtempSync: fs.mkdtempSync }
  const restore = () => {
    Object.assign(fs, made)
    syncBuiltinESMExports()
  }
  t.after(restore)
  // Each new placement temp folder fails, as on a full disk, whichever call makes it.
  for (const [name, make] of Object.entries(made))
    fs[name] = (path, ...rest) => {
      if (String(path).includes('.slsk-part-'))
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return make(path, ...rest)
    }
  syncBuiltinESMExports()
  const one = track(77)
  const served = new Map([['Music\\Artist - Album\\01 - One.flac', [one]]])
  const first = plugin(storage, { served })
  await assert.rejects(
    first.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: [{ filename: 'Music\\Artist - Album\\01 - One.flac', size: track(0).length }]
    }),
    /no space left/
  )
  restore()
  await first.stop()
  const saved = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs[0]
  assert.deepEqual(
    [saved.status, saved.saved ?? false, saved.placing ?? null],
    ['failed', false, null],
    'the job keeps no plan and is not marked as saved'
  )

  await plugin(storage, { served }).stop()
  const workDirs = readdirSync(storage).filter((n) => n.startsWith('.slsk-job-'))
  assert.equal(workDirs.length, 1, 'the download folder is still there')
  const kept = readdirSync(join(storage, workDirs[0])).map((n) =>
    sha(readFileSync(join(storage, workDirs[0], n)))
  )
  assert.ok(kept.includes(sha(one)), 'the restart moved no track of a retryable job')
})

// A plan saved without `saved` (as an earlier version could) still marks its job saved: the restart places the files,
// so a retry would download them again.
test('a restored plan is never downloaded again', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-plan-saved-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const full = track(78)
  const unsaved = jobFixture(storage, {
    id: 'unsaved',
    files: { '01 - One.flac': full },
    placing: [{ from: '01 - One.flac', to: join('Artist', 'Album', '01 - One.flac') }]
  })
  delete unsaved.entry.saved
  writeJobs(storage, [unsaved.entry])
  const provider = plugin(storage)
  assert.equal(
    sha(readFileSync(join(storage, 'staging', 'Artist', 'Album', '01 - One.flac'))),
    sha(full),
    'the restart placed the file'
  )
  const view = provider.retryJob('unsaved')
  await provider.stop()
  assert.equal(view.status, 'failed', 'the retry is refused')
  assert.equal(
    JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0].saved,
    true
  )
})

test('a restore keeps every file it did not put at a planned name, and removes only its own temp folder', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-restore-names-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const ours = { one: track(20), two: track(21), three: track(22), four: track(23) }
  const staging = join(storage, 'staging')
  const albumDir = join(staging, 'Artist', 'Album')
  mkdirSync(albumDir, { recursive: true })
  // Another file with the same size, a larger file, and a shorter file that holds exactly the start of ours.
  const sameSize = track(30)
  const larger = Buffer.concat([track(31), Buffer.alloc(1024, 1)])
  const shorterPrefix = ours.three.subarray(0, 1000)
  writeFileSync(join(albumDir, 'One.flac'), sameSize)
  writeFileSync(join(albumDir, 'Two.flac'), larger)
  writeFileSync(join(albumDir, 'Three.flac'), shorterPrefix)
  // Four.flac moved before the stop, so its download folder no longer has it.
  writeFileSync(join(albumDir, 'Four.flac'), ours.four)
  // Files of another program under part-copy names, next to a file that still moves and next to one that moved.
  const foreign = { one: track(40), four: track(41), folder: track(42) }
  writeFileSync(namedPart(albumDir, 'One.flac'), foreign.one)
  writeFileSync(namedPart(albumDir, 'Four.flac'), foreign.four)
  // The temp folder that the job recorded, with its token and a copy that stopped part way. Then two folders with the
  // same kind of name: one that no job recorded, and one that a job recorded but that holds the files of another
  // program.
  const recorded = { dir: join(staging, '.slsk-part-Ab12Cd'), token: 'token-of-the-pending-job' }
  const unrecorded = join(staging, '.slsk-part-Zz99Yy')
  const replaced = { dir: join(staging, '.slsk-part-Qr34St'), token: 'token-of-the-other-job' }
  for (const dir of [recorded.dir, unrecorded, replaced.dir]) mkdirSync(dir)
  writeFileSync(join(recorded.dir, 'owner'), recorded.token)
  writeFileSync(join(recorded.dir, 'part'), ours.two.subarray(0, 1000))
  writeFileSync(join(unrecorded, 'part'), foreign.folder)
  writeFileSync(join(replaced.dir, 'owner'), 'another program')
  writeFileSync(join(replaced.dir, 'part'), foreign.folder)
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { 'One.flac': ours.one, 'Two.flac': ours.two, 'Three.flac': ours.three },
    placing: ['One.flac', 'Two.flac', 'Three.flac', 'Four.flac'].map((name) => ({
      from: name,
      to: join('Artist', 'Album', name)
    })),
    partDir: recorded
  })
  const other = jobFixture(storage, { id: 'other', partDir: replaced })
  writeJobs(storage, [pending.entry, other.entry])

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
  assert.equal(shaOf('Four.flac'), sha(ours.four), 'a file moved before the stop stays')
  for (const [name, bytes] of [
    ['.One.flac.slsk-part', foreign.one],
    ['.Four.flac.slsk-part', foreign.four]
  ])
    assert.equal(shaOf(name), sha(bytes), `${name} of another program keeps its bytes`)
  assert.equal(existsSync(recorded.dir), false, 'the temp folder that the job recorded was removed')
  for (const dir of [unrecorded, replaced.dir])
    assert.equal(
      shaAt(join(dir, 'part')),
      sha(foreign.folder),
      `${dir} holds no token of a job, so it keeps its files`
    )
  assert.equal(shaAt(join(replaced.dir, 'owner')), sha(Buffer.from('another program')))
  assert.deepEqual(
    readdirSync(staging)
      .filter((n) => n.startsWith('.slsk-part-'))
      .sort(),
    ['.slsk-part-Qr34St', '.slsk-part-Zz99Yy'],
    'the restore removed the temp folder that it made itself'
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

test('a move between file systems copies through its own temp folder and never replaces a file', async (t) => {
  const { moveIntoPlace, listPlaced } = await import('../src/providers/soulseek.js')
  assert.equal(typeof moveIntoPlace, 'function', 'the plugin exports the move that it uses')
  const root = mkdtempSync(join(tmpdir(), 'pt-slsk-move-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const from = join(root, '.slsk-job-x', 'One.flac')
  const albumDir = join(root, 'Album')
  mkdirSync(dirname(from))
  mkdirSync(albumDir)
  const partDir = mkdtempSync(join(root, '.slsk-part-'))
  const [ours, other, held] = [50, 51, 52].map(track)
  writeFileSync(from, ours)
  writeFileSync(namedPart(albumDir, 'One.flac'), other)
  writeFileSync(join(albumDir, 'Two.flac'), held)

  moveIntoPlace(from, join(albumDir, 'One.flac'), partDir, crossDeviceRename)
  assert.equal(shaAt(join(albumDir, 'One.flac')), sha(ours), 'the copy arrived whole')
  assert.equal(
    shaAt(namedPart(albumDir, 'One.flac')),
    sha(other),
    'a file of another program under the part-copy name keeps its bytes'
  )
  assert.equal(existsSync(from), false, 'the download moved')
  assert.deepEqual(
    readdirSync(partDir),
    ['into'],
    'its note stays until the file is on the list of mirrored files'
  )
  listPlaced(albumDir, 'One.flac', partDir)
  assert.deepEqual(readdirSync(partDir), [], 'and left the temp folder')

  // A file already at the destination stays, and so does the download, with a rename and with a copy.
  writeFileSync(from, ours)
  const two = join(albumDir, 'Two.flac')
  assert.throws(() => moveIntoPlace(from, two, partDir), { code: 'EEXIST' })
  assert.throws(() => moveIntoPlace(from, two, partDir, crossDeviceRename), { code: 'EEXIST' })
  assert.equal(shaAt(two), sha(held), 'the file at the destination keeps its bytes')
  assert.equal(shaAt(from), sha(ours), 'the download keeps its bytes')
})

test('a move on one volume never replaces a file that appears after the check', async (t) => {
  const { moveIntoPlace } = await import('../src/providers/soulseek.js')
  const root = mkdtempSync(join(tmpdir(), 'pt-slsk-same-volume-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const from = join(root, 'One.flac')
  const to = join(root, 'Album', 'One.flac')
  mkdirSync(dirname(to))
  writeFileSync(from, track(1))
  const partDir = mkdtempSync(join(root, '.slsk-part-'))
  let appeared = false
  const appearAfter =
    (check) =>
    (path, ...rest) => {
      try {
        return check(path, ...rest)
      } finally {
        // Another program makes the file just after the check.
        if (path === to && !appeared) {
          appeared = true
          writeFileSync(to, 'theirs')
        }
      }
    }
  await withFs({ statSync: appearAfter, existsSync: appearAfter }, () =>
    assert.throws(() => moveIntoPlace(from, to, partDir), { code: 'EEXIST' })
  )
  assert.equal(readFileSync(to, 'utf8'), 'theirs', 'the file of the other program keeps its bytes')
  assert.equal(shaAt(from), sha(track(1)), 'the download keeps its bytes')
})

test('a mirror between file systems copies through a temp folder that it makes and then removes', async (t) => {
  const { moveIntoPlace } = await import('../src/providers/soulseek.js')
  assert.equal(typeof moveIntoPlace, 'function', 'the plugin exports the move that it uses')
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-cross-device-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const staging = join(storage, 'staging')
  const [zero, nine, one, two, other] = [60, 63, 61, 64, 62].map(track)
  const served = new Map([
    ['Music\\Artist - Album\\Zero.flac', [zero]],
    ['Music\\Artist - Album\\Nine.flac', [nine]],
    ['Music\\Artist - Album\\One.flac', [one]],
    ['Music\\Artist - Album\\Two.flac', [two]]
  ])
  const files = (...names) =>
    names.map((n) => ({ filename: `Music\\Artist - Album\\${n}`, size: track(0).length }))
  const seen = []
  const move = (from, to, partDir) => {
    seen.push({ partDir, existed: typeof partDir === 'string' && existsSync(partDir) })
    moveIntoPlace(from, to, partDir, crossDeviceRename)
  }
  const first = plugin(storage, { served, move })
  const album = { username: 'peer', title: 'Artist - Album (2024)', wait: true }
  await first.mirror({ ...album, files: files('Zero.flac', 'Nine.flac') })
  const [albumName] = readdirSync(staging).filter((n) => !n.startsWith('.'))
  assert.ok(albumName, 'the first file has an album folder')
  const albumDir = join(staging, albumName)
  writeFileSync(namedPart(albumDir, 'One.flac'), other)
  await first.mirror({ ...album, files: files('One.flac', 'Two.flac') })
  await first.stop()

  assert.equal(seen.length, 4, 'each file moved once')
  for (const { partDir, existed } of seen) {
    assert.equal(
      typeof partDir === 'string' && dirname(partDir),
      staging,
      'in a temp folder of the import folder'
    )
    assert.ok(existed, 'that the placement made before the move')
  }
  assert.deepEqual(
    readdirSync(staging).filter((n) => n.startsWith('.slsk-part-')),
    [],
    'and removed after the moves'
  )
  const second = plugin(storage, { served })
  assert.deepEqual(
    ['Zero.flac', 'Nine.flac', 'One.flac', 'Two.flac'].map((n) => shaAt(join(albumDir, n))),
    [zero, nine, one, two].map(sha),
    'each copy arrived whole'
  )
  assert.equal(
    shaAt(namedPart(albumDir, 'One.flac')),
    sha(other),
    'a file of another program under the part-copy name keeps its bytes after a restart'
  )
  await second.stop()
})

// Replaces the `fs` functions named in `patch` (each a function of the original) while `run` runs.
async function withFs(patch, run) {
  const saved = Object.fromEntries(Object.keys(patch).map((key) => [key, fs[key]]))
  for (const [key, make] of Object.entries(patch)) fs[key] = make(saved[key])
  syncBuiltinESMExports()
  try {
    return await run()
  } finally {
    Object.assign(fs, saved)
    syncBuiltinESMExports()
  }
}
// A volume without links (exFAT): every link() fails with `code`.
const noLink =
  (code = 'EXDEV') =>
  () =>
  () => {
    throw Object.assign(new Error(code), { code })
  }
const exdev = () => Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
const crossDeviceMove = (from, to, dir) => moveIntoPlace(from, to, dir, crossDeviceRename)
const partDirs = (root) => readdirSync(root).filter((n) => n.startsWith('.slsk-part-'))
const savedJobs = (storage) =>
  JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs

test('a volume without links publishes the copy through its temp folder', async (t) => {
  for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV']) {
    const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const root = join(storage, 'staging')
    mkdirSync(root)
    const name = '01 - One.flac'
    const job = jobFixture(storage, {
      id: 'copy',
      files: { [name]: track(1) },
      placing: [{ from: name, to: name, root }]
    })
    writeJobs(storage, [job.entry])
    await withFs({ linkSync: noLink(code) }, () =>
      plugin(storage, { move: crossDeviceMove }).stop()
    )
    assert.equal(shaAt(join(root, name)), sha(track(1)), `${code}: the copy arrived whole`)
    assert.equal(existsSync(join(job.workDir, name)), false, `${code}: the download moved`)
    assert.deepEqual(partDirs(root), [], `${code}: no temp folder is left`)
    assert.equal(savedJobs(storage)[0].placing, undefined, `${code}: the plan finished`)
    assert.equal(existsSync(join(root, '01 - One (2).flac')), false)
  }
})

test('a stop between the copy and its rename publishes once after a restart without links', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  const dir = join(root, '.slsk-part-Ab12Cd')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner'), 'token')
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }],
    partDir: { dir, token: 'token' }
  })
  writeJobs(storage, [job.entry])
  const from = join(job.workDir, name)
  const to = join(root, name)
  await withFs(
    {
      linkSync: noLink(),
      renameSync: (rename) => (src, dst) => {
        if (src === join(dir, 'part')) throw new Error('the process stopped')
        rename(src, dst)
      }
    },
    () => assert.throws(() => crossDeviceMove(from, to, dir), /the process stopped/)
  )
  assert.ok(existsSync(join(dir, 'part')), 'the stop left the synced copy in the temp folder')
  assert.equal(
    fs.statSync(to, { throwIfNoEntry: false })?.size,
    0,
    'and the empty file that holds its name'
  )
  await withFs({ linkSync: noLink() }, () => plugin(storage, { move: crossDeviceMove }).stop())
  assert.equal(shaAt(to), sha(track(1)), 'the restart published the download')
  assert.equal(existsSync(join(root, '01 - One (2).flac')), false, 'under its own name, once')
  assert.equal(existsSync(from), false)
  assert.deepEqual(partDirs(root), [], 'the stale temp folder went')
  assert.equal(savedJobs(storage)[0].placing, undefined)
})

test('a restart never renames the copy over a file that took the reserved name while it was read', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-taken-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  const dir = join(root, '.slsk-part-Ab12Cd')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner'), 'token')
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }],
    partDir: { dir, token: 'token' }
  })
  writeJobs(storage, [job.entry])
  const from = join(job.workDir, name)
  const to = join(root, name)
  const part = join(dir, 'part')
  await withFs(
    {
      linkSync: noLink(),
      renameSync: (rename) => (src, dst) => {
        if (src === part) throw new Error('the process stopped')
        rename(src, dst)
      }
    },
    () => assert.throws(() => crossDeviceMove(from, to, dir), /the process stopped/)
  )
  // While the restart reads the copy, another program puts its file at the name.
  let taken = false
  await withFs(
    {
      linkSync: noLink(),
      openSync:
        (open) =>
        (path, ...rest) => {
          if (path === part && !taken) {
            taken = true
            rmSync(to)
            writeFileSync(to, 'theirs')
          }
          return open(path, ...rest)
        }
    },
    () => plugin(storage, { move: crossDeviceMove }).stop()
  )
  assert.equal(readFileSync(to, 'utf8'), 'theirs', 'the file that took the name keeps its bytes')
  assert.equal(
    shaAt(join(root, '01 - One (2).flac')),
    sha(track(1)),
    'the download takes a free name'
  )
})

test('a restart keeps an empty file that the move never reserved', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-unreserved-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  const dir = join(root, '.slsk-part-Ab12Cd')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner'), 'token')
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }],
    partDir: { dir, token: 'token' }
  })
  writeJobs(storage, [job.entry])
  const from = join(job.workDir, name)
  const to = join(root, name)
  // A stop after the note and before the move holds the name; then another program makes an empty file there.
  await withFs(
    {
      linkSync: noLink(),
      openSync:
        (open) =>
        (path, ...rest) => {
          if (path === to) throw new Error('the process stopped')
          return open(path, ...rest)
        }
    },
    () => assert.throws(() => crossDeviceMove(from, to, dir), /the process stopped/)
  )
  writeFileSync(to, '')
  const { ino } = fs.statSync(to)
  await withFs({ linkSync: noLink() }, () => plugin(storage, { move: crossDeviceMove }).stop())
  const after = fs.statSync(to)
  assert.equal(after.ino, ino, 'the empty file is the same file')
  assert.equal(after.size, 0, 'and keeps its bytes')
  assert.equal(
    shaAt(join(root, '01 - One (2).flac')),
    sha(track(1)),
    'the download takes a free name, as for any file at its name'
  )
})

test('a file that appears before the rename keeps its bytes, and the temp copy goes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const part = join(dir, '.slsk-part-Ab12Cd')
  mkdirSync(part)
  const from = join(dir, '.slsk-job-copy')
  const to = join(dir, 'track.flac')
  writeFileSync(from, 'ours')
  // The other file appears as the move, after its copy, looks at the name: just after a check, or just before an
  // exclusive create.
  let racing = false
  const appear = () => {
    racing = false
    writeFileSync(to, 'theirs')
  }
  await withFs(
    {
      linkSync: () => () => {
        throw exdev()
      },
      copyFileSync:
        (copy) =>
        (...args) => {
          copy(...args)
          racing = true
        },
      existsSync:
        (exists) =>
        (path, ...rest) => {
          try {
            return exists(path, ...rest)
          } finally {
            if (racing && path === to) appear()
          }
        },
      openSync:
        (open) =>
        (path, ...rest) => {
          if (racing && path === to) appear()
          return open(path, ...rest)
        }
    },
    () => assert.throws(() => crossDeviceMove(from, to, part), { code: 'EEXIST' })
  )
  assert.equal(readFileSync(to, 'utf8'), 'theirs', 'the other file keeps its bytes')
  assert.equal(readFileSync(from, 'utf8'), 'ours', 'the download keeps its bytes')
  assert.deepEqual(readdirSync(part), [], 'the temp copy and its note went')
})

test('a file that replaces the reserved name while the note syncs keeps its bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-sync-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const part = join(dir, '.slsk-part-Ab12Cd')
  mkdirSync(part)
  const from = join(dir, '.slsk-job-copy')
  const to = join(dir, 'track.flac')
  writeFileSync(from, 'ours')
  // Another program replaces the name while the note syncs, or, without a note, just before the rename.
  let replaced = false
  const replace = () => {
    replaced = true
    rmSync(to, { force: true })
    writeFileSync(to, 'theirs')
  }
  await withFs(
    {
      linkSync: noLink(),
      openSync:
        (open) =>
        (path, ...rest) => {
          if (!replaced && path === join(part, 'into') && rest[0] === 'r+') replace()
          return open(path, ...rest)
        },
      renameSync: (rename) => (src, dst) => {
        if (!replaced && dst === to) replace()
        rename(src, dst)
      }
    },
    () => assert.throws(() => crossDeviceMove(from, to, part), { code: 'EEXIST' })
  )
  assert.equal(readFileSync(to, 'utf8'), 'theirs', 'the other file keeps its bytes')
  assert.equal(readFileSync(from, 'utf8'), 'ours', 'the download keeps its bytes')
  assert.deepEqual(readdirSync(part), [], 'the temp copy and its note went')
})

test('a retry finishes a move whose link landed before its source could go', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-linked-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  mkdirSync(root)
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }]
  })
  writeJobs(storage, [job.entry])
  // The link lands, and the source does not go.
  await plugin(storage, {
    move: (from, to) => {
      fs.linkSync(from, to)
      throw new Error('the source could not be removed')
    }
  }).stop()
  await plugin(storage).stop()
  assert.equal(shaAt(join(root, name)), sha(track(1)), 'the download is at its name')
  assert.equal(existsSync(join(root, '01 - One (2).flac')), false, 'once')
  assert.equal(existsSync(join(job.workDir, name)), false, 'the source went')
})

test('a temp folder on another volume than the album keeps the job pending', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-xdev-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  mkdirSync(root)
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }]
  })
  writeJobs(storage, [job.entry])
  await withFs(
    {
      linkSync: noLink(),
      renameSync: (rename) => (src, dst) => {
        if (basename(src) === 'part') throw exdev()
        rename(src, dst)
      }
    },
    () => plugin(storage, { move: crossDeviceMove }).stop()
  )
  assert.equal(existsSync(join(root, name)), false, 'nothing is written at the album name')
  assert.equal(shaAt(join(job.workDir, name)), sha(track(1)), 'the download is kept')
  const [saved] = savedJobs(storage)
  assert.equal(saved.placing[0].to, name, 'the job stays pending')
  assert.match(saved.error, /another drive/)
  assert.deepEqual(partDirs(root), [], 'the temp copy went')
})

test('a manual retry finishes the moves of a saved job without links', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-link-retry-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  mkdirSync(root)
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'pending',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }]
  })
  writeJobs(storage, [job.entry])
  await withFs({ linkSync: noLink() }, async () => {
    const moves = { fail: true }
    const p = plugin(storage, { moves, move: crossDeviceMove })
    try {
      assert.equal(existsSync(join(root, name)), false, 'the start could not move it')
      assert.equal(
        p.getJob('pending').retryable,
        true,
        'a saved job with moves left can be retried'
      )
      moves.fail = false
      const after = p.retryJob('pending')
      assert.equal(after.retryable, undefined, 'no move is left')
    } finally {
      await p.stop()
    }
  })
  assert.equal(shaAt(join(root, name)), sha(track(1)), 'the retry placed the file')
  assert.equal(existsSync(join(job.workDir, name)), false)
  assert.equal(savedJobs(storage)[0].placing, undefined)
})

test('a copy collision during hashing preserves both files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-slsk-collision-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const from = join(dir, '.slsk-job-source')
  const to = join(dir, 'track')
  writeFileSync(from, 'ours')
  // Another program makes the file just after the check that follows the copy.
  let checks = 0
  const appearAfterCopy =
    (check) =>
    (path, ...rest) => {
      try {
        return check(path, ...rest)
      } finally {
        if (path === to && ++checks === 2) writeFileSync(to, 'theirs')
      }
    }
  let failure
  await withFs({ statSync: appearAfterCopy, existsSync: appearAfterCopy }, () => {
    try {
      moveIntoPlace(from, to, dir, crossDeviceRename)
    } catch (err) {
      failure = err
    }
  })
  assert.equal(readFileSync(to, 'utf8'), 'theirs')
  assert.equal(readFileSync(from, 'utf8'), 'ours')
  assert.equal(failure?.code, 'EEXIST')
})

test('a stopped copy never takes a same-size replacement as its own', async (t) => {
  for (const stage of ['replaced', 'published', 'linked']) {
    if (stage === 'linked' && process.platform === 'win32') continue
    const replaced = stage === 'replaced'
    const storage = mkdtempSync(join(tmpdir(), 'pt-copy-identity-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const root = join(storage, 'staging')
    const dir = join(root, '.slsk-part-Ab1234')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'owner'), 'token')
    const name = '01 - One.flac'
    const job = jobFixture(storage, {
      id: 'copy',
      files: { [name]: track(1) },
      placing: [{ from: name, to: name, root }],
      partDir: { dir, token: 'token' }
    })
    writeJobs(storage, [job.entry])
    const from = join(job.workDir, name)
    const to = join(root, name)
    const remove = fs.rmSync
    fs.rmSync = (path, ...args) => {
      const interrupt = stage === 'linked' ? join(dir, 'part') : from
      if (path === interrupt) throw new Error('stop after publish')
      remove(path, ...args)
    }
    syncBuiltinESMExports()
    try {
      assert.throws(() => moveIntoPlace(from, to, dir, crossDeviceRename), /stop after publish/)
    } finally {
      fs.rmSync = remove
      syncBuiltinESMExports()
    }
    if (replaced) writeFileSync(to, track(2))
    await plugin(storage).stop()
    assert.equal(shaAt(to), sha(track(replaced ? 2 : 1)))
    const list = join(root, MIRRORED_LIST)
    const names = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : []
    assert.equal(names.includes(name), !replaced)
    // The download is not the file at the name: it takes a free name, and the temp folder goes.
    if (replaced) assert.equal(shaAt(join(root, '01 - One (2).flac')), sha(track(1)))
    assert.equal(existsSync(from), false)
    assert.equal(existsSync(dir), false, 'the temp folder goes')
  }
})

test('a restart never removes the download for a file that replaced its copy while it was read', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-copy-hash-race-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  const dir = join(root, '.slsk-part-Ab1234')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner'), 'token')
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }],
    partDir: { dir, token: 'token' }
  })
  writeJobs(storage, [job.entry])
  const from = join(job.workDir, name)
  const to = join(root, name)
  // The move stops after it published the copy, before the download went.
  await withFs(
    {
      rmSync:
        (remove) =>
        (path, ...args) => {
          if (path === from) throw new Error('stop after publish')
          remove(path, ...args)
        }
    },
    () => assert.throws(() => moveIntoPlace(from, to, dir, crossDeviceRename), /stop after publish/)
  )
  // Another program edits the copy in place once the restart has read it, or, without a read, when the restart looks
  // for the download.
  let edited = false
  let read = null
  const edit = () => {
    edited = true
    // Same size, same file, and the times put back as a tag editor does: only the change time tells the edit apart.
    const { atimeMs, mtimeMs } = fs.statSync(to)
    writeFileSync(to, track(2))
    fs.utimesSync(to, atimeMs / 1000, mtimeMs / 1000)
  }
  await withFs(
    {
      openSync:
        (open) =>
        (path, ...rest) => {
          const fd = open(path, ...rest)
          if (!edited && path === to) read = fd
          return fd
        },
      closeSync: (close) => (fd) => {
        close(fd)
        if (!edited && fd === read) edit()
      },
      existsSync: (exists) => (path) => {
        if (!edited && path === from) edit()
        return exists(path)
      }
    },
    () => plugin(storage).stop()
  )
  assert.equal(shaAt(to), sha(track(2)), 'the other file keeps its bytes')
  assert.equal(
    shaAt(join(root, '01 - One (2).flac')),
    sha(track(1)),
    'the download takes a free name'
  )
  assert.equal(existsSync(dir), false, 'the temp folder goes')
})

// A stopped copy in its own temp folder, with the job that saved it: the restart finds it there.
function stoppedCopyFixture(t, prefix) {
  const storage = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  const dir = join(root, '.slsk-part-Ab1234')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner'), 'token')
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'copy',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root }],
    partDir: { dir, token: 'token' }
  })
  writeJobs(storage, [job.entry])
  const listed = () => {
    const list = join(root, MIRRORED_LIST)
    return existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : []
  }
  return { storage, root, dir, name, from: join(job.workDir, name), to: join(root, name), listed }
}

test('a part copy that does not go after its link keeps the note, and the restart lists the copy once', async (t) => {
  const { storage, root, dir, name, from, to, listed } = stoppedCopyFixture(
    t,
    'pt-copy-part-stays-'
  )
  await withFs(
    {
      rmSync:
        (remove) =>
        (path, ...args) => {
          if (path === join(dir, 'part'))
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
          remove(path, ...args)
        }
    },
    () => assert.throws(() => moveIntoPlace(from, to, dir, crossDeviceRename), { code: 'EPERM' })
  )
  assert.ok(existsSync(join(dir, 'into')), 'the note stays')
  await plugin(storage).stop()
  assert.equal(shaAt(to), sha(track(1)), 'the linked copy is the download')
  assert.equal(existsSync(join(root, '01 - One (2).flac')), false, 'once')
  assert.ok(listed().includes(name), 'the restart lists the copy')
})

test('a restart never lists a copy that was edited in place after its list write failed', async (t) => {
  // Another program edits the copy in place: the same file, other bytes of the same length or another length.
  for (const theirs of [track(2), Buffer.concat([track(2), Buffer.from('tags')])]) {
    const { storage, root, dir, name, from, to, listed } = stoppedCopyFixture(t, 'pt-copy-edited-')
    // The move stops after it published the copy, before the download went.
    await withFs(
      {
        rmSync:
          (remove) =>
          (path, ...args) => {
            if (path === from) throw new Error('stop after publish')
            remove(path, ...args)
          }
      },
      () =>
        assert.throws(() => moveIntoPlace(from, to, dir, crossDeviceRename), /stop after publish/)
    )
    // The restart takes the copy as the download, and the disk is full for the list.
    const list = join(root, MIRRORED_LIST)
    await withFs(
      {
        renameSync: (rename) => (src, dst) => {
          if (dst === list)
            throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
          return rename(src, dst)
        }
      },
      () => plugin(storage).stop()
    )
    assert.equal(existsSync(from), false, 'the copy is the download')
    assert.ok(existsSync(join(dir, 'into')), 'the note waits for the list')
    writeFileSync(to, theirs)
    // Neither the restart that finds the edit nor the next one lists it.
    for (let start = 0; start < 2; start++) {
      await plugin(storage).stop()
      assert.equal(shaAt(to), sha(theirs), 'the other bytes stay')
      assert.equal(listed().includes(name), false, 'the edited file is not listed as the download')
    }
  }
})

test('a restart never claims a track whose link landed before its download went, once it is edited', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-link-kept-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const root = join(storage, 'staging')
  mkdirSync(root, { recursive: true })
  const name = '01 - One.flac'
  const job = jobFixture(storage, {
    id: 'linked',
    files: { [name]: track(1) },
    placing: [{ from: name, to: name, root, sha256: sha(track(1)) }]
  })
  writeJobs(storage, [job.entry])
  // The link landed and the download did not go: both names are one file, and an edit in place changes both.
  const to = join(root, name)
  fs.linkSync(join(job.workDir, name), to)
  writeFileSync(to, track(2))
  await plugin(storage).stop()
  assert.equal(shaAt(to), sha(track(2)), 'the other bytes stay')
  const list = join(root, MIRRORED_LIST)
  const listed = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : []
  assert.equal(listed.includes(name), false, 'the edited file is not listed as the download')
})

test('a second restart or a retry never claims an edited linked track while another track fails', async (t) => {
  for (const next of ['restart', 'retry'])
    await t.test(next, async (t) => {
      const storage = mkdtempSync(join(tmpdir(), `pt-link-${next}-`))
      t.after(() => rmSync(storage, { recursive: true, force: true }))
      // A watch folder of the host, not the storage's own staging folder.
      const root = join(storage, 'watch')
      mkdirSync(root, { recursive: true })
      const [one, two] = ['01 - One.flac', '02 - Two.flac']
      const job = jobFixture(storage, {
        id: 'pending',
        files: { [one]: track(1), [two]: track(2) },
        placing: [
          { from: one, to: one, root, sha256: sha(track(1)) },
          { from: two, to: two, root, sha256: sha(track(2)) }
        ]
      })
      writeJobs(storage, [job.entry])
      const to = join(root, one)
      fs.linkSync(join(job.workDir, one), to)
      writeFileSync(to, track(3))
      const listed = () => {
        const list = join(root, MIRRORED_LIST)
        return existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : []
      }
      // The first restart cannot move the other track (a full disk), so the plan stays.
      const moves = { fail: true }
      const p = plugin(storage, { moves, stagingRoot: root })
      try {
        assert.equal(
          listed().includes(one),
          false,
          'the first restart does not list the edited file'
        )
        if (next === 'retry') {
          moves.fail = false
          p.retryJob('pending')
          assert.equal(shaAt(join(root, two)), sha(track(2)), 'the retry placed the other track')
        }
      } finally {
        await p.stop()
      }
      if (next === 'restart') await plugin(storage, { moves, stagingRoot: root }).stop()
      assert.equal(shaAt(to), sha(track(3)), `${next}: the other bytes stay`)
      assert.equal(
        listed().includes(one),
        false,
        `${next}: the edited file is not listed as the download`
      )
    })
})

test('a restart never claims a linked track that was edited in place after its list write failed', async (t) => {
  // Another program edits the track in place: the same file, other bytes of the same length or another length.
  for (const theirs of [track(2), Buffer.concat([track(2), Buffer.from('tags')])]) {
    const storage = mkdtempSync(join(tmpdir(), 'pt-link-edited-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const root = join(storage, 'staging')
    mkdirSync(root, { recursive: true })
    const name = '01 - One.flac'
    const sidecar = JSON.stringify({ id: 'a'.repeat(64), title: 'One' })
    const job = jobFixture(storage, {
      id: 'linked',
      files: { [name]: track(1) },
      placing: [{ from: name, to: name, root, sidecar }]
    })
    writeJobs(storage, [job.entry])
    const to = join(root, name)
    const list = join(root, MIRRORED_LIST)
    // The restart links the track into place on its own volume, and the disk is full for its sidecar and the list.
    await withFs(
      {
        renameSync: (rename) => (src, dst) => {
          if (dst === list || dst === `${to}.json`)
            throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
          return rename(src, dst)
        }
      },
      () =>
        plugin(storage, { move: (from, dst, partDir) => moveIntoPlace(from, dst, partDir) }).stop()
    )
    assert.equal(existsSync(join(job.workDir, name)), false, 'the track is in place')
    assert.equal(shaAt(to), sha(track(1)))
    writeFileSync(to, theirs)
    await plugin(storage).stop()
    assert.equal(shaAt(to), sha(theirs), 'the other bytes stay')
    assert.equal(existsSync(`${to}.json`), false, 'no sidecar claims the edited file')
    const listed = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : []
    assert.equal(listed.includes(name), false, 'the edited file is not listed as the download')
  }
})

test('a copy that is not ours keeps its note while the job list cannot be saved', async (t) => {
  const { storage, dir, from, to, name, listed } = stoppedCopyFixture(t, 'pt-copy-unsaved-')
  // The move stops after it published the copy, before the download went; then the copy is edited in place.
  await withFs(
    {
      rmSync:
        (remove) =>
        (path, ...args) => {
          if (path === from) throw new Error('stop after publish')
          remove(path, ...args)
        }
    },
    () => assert.throws(() => moveIntoPlace(from, to, dir, crossDeviceRename), /stop after publish/)
  )
  writeFileSync(to, track(2))
  const jobsFile = join(storage, 'soulseek-jobs.json')
  await withFs(
    {
      renameSync: (rename) => (src, dst) => {
        if (dst === jobsFile)
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        return rename(src, dst)
      }
    },
    () => plugin(storage).stop()
  )
  assert.ok(
    existsSync(join(dir, 'into')),
    'the note stays while the job list holds the old identity'
  )
  await plugin(storage).stop()
  assert.equal(shaAt(to), sha(track(2)), 'the other bytes stay')
  assert.equal(listed().includes(name), false, 'the edited file is not listed as the download')
})

// A mirror whose move across file systems stops right after the move: the download is gone, and the copy at the planned
// name is a new file that the saved plan does not know. Its note stays until the file is on the list of mirrored files,
// so the restart lists it, and removal can delete it.
test('a mirror whose copy across file systems stops after the move lists the file after a restart', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-copy-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const staging = join(storage, 'staging')
  const one = track(66)
  const served = new Map([['Music\\Artist - Album\\01 - One.flac', [one]]])
  const stopping = (from, to, partDir) => {
    moveIntoPlace(from, to, partDir, crossDeviceRename)
    throw new Error('the process stopped')
  }
  const first = plugin(storage, { served, move: stopping })
  await assert.rejects(
    first.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: [{ filename: 'Music\\Artist - Album\\01 - One.flac', size: track(0).length }]
    }),
    /the process stopped/
  )
  await first.stop()

  await plugin(storage, { served }).stop()
  const [albumName] = readdirSync(staging).filter((n) => !n.startsWith('.'))
  const album = join(staging, albumName)
  assert.equal(shaAt(join(album, '01 - One.flac')), sha(one), 'placed whole')
  const list = join(album, MIRRORED_LIST)
  assert.deepEqual(
    existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : [],
    ['01 - One.flac'],
    'the copy is on the list of mirrored files'
  )
  assert.deepEqual(
    readdirSync(staging).filter((n) => n.startsWith('.slsk-part-')),
    [],
    'no temp folder is left'
  )
  const saved = JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs[0]
  assert.deepEqual(
    [saved.placing, saved.partDir],
    [undefined, undefined],
    'the plan and the temp folder record are done'
  )
})

// Links every file of `from` into `to`, in the same folders: each file keeps its inode, so the identity in a plan
// (`dev:ino`) holds in the copy as it does after a real stop. Every later write replaces a file by a rename or adds
// one, so the files in `to` keep the bytes of the moment they were linked.
function linkTree(from, to) {
  mkdirSync(to, { recursive: true })
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) linkTree(join(from, e.name), join(to, e.name))
    else fs.linkSync(join(from, e.name), join(to, e.name))
  }
}

// The first placement of a clip (`mode`: a rename or a move across file systems) stops at `stopAt`; a restart
// finishes it. `denied`: the album folder denies access at the first restart, and a second one after access returns
// finishes it. Answers the first rule it breaks, or null.
async function clipCell(mode, stopAt, denied) {
  const root = mkdtempSync(join(tmpdir(), 'pt-slsk-clip-stop-'))
  let locked = []
  const storage = join(root, 'storage')
  const stopped = join(root, 'stopped')
  const staging = join(storage, 'staging')
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const rename = fs.renameSync
  const rm = fs.rmSync
  const fsync = fs.fsyncSync
  const clip = track(67)
  const peerName = 'Music\\Artist - Album\\Clip.flac'
  const served = () => new Map([[peerName, [clip]]])
  const moving =
    mode === 'copy'
      ? (from, to, partDir) => moveIntoPlace(from, to, partDir, crossDeviceRename)
      : undefined
  try {
    mkdirSync(storage)
    // The process stops at `stopAt`: the files stay as they are at that moment.
    let taken = false
    let moved = false
    let recorded = false
    let part
    const take = (at) => {
      if (at !== stopAt || taken) return
      taken = true
      linkTree(storage, stopped)
    }
    const stopping = (from, to, partDir) => {
      part = join(partDir, 'part')
      if (moving) moving(from, to, partDir)
      else renameSync(from, to)
      moved = true
      take('after the move')
    }
    fs.rmSync = (path, ...rest) => {
      rm(path, ...rest)
      if (
        basename(String(path)) === 'into' &&
        basename(dirname(String(path))).startsWith('.slsk-part-')
      )
        take('after the note removal')
    }
    fs.fsyncSync = (fd) => {
      fsync(fd)
      if (part && existsSync(part) && fs.statSync(part).ino === fs.fstatSync(fd).ino)
        take('after the fsync')
    }
    fs.renameSync = (from, to) => {
      rename(from, to)
      // The album folder gets an empty list before the move.
      if (basename(String(to)) === MIRRORED_LIST) return moved && take('after the list')
      if (String(to).endsWith('.flac.json')) return take('after the sidecar')
      if (to !== jobsFile) return
      const entry = JSON.parse(readFileSync(to, 'utf8')).jobs[0]
      if (!recorded && entry?.partDir) {
        recorded = true
        take('after the record')
      } else if (moved && !entry?.placing) take('after the last save')
    }
    syncBuiltinESMExports()
    const first = plugin(storage, { served: served(), move: stopping })
    await first.mirror({
      username: 'peer',
      title: 'Artist - Clip',
      id: 'yt:clip1',
      wait: true,
      files: [{ filename: peerName, size: clip.length }]
    })
    await first.stop()
    fs.renameSync = rename
    fs.rmSync = rm
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    assert.ok(taken, `the placement reached "${stopAt}"`)
    rmSync(storage, { recursive: true, force: true })
    renameSync(stopped, storage)

    if (denied) {
      // The import folder is writable, the album folder denies access at the next start, and a start after access
      // returns finishes the placement.
      locked = readdirSync(staging)
        .filter((n) => !n.startsWith('.'))
        .map((n) => join(staging, n))
      for (const dir of locked) chmodSync(dir, 0)
      await plugin(storage, { served: served(), move: moving }).stop()
      for (const dir of locked) chmodSync(dir, 0o755)
      locked = []
    }
    await plugin(storage, { served: served(), move: moving }).stop()
    const albums = readdirSync(staging).filter((n) => !n.startsWith('.'))
    assert.equal(albums.length, 1, 'one album folder')
    const album = join(staging, albums[0])
    assert.deepEqual(
      readdirSync(album).filter((n) => n.endsWith('.flac')),
      ['Clip.flac'],
      `the clip is placed once: ${readdirSync(album)}`
    )
    assert.equal(shaAt(join(album, 'Clip.flac')), sha(clip), 'the clip is placed whole')
    assert.deepEqual(
      readJson(join(album, 'Clip.flac.json')),
      { id: 'yt:clip1', title: 'Artist - Clip' },
      'the clip keeps its id and title'
    )
    assert.deepEqual(
      readJson(join(album, MIRRORED_LIST)) ?? [],
      ['Clip.flac'],
      'the clip is on the list of mirrored files'
    )
    assert.deepEqual(
      readdirSync(staging).filter((n) => n.startsWith('.slsk-part-')),
      [],
      'no temp folder is left'
    )
    const saved = readJson(jobsFile).jobs[0]
    assert.deepEqual(
      [saved.placing, saved.partDir],
      [undefined, undefined],
      'the plan and the temp folder record are done'
    )
    return null
  } catch (err) {
    return String(err?.message ?? err).split('\n')[0]
  } finally {
    fs.renameSync = rename
    fs.rmSync = rm
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    for (const dir of locked) chmodSync(dir, 0o755)
    rmSync(root, { recursive: true, force: true })
  }
}

// A clip's first placement stops at each of its steps, with a rename and with a move across file systems: the restart
// places the clip once, on the list of mirrored files, with the id and title of its sidecar. A stop after the note of
// a copy went, before its sidecar was written, left a clip that the restart could not find (the download gone, a new
// inode), and the import named it by its file name. Each stop runs again with an album folder that denies access at
// the first restart: a recovery took the failed lookup for a missing copy, let the note go and skipped the sidecar,
// and the start after access returned lost the id and title.
test('a clip whose first placement stops at any step keeps its id and title after a restart', async () => {
  const stops = {
    rename: [
      'after the record',
      'after the move',
      'after the sidecar',
      'after the list',
      'after the note removal',
      'after the last save'
    ],
    copy: [
      'after the record',
      'after the fsync',
      'after the move',
      'after the sidecar',
      'after the list',
      'after the note removal',
      'after the last save'
    ]
  }
  const failed = []
  const lockable = process.platform !== 'win32' && process.getuid?.() !== 0
  for (const denied of lockable ? [false, true] : [false]) {
    const access = denied ? 'album folder denied, then a restart after access returns' : 'a restart'
    for (const [mode, list] of Object.entries(stops))
      for (const stopAt of list) {
        const broken = await clipCell(mode, stopAt, denied)
        if (broken) failed.push(`${access} / ${mode} / ${stopAt}: ${broken}`)
      }
  }
  assert.deepEqual(failed, [], 'every stop keeps the clip')
})

// A restart's recovery (`mode`: a rename or a move across file systems) finds another program's file at the planned
// name, so it moves the download to a numbered name, and stops at `stopAt`; the next start finishes it. Answers the
// first rule it breaks, or null.
async function numberedCell(mode, stopAt) {
  const root = mkdtempSync(join(tmpdir(), 'pt-slsk-numbered-stop-'))
  const storage = join(root, 'storage')
  const stopped = join(root, 'stopped')
  const watch = join(storage, 'watch')
  const album = join(watch, 'Artist', 'Album')
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const rename = fs.renameSync
  const rm = fs.rmSync
  const fsync = fs.fsyncSync
  const full = track(89)
  const theirs = Buffer.from('a file of another program')
  const moving =
    mode === 'copy'
      ? (from, to, partDir) => moveIntoPlace(from, to, partDir, crossDeviceRename)
      : undefined
  try {
    mkdirSync(album, { recursive: true })
    writeFileSync(join(album, '01 - One.flac'), theirs)
    const job = jobFixture(storage, {
      id: 'cell',
      files: { '01 - One.flac': full },
      placing: [
        {
          from: '01 - One.flac',
          to: join('Artist', 'Album', '01 - One.flac'),
          root: resolve(watch)
        }
      ]
    })
    writeJobs(storage, [job.entry])
    // The process stops at `stopAt`: the files stay as they are at that moment.
    let taken = false
    let moved = false
    let recorded = false
    let named = false
    let part
    const take = (at) => {
      if (at !== stopAt || taken) return
      taken = true
      linkTree(storage, stopped)
    }
    const stopping = (from, to, partDir) => {
      part = join(partDir, 'part')
      if (moving) moving(from, to, partDir)
      else renameSync(from, to)
      moved = true
      take('after the move')
    }
    fs.rmSync = (path, ...rest) => {
      rm(path, ...rest)
      if (
        basename(String(path)) === 'into' &&
        basename(dirname(String(path))).startsWith('.slsk-part-')
      )
        take('after the note removal')
    }
    fs.fsyncSync = (fd) => {
      fsync(fd)
      if (part && existsSync(part) && fs.statSync(part).ino === fs.fstatSync(fd).ino)
        take('after the fsync')
    }
    fs.renameSync = (from, to) => {
      rename(from, to)
      if (basename(String(to)) === MIRRORED_LIST) return moved && take('after the list')
      if (to !== jobsFile) return
      const entry = JSON.parse(readFileSync(to, 'utf8')).jobs.find((j) => j.id === 'cell')
      if (!recorded && entry?.partDir) {
        recorded = true
        take('after the record')
      } else if (!named && !moved && entry?.placing?.[0]?.to?.endsWith('(2).flac')) {
        named = true
        take('after the name save')
      } else if (moved && !entry?.placing) take('after the last save')
    }
    syncBuiltinESMExports()
    await plugin(storage, { stagingRoot: watch, move: stopping }).stop()
    fs.renameSync = rename
    fs.rmSync = rm
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    assert.ok(taken, `the placement reached "${stopAt}"`)
    rmSync(storage, { recursive: true, force: true })
    renameSync(stopped, storage)

    await plugin(storage, { stagingRoot: watch, move: moving }).stop()
    assert.deepEqual(
      readFileSync(join(album, '01 - One.flac')),
      theirs,
      'their file keeps its bytes'
    )
    assert.deepEqual(
      readdirSync(album)
        .filter((n) => n.endsWith('.flac'))
        .sort(),
      ['01 - One (2).flac', '01 - One.flac'],
      'the track is placed once, at the numbered name'
    )
    assert.equal(shaAt(join(album, '01 - One (2).flac')), sha(full), 'the track is placed whole')
    assert.deepEqual(
      readJson(join(album, MIRRORED_LIST)) ?? [],
      ['01 - One (2).flac'],
      'the track, and not their file, is on the list of mirrored files'
    )
    assert.deepEqual(
      readdirSync(watch).filter((n) => n.startsWith('.slsk-part-')),
      [],
      'no temp folder is left'
    )
    assert.equal(existsSync(job.workDir), false, 'the download folder is gone')
    const saved = readJson(jobsFile).jobs.find((j) => j.id === 'cell')
    assert.deepEqual(
      [saved?.placing, saved?.partDir],
      [undefined, undefined],
      'the plan and the temp folder record are done'
    )
    return null
  } catch (err) {
    return String(err?.message ?? err).split('\n')[0]
  } finally {
    fs.renameSync = rename
    fs.rmSync = rm
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
}

// A restart's recovery that moves a download to a numbered name, because another program's file has the planned name,
// stops at each of its steps, with a rename and with a move across file systems: the next start places the track
// once, at the numbered name, and lists it. The numbered name goes into the plan before the move: before, a stop after
// the rename left a plan that named the other file, so the next start skipped the track and never listed it.
test('a recovery that moves a file to a numbered name and stops at any step lists it after a restart', async () => {
  const stops = {
    rename: [
      'after the record',
      'after the name save',
      'after the move',
      'after the list',
      'after the last save'
    ],
    copy: [
      'after the record',
      'after the name save',
      'after the fsync',
      'after the move',
      'after the list',
      'after the note removal',
      'after the last save'
    ]
  }
  const failed = []
  for (const [mode, list] of Object.entries(stops))
    for (const stopAt of list) {
      const broken = await numberedCell(mode, stopAt)
      if (broken) failed.push(`${mode} / ${stopAt}: ${broken}`)
    }
  assert.deepEqual(failed, [], 'every stop lists the track')
})

test('a free name is not beside a sidecar of another program, at the given name or a numbered one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-slsk-free-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'A.flac'), 'theirs')
  writeFileSync(join(dir, 'A (2).flac.json'), '{"id":"theirs"}')
  writeFileSync(join(dir, 'B.flac.json'), '{"id":"theirs"}')
  assert.equal(freePath(dir, 'A.flac'), join(dir, 'A (3).flac'))
  assert.equal(freePath(dir, 'B.flac'), join(dir, 'B (2).flac'))
  assert.equal(freePath(dir, 'C.flac'), join(dir, 'C.flac'))
})

test('a free name checks the last numbered name too, and fails when every name is taken', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-slsk-free-last-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const upTo998 = new Set([join(dir, 'A.flac'), ...numbered(dir, 'A', 998)])
  const nameOrCode = (taken) => {
    try {
      return freePath(dir, 'A.flac', taken)
    } catch (err) {
      return err.code
    }
  }
  assert.equal(nameOrCode(upTo998), join(dir, 'A (999).flac'), 'a free last name')
  assert.throws(
    () => freePath(dir, 'A.flac', new Set([...upTo998, join(dir, 'A (999).flac')])),
    { code: 'EEXIST', message: /No free name for “A\.flac”/ },
    'a last name that the same placement already took'
  )
  writeFileSync(join(dir, 'A (999).flac.json'), '{"id":"theirs"}')
  assert.throws(
    () => freePath(dir, 'A.flac', upTo998),
    { code: 'EEXIST' },
    'a last name beside a sidecar of another program'
  )
  assert.equal(readFileSync(join(dir, 'A (999).flac.json'), 'utf8'), '{"id":"theirs"}')
  assert.deepEqual(readdirSync(dir), ['A (999).flac.json'])
})

// A file of another program at `One.flac`, and a sidecar of another program at each numbered name: no name is free.
function fillNames(albumDir) {
  mkdirSync(albumDir, { recursive: true })
  const theirs = track(50)
  writeFileSync(join(albumDir, 'One.flac'), theirs)
  for (const path of numbered(albumDir, 'One', 999))
    writeFileSync(`${path}.json`, '{"id":"theirs"}')
  return () => {
    assert.equal(shaAt(join(albumDir, 'One.flac')), sha(theirs), 'their file keeps its bytes')
    for (const path of numbered(albumDir, 'One', 999)) {
      assert.equal(existsSync(path), false, `nothing is placed at ${path}`)
      assert.equal(readFileSync(`${path}.json`, 'utf8'), '{"id":"theirs"}')
    }
  }
}

test('a restore and a dismissal with no free name keep the job and its download', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-name-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const checkTheirs = fillNames(join(storage, 'staging', 'Artist', 'Album'))
  const ours = track(51)
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { 'One.flac': ours },
    placing: [{ from: 'One.flac', to: join('Artist', 'Album', 'One.flac') }]
  })
  writeJobs(storage, [pending.entry])

  const restored = plugin(storage)
  assert.match(restored.getJob('pending')?.error || '', /No free name for “One\.flac”/)
  assert.equal(shaAt(join(pending.workDir, 'One.flac')), sha(ours), 'the download stays')
  const kept = restored.cancelJob('pending')
  assert.equal(kept?.status, 'failed', 'the dismissal keeps the job')
  assert.match(kept.error, /No free name/)
  assert.equal(shaAt(join(pending.workDir, 'One.flac')), sha(ours), 'and the download')
  checkTheirs()
  await restored.stop()
  const jobs = JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs
  assert.deepEqual(
    jobs.map((j) => [j.id, j.placing?.length]),
    [['pending', 1]],
    'the plan is still saved'
  )
})

// On Linux, `Clip.flac` and `clip.flac.json` are two files; on APFS or NTFS, the sidecar of another program pairs
// with `Clip.flac`. A restore and a dismissal compare names in every case and Unicode form, as a new placement does,
// so the planned names are the same on every host.
test('a dismissal after a failed restore does not place a planned name beside a sidecar in another case', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-case-sidecar-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const albumDir = join(storage, 'staging', 'Artist', 'Album')
  mkdirSync(albumDir, { recursive: true })
  writeFileSync(join(albumDir, 'clip.flac.json'), '{"id":"theirs"}')
  const ours = track(60)
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { 'Clip.flac': ours },
    placing: [{ from: 'Clip.flac', to: join('Artist', 'Album', 'Clip.flac') }]
  })
  writeJobs(storage, [pending.entry])
  const moves = { fail: true }
  const restored = plugin(storage, { moves })
  assert.match(restored.getJob('pending')?.error || '', /disk is full/, 'the restore moved nothing')

  moves.fail = false
  assert.equal(restored.cancelJob('pending')?.status, 'removed')
  assert.deepEqual(
    readdirSync(albumDir).sort(),
    [MIRRORED_LIST, 'Clip (2).flac', 'clip.flac.json'].sort()
  )
  assert.equal(shaAt(join(albumDir, 'Clip (2).flac')), sha(ours))
  assert.equal(readFileSync(join(albumDir, 'clip.flac.json'), 'utf8'), '{"id":"theirs"}')
  assert.deepEqual(JSON.parse(readFileSync(join(albumDir, MIRRORED_LIST), 'utf8')), [
    'Clip (2).flac'
  ])
  await restored.stop()
})

test('a restore keeps each free planned name: a plan is not reserved against itself', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-own-plan-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const albumDir = join(storage, 'staging', 'Artist', 'Album')
  const ours = { clip: track(61), other: track(62) }
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { 'Clip.flac': ours.clip, 'Other.flac': ours.other },
    placing: ['Clip.flac', 'Other.flac'].map((name) => ({
      from: name,
      to: join('Artist', 'Album', name)
    }))
  })
  writeJobs(storage, [pending.entry])

  const restored = plugin(storage)
  assert.equal(shaAt(join(albumDir, 'Clip.flac')), sha(ours.clip))
  assert.equal(shaAt(join(albumDir, 'Other.flac')), sha(ours.other))
  assert.deepEqual(readdirSync(albumDir).sort(), [MIRRORED_LIST, 'Clip.flac', 'Other.flac'].sort())
  await restored.stop()
})

test('a restore that renames a file skips a name that another file of the plan holds in another case', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-other-plan-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const albumDir = join(storage, 'staging', 'Artist', 'Album')
  mkdirSync(albumDir, { recursive: true })
  const theirs = track(63)
  writeFileSync(join(albumDir, 'Song.flac'), theirs)
  const ours = { a: track(64), b: track(65) }
  // `a.flac` finds its planned name taken; `b.flac` still holds `song (2).flac` in the plan.
  const pending = jobFixture(storage, {
    id: 'pending',
    files: { 'a.flac': ours.a, 'b.flac': ours.b },
    placing: [
      { from: 'a.flac', to: join('Artist', 'Album', 'Song.flac') },
      { from: 'b.flac', to: join('Artist', 'Album', 'song (2).flac') }
    ]
  })
  writeJobs(storage, [pending.entry])

  const restored = plugin(storage)
  assert.equal(shaAt(join(albumDir, 'Song.flac')), sha(theirs), 'their file keeps its bytes')
  assert.equal(shaAt(join(albumDir, 'Song (3).flac')), sha(ours.a))
  assert.equal(shaAt(join(albumDir, 'song (2).flac')), sha(ours.b), 'the other plan keeps its name')
  assert.deepEqual(
    readdirSync(albumDir).sort(),
    [MIRRORED_LIST, 'Song.flac', 'Song (3).flac', 'song (2).flac'].sort()
  )
  await restored.stop()
})

test('a mirror with no free name fails before it moves a file, and keeps every download', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-no-name-fresh-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  // The mirror names the album folder after the folder on the peer.
  const albumDir = join(storage, 'staging', 'Artist - Album')
  const checkTheirs = fillNames(albumDir)
  const [zero, one] = [track(52), track(53)]
  const served = new Map([
    ['Music\\Artist - Album\\Zero.flac', [zero]],
    ['Music\\Artist - Album\\One.flac', [one]]
  ])
  const p = plugin(storage, { served })
  await assert.rejects(
    p.mirror({
      username: 'peer',
      title: 'Artist - Album (2024)',
      wait: true,
      files: ['Zero.flac', 'One.flac'].map((n) => ({
        filename: `Music\\Artist - Album\\${n}`,
        size: track(0).length
      }))
    }),
    /No free name for “One\.flac”/
  )
  assert.deepEqual(readdirSync(join(storage, 'staging')), ['Artist - Album'])
  assert.equal(existsSync(join(albumDir, 'Zero.flac')), false, 'no file moved')
  checkTheirs()
  const workDirs = readdirSync(storage).filter((n) => n.startsWith('.slsk-job-'))
  assert.equal(workDirs.length, 1)
  assert.deepEqual(
    readdirSync(join(storage, workDirs[0]))
      .map((n) => shaAt(join(storage, workDirs[0], n)))
      .sort(),
    [zero, one].map(sha).sort(),
    'both downloads stay in the download folder'
  )
  await p.stop()
})

// The placement matrix. A placement (a restart's recovery, or a dismissal) stops at each of its steps; the next start
// meets the plan's import folder in each state; later the drive is back. After every start and dismissal:
// (I1) a temp folder in an import folder has its record on the job list;
// (I2) nothing lands outside the plan's import folder: nothing in the fallback folder, nothing in an empty mount, and no
//      folder made where an offline drive was;
// (I3) until the track is placed, the job, its plan and its download stay;
// (I4) once the drive is back, the track is placed once and no part copy is left; a clip keeps the id and title of its
//      sidecar.
// Each row places an album track, and a clip; only a clip has a sidecar, so 'after the sidecar' is a step of a clip's
// placement.
// A plan saved before plans named their import folder (`legacy`) places into the folder of the start that recovers it.
// If the stop came before that folder was saved, the next start, with the drive offline, falls back and places there.
// The moves are a rename (one file system) or a move across file systems (`moveIntoPlace`: a copy into the temp
// folder, a rename onto the album folder, then the source goes). A source that does not go (`EACCES`) fails that
// placement, which then ends; one that keeps failing (`EBUSY`) fails the next start's placement too, until the drive is
// back.
const STOPS = {
  rename: [
    'before the record',
    'after the record',
    'before the copy',
    'mid-copy',
    'after the move',
    'after the sidecar',
    'after the list',
    'after the note removal',
    'before the last save',
    'after the last save'
  ],
  copy: [
    'mid-copy',
    'after the fsync',
    'after the copy',
    'after the rename',
    'after the source removal',
    'source removal fails',
    'source removal keeps failing',
    'after the move',
    'after the sidecar',
    'after the list',
    'after the note removal',
    'before the last save',
    'after the last save'
  ]
}
const DRIVES = [
  'up',
  'offline',
  'empty mount',
  ...(process.platform !== 'win32' && process.getuid?.() !== 0 ? ['unreadable'] : []),
  'legacy'
]

// The sidecar of a clip: its id and title, which the import reads.
const CLIP_SIDECAR = JSON.stringify({ id: 'yt:clip1', title: 'Artist - Clip' })

// Runs one cell (`clip`: the plan places a clip, with its sidecar); answers the first rule it breaks, or null.
async function placementCell(kind, mode, stopAt, drive, clip) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-slsk-matrix-'))
  const watch = join(storage, 'watch')
  const offline = join(storage, 'watch-offline')
  const staging = join(storage, 'staging')
  const jobsFile = join(storage, 'soulseek-jobs.json')
  const snapshot = mkdtempSync(join(tmpdir(), 'pt-slsk-matrix-stop-'))
  const rename = fs.renameSync
  const link = fs.linkSync
  const rm = fs.rmSync
  const fsync = fs.fsyncSync
  const full = track(88)
  const legacy = drive === 'legacy'
  const home = legacy && stopAt === 'before the record' ? staging : watch
  try {
    mkdirSync(watch)
    writeFileSync(join(watch, 'library.txt'), 'the library')
    const job = jobFixture(storage, {
      id: 'cell',
      files: { '01 - One.flac': full },
      placing: [
        {
          from: '01 - One.flac',
          to: join('Artist', 'Album', '01 - One.flac'),
          ...(legacy ? {} : { root: resolve(watch) }),
          ...(clip ? { sidecar: CLIP_SIDECAR } : {})
        }
      ]
    })
    writeJobs(storage, [job.entry])

    // The stopping placement. The process stops at `stopAt`: the files stay as they are at that moment.
    let taken = false
    let moved = false
    let recorded = false
    let last = false
    // `edit` makes, in the snapshot, the files of a moment between two calls that the test sees.
    const take = (at, edit) => {
      if (at !== stopAt || taken) return
      taken = true
      cpSync(storage, snapshot, {
        recursive: true,
        filter: (src) => !basename(src).startsWith('soulseek-jobs.json.tmp')
      })
      edit?.((path) => join(snapshot, relative(storage, path)))
    }
    const renaming = (from, to, partDir) => {
      take('before the copy')
      writeFileSync(join(partDir, 'part'), full.subarray(0, 10))
      take('mid-copy')
      rmSync(join(partDir, 'part'))
      renameSync(from, to)
      moved = true
      take('after the move')
    }
    let part
    const copying = (from, to, partDir) => {
      part = join(partDir, 'part')
      moveIntoPlace(from, to, partDir, () => {
        take('mid-copy', (at) => writeFileSync(at(part), full.subarray(0, 10)))
        throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
      })
      moved = true
      take('after the move')
    }
    const move = mode === 'copy' ? copying : renaming
    // The moves of the later starts.
    const later =
      mode === 'copy'
        ? (from, to, partDir) => moveIntoPlace(from, to, partDir, crossDeviceRename)
        : undefined
    if (kind === 'dismissal') renameSync(watch, offline)
    const source = resolve(job.workDir, '01 - One.flac')
    let refusing = { 'source removal fails': 'EACCES', 'source removal keeps failing': 'EBUSY' }[
      stopAt
    ]
    // The note of a move is `into` in a temp folder; the part copy is `part`.
    const inPartDir = (path, name) =>
      basename(String(path)) === name && basename(dirname(String(path))).startsWith('.slsk-part-')
    fs.linkSync = (from, to) => {
      if (from === part) take('after the copy')
      link(from, to)
    }
    fs.rmSync = (path, ...rest) => {
      if (refusing && resolve(String(path)) === source)
        throw Object.assign(new Error(`${refusing}: the source cannot be removed`), {
          code: refusing
        })
      rm(path, ...rest)
      if (path === part) take('after the rename')
      if (mode === 'copy' && path === source) take('after the source removal')
      if (inPartDir(path, 'into')) take('after the note removal')
    }
    fs.fsyncSync = (fd) => {
      fsync(fd)
      if (stopAt !== 'after the fsync' || taken) return
      if (part && existsSync(part) && fs.statSync(part).ino === fs.fstatSync(fd).ino)
        take('after the fsync')
    }
    fs.renameSync = (from, to) => {
      if (basename(String(to)) === MIRRORED_LIST) {
        rename(from, to)
        return take('after the list')
      }
      if (String(to).endsWith('.flac.json')) {
        rename(from, to)
        return take('after the sidecar')
      }
      if (to !== jobsFile) return rename(from, to)
      const entry = JSON.parse(readFileSync(from, 'utf8')).jobs.find((j) => j.id === 'cell')
      const at =
        !recorded && entry?.partDir
          ? 'record'
          : moved && !last && !entry?.placing
            ? 'last save'
            : null
      if (at === 'record') recorded = true
      if (at === 'last save') last = true
      if (at) take(`before the ${at}`)
      rename(from, to)
      if (at) take(`after the ${at}`)
    }
    syncBuiltinESMExports()
    if (kind === 'restart') {
      await plugin(storage, { stagingRoot: watch, move }).stop()
    } else {
      // The start meets no import folder and waits; the drive is back, and the dismissal places.
      const run = plugin(storage, { stagingRoot: watch, move })
      rename(offline, watch)
      run.cancelJob('cell')
      await run.stop()
    }
    // A failed removal stops nothing: the files are as the placement left them.
    take('source removal fails')
    take('source removal keeps failing')
    if (refusing === 'EACCES') refusing = null
    fs.renameSync = rename
    fs.linkSync = link
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    assert.ok(taken, `the placement reached "${stopAt}"`)
    rmSync(storage, { recursive: true, force: true })
    cpSync(snapshot, storage, { recursive: true })

    const down = () => {
      if (drive === 'up') return
      if (drive === 'unreadable') return chmodSync(watch, 0)
      renameSync(watch, offline)
      if (drive === 'empty mount') mkdirSync(watch)
    }
    const back = () => {
      refusing = null
      if (drive === 'up') return
      if (drive === 'unreadable') return chmodSync(watch, 0o755)
      if (drive === 'empty mount') rmdirSync(watch)
      renameSync(offline, watch)
    }
    const files = (dir, out = []) => {
      if (!existsSync(dir)) return out
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name)
        if (e.isDirectory()) files(path, out)
        else out.push(path)
      }
      return out
    }
    const check = (phase, placed) => {
      const locked = drive === 'unreadable' && existsSync(watch) && !readable(watch)
      if (locked) chmodSync(watch, 0o755)
      try {
        const saved = existsSync(jobsFile)
          ? JSON.parse(readFileSync(jobsFile, 'utf8')).jobs.find((j) => j.id === 'cell')
          : undefined
        const disk = existsSync(offline) ? offline : watch
        // I1
        for (const [dir, named] of [
          [disk, watch],
          [staging, staging]
        ])
          for (const name of existsSync(dir) ? readdirSync(dir) : [])
            if (name.startsWith('.slsk-part-'))
              assert.equal(
                saved?.partDir?.dir,
                join(named, name),
                `${phase}: I1 ${name} has its record`
              )
        // I2
        const flacs = (dir) =>
          files(dir).filter((p) => p.endsWith('.flac') && !p.includes('.slsk-part-'))
        assert.deepEqual(
          home === watch ? files(staging) : flacs(disk),
          [],
          `${phase}: I2 nothing outside the plan's import folder`
        )
        if (disk === offline && drive !== 'empty mount')
          assert.equal(existsSync(watch), false, `${phase}: I2 no folder where the drive was`)
        if (disk === offline && drive === 'empty mount')
          assert.deepEqual(readdirSync(watch), [], `${phase}: I2 nothing in the empty mount`)
        // I3
        const copies = flacs(home === watch ? disk : staging)
        const download = join(job.workDir, '01 - One.flac')
        if (!copies.some((p) => sha(readFileSync(p)) === sha(full))) {
          assert.ok(Array.isArray(saved?.placing), `${phase}: I3 the plan stays`)
          assert.ok(
            existsSync(download) && sha(readFileSync(download)) === sha(full),
            `${phase}: I3 the download stays`
          )
        }
        // I4
        if (placed) {
          assert.deepEqual(
            copies.map((p) => [
              p.slice((home === watch ? disk : staging).length + 1),
              sha(readFileSync(p))
            ]),
            [[join('Artist', 'Album', '01 - One.flac'), sha(full)]],
            `${phase}: I4 the track is placed once`
          )
          assert.deepEqual(
            [...files(disk), ...files(staging)].filter(
              (p) => p.includes('.slsk-part-') || basename(p) === 'part'
            ),
            [],
            `${phase}: I4 no part copy is left`
          )
          // The snapshot copies every file, so no file keeps its inode: after a rename, only the plan's identity
          // (`dev:ino`) proves which file at the planned name is the download, and that proof cannot hold across
          // the snapshot. 'a restart that stops after a rename lists the file that it moved' covers that stop; 'a clip whose
          // first placement stops at any step keeps its id and title after a restart' stops after a rename and its sidecar
          // with the inodes kept.
          const album = join(home === watch ? disk : staging, 'Artist', 'Album')
          if (mode === 'copy' || (stopAt !== 'after the move' && stopAt !== 'after the sidecar')) {
            assert.deepEqual(
              existsSync(join(album, MIRRORED_LIST))
                ? JSON.parse(readFileSync(join(album, MIRRORED_LIST), 'utf8'))
                : [],
              ['01 - One.flac'],
              `${phase}: I4 the track is on the list of mirrored files`
            )
            if (clip)
              assert.deepEqual(
                readJson(join(album, '01 - One.flac.json')),
                JSON.parse(CLIP_SIDECAR),
                `${phase}: I4 the clip keeps its id and title`
              )
          }
          assert.equal(saved?.placing, undefined, `${phase}: I4 the plan is done`)
          assert.equal(saved?.partDir, undefined, `${phase}: I4 the temp folder record is done`)
        }
      } finally {
        if (locked) chmodSync(watch, 0)
      }
    }

    down()
    const first = plugin(storage, {
      stagingRoot: drive === 'up' || drive === 'empty mount' ? watch : staging,
      move: later
    })
    if (kind === 'dismissal') first.cancelJob('cell')
    check(`the start with the drive ${drive}`, (drive === 'up' || home === staging) && !refusing)
    if (kind === 'dismissal') {
      back()
      first.cancelJob('cell')
      check('the dismissal once the drive is back', true)
    }
    await first.stop()
    if (kind === 'restart') back()
    await plugin(storage, { stagingRoot: watch, move: later }).stop()
    check('the start once the drive is back', true)
    return null
  } catch (err) {
    return String(err?.message ?? err).split('\n')[0]
  } finally {
    fs.linkSync = link
    fs.renameSync = rename
    fs.rmSync = rm
    fs.fsyncSync = fsync
    syncBuiltinESMExports()
    for (const dir of [watch, offline]) if (existsSync(dir)) chmodSync(dir, 0o755)
    rmSync(storage, { recursive: true, force: true })
    rmSync(snapshot, { recursive: true, force: true })
  }
}

// The JSON in `path`; undefined when it is not there or not JSON.
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function readable(dir) {
  try {
    readdirSync(dir)
    return true
  } catch {
    return false
  }
}

test('a placement that stops at any step keeps the placement rules in every state of the drive', async (t) => {
  const failed = []
  t.diagnostic(
    `${'placement'.padEnd(10)}${'item'.padEnd(7)}${'move'.padEnd(8)}${'stop'.padEnd(26)}${DRIVES.map((d) => d.padEnd(12)).join('')}`
  )
  const rows = ['restart', 'dismissal'].flatMap((kind) =>
    ['track', 'clip'].flatMap((item) =>
      Object.entries(STOPS).flatMap(([mode, stops]) =>
        stops
          .filter((stopAt) => item === 'clip' || stopAt !== 'after the sidecar')
          .map((stopAt) => [kind, item, mode, stopAt])
      )
    )
  )
  for (const [kind, item, mode, stopAt] of rows) {
    const row = []
    for (const drive of DRIVES) {
      const broken = await placementCell(kind, mode, stopAt, drive, item === 'clip')
      row.push((broken ? 'FAIL' : 'pass').padEnd(12))
      if (broken) failed.push(`${kind} / ${item} / ${mode} / ${stopAt} / ${drive}: ${broken}`)
    }
    t.diagnostic(
      `${kind.padEnd(10)}${item.padEnd(7)}${mode.padEnd(8)}${stopAt.padEnd(26)}${row.join('')}`
    )
  }
  assert.deepEqual(failed, [], 'every cell keeps the rules')
})
