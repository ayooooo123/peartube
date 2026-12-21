// A save whose files were placed sat at "Saving" with a full bar for good when its library write never returned: the
// import (src/mirror.js `scanFolder` -> `ingestStream`) awaited node.append() with no limit. A Soulseek job must
// show why within bounded time, must not claim "done" before the track is in the library, and must never download
// the album again (late write, failed write, Retry, wake, or a restart at any point after the files were placed).
// A provider that waits for its import (YouTube) must report a slow write as imported once it lands, not as failed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { ALBUM_PIN, MIRRORED_LIST, formatAlbumDir } from '../src/providers/staging.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(ok, what, ms = 10_000) {
  const end = Date.now() + ms
  while (!(await ok()) && Date.now() < end) await sleep(25)
  assert.ok(await ok(), what)
}

// The next import of `n` files that no write covers: this one import starts one write per file, and each of those
// writes lands in the library. A scan counts only the writes that land within the host's 200 ms limit; on a busy
// machine a write can take longer and land after the scan returns. The user sees the library, so the check waits, by
// a deadline, for the writes this import started. No second import runs: one that skipped a file fails here.
async function nextImportAdds({ mirror, ctl, inLibrary }, what, n = 1, ms = 10_000) {
  const from = ctl.appends.length
  const res = await mirror.run('watch-dir')
  assert.ok(!res.busy, `${what}: the import ran`)
  const ops = ctl.appends.slice(from)
  assert.equal(ops.length, n, `${what}: this import writes it once`)
  assert.ok(
    res.items.every((item) => ops.some((op) => op.sha256 === item.sha256)),
    `${what}: what it counts is what it wrote`
  )
  await until(
    async () => (await Promise.all(ops.map((op) => inLibrary(op.sha256)))).every(Boolean),
    `${what}: its write lands`,
    ms
  )
  return ops
}

const u32le = (n) => {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32LE(n >>> 0, 0)
  return b
}

// A FLAC header with Vorbis comments and filler audio: enough for the tag reader that places the track.
function buildFlac(tags) {
  const enc = (s) => Buffer.from(s, 'utf8')
  const vendor = enc('peartube-slsk-stub')
  const entries = Object.entries(tags).map(([k, v]) => enc(`${k}=${v}`))
  const parts = [u32le(vendor.length), vendor, u32le(entries.length)]
  for (const e of entries) parts.push(u32le(e.length), e)
  const comment = Buffer.concat(parts)
  const len = comment.length
  const header = Buffer.from([0x84, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff])
  const payload = Buffer.alloc(32 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff
  return Buffer.concat([enc('fLaC'), header, comment, payload])
}

// Downloads per album, across every host in a test: a second download of an album is the bug.
const downloads = new Map()

// The addon surface the provider uses. A download of `@@m\Artist\<Album> (<Year>)\<NN> - <Title>.flac` completes
// with those tags, so each album lands in its own folder.
const fakeAddon = () => ({
  Soulseek: class {
    state() {
      return { connected: true, logged_in: true, listen_port: 50300 }
    }

    async login() {
      return { logged_in: true }
    }

    async search() {
      return []
    }

    async browse() {
      return []
    }

    async download(_user, filename, dest, onProgress) {
      const [, album, year, track, title] = filename.match(
        /\\([^\\]+) \((\d{4})\)\\(\d+) - ([^\\]+)\.flac$/
      )
      downloads.set(album, (downloads.get(album) || 0) + 1)
      onProgress({ phase: 'transferring', bytes: 50, total: 100, speed: 5000, queue: null })
      const tags = { TRACKNUMBER: track, TITLE: title, ALBUM: album, ARTIST: 'Artist', DATE: year }
      writeFileSync(dest, buildFlac(tags))
      return { path: dest, size: statSync(dest).size }
    }

    close() {}
  }
})

// The node as the mirror sees it. `mode` for appends — `hold`: waits until the test releases or fails it (or
// never); `fail`: fails after the limit; `slow`: lands after the limit; `pass`: straight through. `holdNextPut()`:
// the next put waits until the test rejects it, as in a process that stops mid-import.
function stallingNode(node) {
  const ctl = { mode: 'pass', held: [], appends: [], nextPut: null }
  const stalling = Object.create(node)
  stalling.append = (op) => {
    ctl.appends.push(op)
    if (ctl.mode === 'pass') return node.append(op)
    if (ctl.mode === 'reject') return Promise.reject(new Error('Vault is locked'))
    if (ctl.mode === 'rejectOnce') {
      ctl.mode = 'pass'
      return Promise.reject(new Error('Vault is locked'))
    }
    if (ctl.mode === 'slow') return sleep(600).then(() => node.append(op))
    const entry = { op }
    ctl.held.push(entry)
    if (ctl.mode === 'fail')
      return sleep(600).then(() => Promise.reject(new Error('Vault is locked')))
    entry.write = new Promise((resolve, reject) => {
      entry.release = resolve
      entry.fail = () => reject(new Error('Vault is locked'))
    }).then(() => node.append(op))
    return entry.write
  }
  stalling.put = (...args) => {
    const gate = ctl.nextPut?.gate
    ctl.nextPut = gate ? { ...ctl.nextPut, gate: null } : ctl.nextPut
    if (!gate) return node.put(...args)
    // A stopped put never reads its stream: close the file it opened.
    return gate.then(
      () => node.put(...args),
      (err) => {
        args[1].destroy()
        throw err
      }
    )
  }
  ctl.holdNextPut = () => {
    let stop = null
    const gate = new Promise((_resolve, reject) => {
      stop = reject
    })
    gate.catch(() => {})
    ctl.nextPut = { gate, stop: () => stop(new Error('the process stopped')) }
  }
  return { stalling, ctl }
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'library-write-stall-'))
  const storage = join(dir, 'storage')
  const watchDir = join(dir, 'import')
  for (const d of [storage, watchDir]) mkdirSync(d, { recursive: true })
  const testnet = await createTestnet(3)
  const node = await createNode({ storage, bootstrap: testnet.bootstrap })
  const hosts = []
  t.after(async () => {
    for (const h of hosts) await h.close()
    await node.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const { stalling, ctl } = stallingNode(node)
  const host = async (opts) => {
    const h = await createMirrorHost({
      node: stalling,
      storage,
      acquirer: null,
      watchDir,
      pollIntervalMs: 0,
      announceTimeoutMs: 200,
      ...opts
    })
    // Each host closes once: by the test, or at the end.
    const close = h.close.bind(h)
    let closing = null
    h.close = () => (closing ||= close())
    hosts.push(h)
    return h
  }
  const inLibrary = async (sha256) => (await node.search(null)).some((e) => e.sha256 === sha256)
  return { node, ctl, host, hosts, storage, watchDir, inLibrary }
}

test(
  'a Soulseek mirror whose library write stalls stays open with its reason and is never downloaded twice',
  { timeout: 180_000 },
  async (t) => {
    const { node, ctl, host, hosts, storage, watchDir, inLibrary } = await setup(t)
    const jobsFile = join(storage, 'soulseek-jobs.json')
    // `crash`: the host stops right after the first file of `crash.album` moved, and `crash.jobs` keeps the job
    // file as it was at that moment, as a killed process leaves it.
    let crash = null
    // `failMoves`: every move stops part way, as when the process is killed during a copy, and leaves a part copy in
    // the temp folder that the plugin gives the move.
    let failMoves = false
    const moveFile = (from, to, partDir) => {
      if (failMoves) {
        writeFileSync(join(partDir, 'part'), readFileSync(from).subarray(0, 100))
        throw new Error('disk is full')
      }
      renameSync(from, to)
      if (!crash || crash.jobs || !to.includes(crash.album)) return
      crash.jobs = readFileSync(jobsFile)
      throw new Error('the process stopped')
    }
    const slsk = () =>
      host({
        slskUser: 'alice',
        slskPass: 'secret',
        soulseekOpts: { persistJobs: true, loadAddon: async () => fakeAddon(), moveFile }
      })
    let mirror = await slsk()
    const start = (album, wait, tracks = ['01 - One']) =>
      mirror.mirrorProvider('soulseek', {
        username: 'bob',
        files: tracks.map((name) => ({
          filename: `@@m\\Artist\\${album} (2001)\\${name}.flac`,
          size: 100
        })),
        wait
      })
    const mirrorAlbum = async (album) => {
      let limit = null
      const res = await Promise.race([
        start(album, true),
        new Promise((resolve) => {
          limit = setTimeout(() => resolve(null), 20_000)
        })
      ]).finally(() => clearTimeout(limit))
      assert.ok(res, 'the mirror never answered: its library write holds it')
      return res.jobId
    }
    const job = (jobId) => mirror.getProviderJob(jobId)
    const files = (album) =>
      readdirSync(watchDir)
        .filter((d) => d.includes(album))
        .flatMap((d) => readdirSync(join(watchDir, d)).filter((f) => f.endsWith('.flac')))

    // 1. The write stalls, then lands.
    ctl.mode = 'hold'
    const first = await mirrorAlbum('First')
    assert.equal(ctl.held.length, 1, 'the import wrote the track once')
    assert.equal(job(first).status, 'announcing', 'not done while the track is not in the library')
    assert.equal(job(first).phase, 'importing')
    assert.match(job(first).error, /took over 1 s/)
    await sleep(1_000)
    assert.equal(
      job(first).status,
      'announcing',
      'still open, still not done, after five times the limit'
    )
    assert.equal(job(first).retryable, undefined, 'a Retry would download the album a second time')
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'a scan while the write runs does not put it again'
    )
    assert.equal(ctl.held.length, 1)
    ctl.held[0].release()
    await until(() => job(first).status === 'done', 'the late write finishes the job')
    assert.equal(job(first).error, null)
    assert.deepEqual(job(first).sha256s, [ctl.held[0].op.sha256])
    assert.ok(await inLibrary(ctl.held[0].op.sha256), 'and the track is in the library')
    assert.equal(
      mirror.retryProviderJob(first).status,
      'done',
      'Retry after the late write does nothing'
    )
    mirror.wakeProviderJobs()
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'the file is recorded: no scan imports it again'
    )

    // 2. The write fails after the limit: the job fails without a Retry that downloads again, and the next import
    // adds the saved file.
    ctl.mode = 'fail'
    const second = await mirrorAlbum('Second')
    await until(() => job(second).status === 'failed', 'a failed late write fails the job')
    assert.match(job(second).error, /not added to the library.*next import tries it again/)
    assert.equal(job(second).retryable, undefined)
    assert.equal(
      mirror.retryProviderJob(second).status,
      'failed',
      'Retry does not download it again'
    )
    mirror.wakeProviderJobs()
    ctl.mode = 'pass'
    await nextImportAdds({ mirror, ctl, inLibrary }, 'the next import adds the saved file')

    // 3. The write never lands before the app closes: after a restart the job says so, offers no Retry that
    // downloads again, and the next import adds the saved file.
    ctl.mode = 'hold'
    const third = await mirrorAlbum('Third')
    assert.equal(job(third).status, 'announcing')
    await mirror.close()
    ctl.mode = 'pass'
    mirror = await slsk()
    assert.equal(job(third).status, 'failed')
    assert.match(job(third).error, /closed before the file reached the library/)
    assert.equal(job(third).retryable, undefined)
    // The reopened host imports on start, so one run may find the folder busy or the file already added.
    const neverLanded = ctl.held.at(-1).op.sha256
    await until(async () => {
      await mirror.run('watch-dir')
      return inLibrary(neverLanded)
    }, 'the next import adds the file whose write never landed')

    // 4. The process stops after the files were moved out of the download folder but before the import wrote
    // anything. The reopened host must not download the album again; the next import adds the placed file.
    ctl.holdNextPut()
    const stopped = ctl.nextPut
    const fourth = (await start('Fourth', false)).job.jobId
    await until(() => job(fourth).phase === 'importing', 'the files are placed and the import runs')
    const before = (await node.search(null)).length
    mirror = await slsk() // The stopped host stays open, as a killed process leaves its files.
    assert.equal(job(fourth).status, 'failed')
    assert.match(job(fourth).error, /closed before the file reached the library/)
    assert.equal(job(fourth).retryable, undefined)
    assert.equal(mirror.retryProviderJob(fourth).status, 'failed')
    mirror.wakeProviderJobs()
    await until(async () => {
      await mirror.run('watch-dir')
      return (await node.search(null)).length === before + 1
    }, 'the next import adds the placed file')
    await sleep(500)
    assert.equal(downloads.get('Fourth'), 1, 'the album was not downloaded again')
    assert.deepEqual(files('Fourth'), ['01 - One.flac'], 'and no second copy was placed')
    stopped.stop()
    await hosts[hosts.length - 2].close()
    const inLibraryCount = async () => (await node.search(null)).length

    // 5. The write fails at once, before the limit: the job fails with the reason, not "done" without the track.
    ctl.mode = 'reject'
    const beforeFifth = await inLibraryCount()
    const fifth = (await start('Fifth', false)).job.jobId
    await until(() => job(fifth).status === 'failed', 'a write that fails at once fails the job')
    assert.match(
      job(fifth).error,
      /^The track was not added to the library: Vault is locked\..*next import tries it again/
    )
    assert.equal(job(fifth).retryable, undefined)
    assert.equal(
      mirror.retryProviderJob(fifth).status,
      'failed',
      'Retry does not download it again'
    )
    mirror.wakeProviderJobs()
    ctl.mode = 'pass'
    await until(async () => {
      await mirror.run('watch-dir')
      return (await inLibraryCount()) === beforeFifth + 1
    }, 'the next import adds the refused track')

    // 6. One track of two is refused: the album job fails and says how many are missing.
    ctl.mode = 'rejectOnce'
    const beforeSixth = await inLibraryCount()
    const sixth = (await start('Sixth', false, ['01 - One', '02 - Two'])).job.jobId
    await until(() => job(sixth).status === 'failed', 'one refused track of two fails the job')
    assert.match(
      job(sixth).error,
      /^1 of 2 tracks were not added to the library: Vault is locked\./
    )
    assert.equal(await inLibraryCount(), beforeSixth + 1, 'the other track is in the library')
    assert.equal(mirror.retryProviderJob(sixth).status, 'failed')
    mirror.wakeProviderJobs()
    await until(async () => {
      await mirror.run('watch-dir')
      return (await inLibraryCount()) === beforeSixth + 2
    }, 'the next import adds the refused track')
    await sleep(300)
    assert.equal(downloads.get('Sixth'), 2, 'each track was downloaded once')
    assert.deepEqual(files('Sixth').sort(), ['01 - One.flac', '02 - Two.flac'])
    assert.equal(downloads.get('Fifth'), 1)
    assert.equal(files('Fifth').length, 1)

    // 7. The process stops between two moves, before any later save. The restart finishes the moves, does not
    // download the album again, and the next import adds both tracks.
    crash = { album: 'Seventh' }
    const seventh = (await start('Seventh', false, ['01 - One', '02 - Two'])).job.jobId
    await until(() => job(seventh).status === 'failed', 'the process stopped after the first move')
    assert.ok(crash.jobs)
    assert.equal(files('Seventh').length, 1, 'one track moved, one still in the download folder')
    await mirror.close()
    writeFileSync(jobsFile, crash.jobs)
    crash = null
    const beforeSeventh = await inLibraryCount()
    mirror = await slsk()
    assert.equal(job(seventh).status, 'failed')
    assert.match(job(seventh).error, /closed before the file reached the library/)
    assert.equal(job(seventh).retryable, undefined)
    assert.deepEqual(
      files('Seventh').sort(),
      ['01 - One.flac', '02 - Two.flac'],
      'the restart moved the rest'
    )
    assert.equal(mirror.retryProviderJob(seventh).status, 'failed')
    mirror.wakeProviderJobs()
    await until(async () => {
      await mirror.run('watch-dir')
      return (await inLibraryCount()) === beforeSeventh + 2
    }, 'the next import adds both tracks')
    await sleep(500)
    assert.equal(downloads.get('Seventh'), 2, 'each track was downloaded once')
    assert.deepEqual(files('Seventh').sort(), ['01 - One.flac', '02 - Two.flac'], 'and placed once')

    // 8. As 7, but the restart cannot move the rest (a copy stops part way). The download folder and the plan stay;
    // the part copy is not imported; the next restart moves the full file, and nothing is downloaded again.
    crash = { album: 'Eighth' }
    const eighth = (await start('Eighth', false, ['01 - One', '02 - Two'])).job.jobId
    await until(() => job(eighth).status === 'failed', 'the process stopped after the first move')
    await mirror.close()
    writeFileSync(jobsFile, crash.jobs)
    crash = null
    const workDir = join(storage, `.slsk-job-${eighth}`)
    const [left] = readdirSync(workDir)
    const fullSize = statSync(join(workDir, left)).size
    const beforeEighth = await inLibraryCount()
    failMoves = true
    mirror = await slsk()
    failMoves = false
    assert.equal(job(eighth).status, 'failed')
    assert.match(
      job(eighth).error,
      /Moving the saved files into the import folder failed: disk is full/
    )
    assert.equal(job(eighth).retryable, true, 'a Retry finishes the moves and downloads nothing')
    assert.deepEqual(readdirSync(workDir), [left], 'the only full copy is kept')
    assert.equal(files('Eighth').length, 1, 'the part copy is not imported')
    await until(async () => {
      await mirror.run('watch-dir')
      return (await inLibraryCount()) === beforeEighth + 1
    }, 'the next import adds the track that was moved')
    await mirror.close()
    mirror = await slsk()
    assert.match(job(eighth).error, /closed before the file reached the library/)
    assert.deepEqual(
      files('Eighth').sort(),
      ['01 - One.flac', '02 - Two.flac'],
      'the next restart moved it'
    )
    const moved = readdirSync(watchDir).find((d) => d.includes('Eighth'))
    assert.deepEqual(
      readdirSync(watchDir).filter((n) => n.startsWith('.slsk-part-')),
      [],
      'the temp folder with the part copy was removed'
    )
    assert.equal(
      statSync(join(watchDir, moved, left)).size,
      fullSize,
      'the full file, not a part copy'
    )
    await until(async () => {
      await mirror.run('watch-dir')
      return (await inLibraryCount()) === beforeEighth + 2
    }, 'the next import adds it')
    await sleep(300)
    assert.equal(downloads.get('Eighth'), 2, 'each track was downloaded once')

    for (const album of ['First', 'Second', 'Third']) {
      assert.equal(downloads.get(album), 1, `${album} was downloaded once`)
      assert.equal(files(album).length, 1, `${album} was placed once`)
    }
  }
)

// A Soulseek album whose import stopped at a close after its first track was saved as done with that track alone,
// and the restart showed it as done: the second track was not in the library, and no job said so.
test(
  'a Soulseek album whose import stops at a close after its first track is not done, and the restart says so',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir, inLibrary } = await setup(t)
    const slsk = () =>
      host({
        slskUser: 'alice',
        slskPass: 'secret',
        soulseekOpts: { persistJobs: true, loadAddon: async () => fakeAddon() }
      })
    // The save's answer, or the error it ends with.
    const save = (mirror, album) =>
      within(
        mirror
          .mirrorProvider('soulseek', {
            username: 'bob',
            files: ['01 - One', '02 - Two'].map((name) => ({
              filename: `@@m\\Artist\\${album} (2001)\\${name}.flac`,
              size: 100
            })),
            wait: true
          })
          .catch((err) => err),
        20_000
      )
    const files = (album) =>
      readdirSync(watchDir)
        .filter((d) => d.includes(album))
        .flatMap((d) => readdirSync(join(watchDir, d)).filter((f) => f.endsWith('.flac')))
    let mirror = await slsk()

    // Control: with no close, the album is done with both tracks.
    const whole = await save(mirror, 'Whole')
    assert.ok(whole?.jobId, 'the save answered')
    const done = mirror.getProviderJob(whole.jobId)
    assert.equal(done.status, 'done')
    assert.equal(ctl.appends.length, 2)
    assert.deepEqual([...done.sha256s].sort(), ctl.appends.map((op) => op.sha256).sort())

    // Another album's file with the name of the second track: the same import writes it first, and it is not this
    // save's.
    const other = join(watchDir, 'Artist - Aaa (2001)', '02 - Two.flac')
    mkdirSync(dirname(other), { recursive: true })
    writeFileSync(
      other,
      buildFlac({ TRACKNUMBER: '2', TITLE: 'Other', ALBUM: 'Aaa', ARTIST: 'Artist', DATE: '2001' })
    )
    const otherSha = digest(readFileSync(other))

    // The host closes while the first track's write runs; that write lands, and the import stops before the second.
    ctl.mode = 'hold'
    const halted = save(mirror, 'Halt')
    let own = null
    await until(() => {
      for (const e of ctl.held)
        if (e.op.sha256 === otherSha) e.release()
        else own = e
      return own
    }, 'the first track write started')
    const closing = mirror.close()
    own.release()
    await closing
    assert.ok(await halted, 'the save ended')
    assert.ok(await inLibrary(otherSha), 'the other file landed in the same import')
    assert.equal(ctl.appends.length, 4, 'the import stopped before the second track')
    const entry = JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8')).jobs.find(
      (j) => j.items.some((it) => it.filename.includes('Halt'))
    )
    assert.notEqual(entry?.status, 'done', 'the saved job is not done')

    // After the restart, the job says the album did not reach the library, offers no Retry that downloads again,
    // and both saved files stay; the next import adds the second track once.
    ctl.mode = 'pass'
    mirror = await slsk()
    const job = mirror.getProviderJob(entry.id)
    assert.equal(job.status, 'failed')
    assert.match(job.error, /closed before the file reached the library/)
    assert.equal(job.retryable, undefined)
    assert.equal(files('Halt').length, 2)
    // Each track's sha256 from its saved file, by name.
    const halt = readdirSync(watchDir).find((d) => d.includes('Halt'))
    const savedSha = (name) => digest(readFileSync(join(watchDir, halt, name)))
    const [one, two] = [savedSha('01 - One.flac'), savedSha('02 - Two.flac')]
    assert.equal(own.op.sha256, one, 'the write that landed at the close was the first track')
    assert.ok(await inLibrary(one))
    // The reopened host imports on start, so one run may find the folder busy or the track already added.
    await until(async () => {
      await mirror.run('watch-dir')
      return inLibrary(two)
    }, 'the next import adds the second track')
    assert.equal(ctl.appends.length, 5)
    assert.equal(ctl.appends[4].sha256, two, 'the one write after the restart is the second track')
    assert.equal((await mirror.run('watch-dir')).ingested, 0, 'and adds it once')
    assert.equal(files('Halt').length, 2)
  }
)

test(
  'a YouTube save whose library write is slow is imported once the write lands, not reported as failed',
  {
    timeout: 120_000
  },
  async (t) => {
    const { ctl, host, inLibrary } = await setup(t)
    const mirror = await host({
      youtube: {
        info: async () => ({ entries: [] }),
        download: async (url, outDir) => {
          const path = join(outDir, 'audio.m4a')
          writeFileSync(
            path,
            Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.from(url)])
          )
          return { path, size: null }
        }
      }
    })
    ctl.mode = 'slow'
    const ok = await mirror.mirrorProvider('youtube', {
      artist: 'Slow',
      album: 'Write',
      tracks: [{ videoId: 'aaaaaaaaaa1', title: 'One' }],
      wait: true
    })
    assert.equal(ok.files, 1)
    assert.equal(ok.ingested, 1, 'the slow write counts as imported')
    assert.deepEqual(ok.skipped, [])
    const done = mirror.getProviderJob(ok.jobId)
    assert.equal(done.status, 'done')
    assert.equal(done.note ?? null, null, 'no track is reported as not saved')
    assert.equal(done.sha256s.length, 1)
    assert.ok(await inLibrary(done.sha256s[0]))
    assert.equal(ctl.appends.length, 1, 'written once')
    ctl.mode = 'pass'
    assert.equal(
      (await mirror.run('watch-dir')).ingested,
      0,
      'and recorded: no scan imports it again'
    )
  }
)

// A YouTube host whose downloads are synthetic M4A files that hold the URL. `opts` go to the host. `at`: the mtime
// (seconds) of each download, or null for the time of the write.
const youtubeHost = (host, opts, at = null) =>
  host({
    ...opts,
    youtube: {
      info: async () => ({ entries: [] }),
      download: async (url, outDir) => {
        const path = join(outDir, 'audio.m4a')
        writeFileSync(
          path,
          Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.from(url)])
        )
        if (at) utimesSync(path, at, at)
        return { path, size: null }
      }
    }
  })
// The media files that the saves of `album` placed in `watchDir`.
const mediaIn = (watchDir, album) =>
  readdirSync(watchDir)
    .filter((d) => d.startsWith(`Late - ${album}`))
    .flatMap((d) => readdirSync(join(watchDir, d)).filter((f) => f.endsWith('.m4a')))
// The answer of a save that waits, or `{ error }` when it rejects.
const saveWait = (mirror, name, payload) =>
  mirror.mirrorProvider(name, { ...payload, wait: true }).then(
    (res) => res,
    (err) => ({ error: String(err?.message || err) })
  )
// The save's answer, or `{ error }` when it rejects, so a wrong answer fails an assertion.
const saveOne = (mirror, album, videoId) =>
  mirror
    .mirrorProvider('youtube', {
      artist: 'Held',
      album,
      tracks: [{ videoId, title: album }],
      wait: true
    })
    .then(
      (res) => res,
      (err) => ({ error: String(err?.message || err) })
    )
// `promise`, or false when it has not settled within `ms`.
const within = (promise, ms) => {
  let limit = null
  return Promise.race([
    promise,
    new Promise((resolve) => {
      limit = setTimeout(() => resolve(false), ms)
    })
  ]).finally(() => clearTimeout(limit))
}

// The import waited for every late library write with no limit. One write that never landed held its YouTube save,
// every save queued behind it (they run one at a time), and the stop of the host.
test(
  'a YouTube save whose library write never lands ends after its wait, and the write is recorded once when it lands',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, inLibrary } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 })
    try {
      ctl.mode = 'hold'
      const held = await within(saveOne(mirror, 'First', 'aaaaaaaaaa1'), 20_000)
      assert.ok(held, 'the save answered while its library write still runs')
      assert.equal(held.files, 1)
      assert.equal(held.ingested, 0, 'the write has not landed')
      assert.equal(held.pending, 1)
      const job = () => mirror.getProviderJob(held.jobId)
      assert.deepEqual([job().status, job().phase], ['announcing', 'importing'], 'not done yet')
      assert.match(job().note, /1 of 1 tracks are still being added to the library/)
      assert.deepEqual(job().sha256s, [])
      assert.equal(ctl.held.length, 1)

      ctl.mode = 'pass'
      const next = await within(saveOne(mirror, 'Second', 'aaaaaaaaaa2'), 20_000)
      assert.ok(next, 'the next save ran')
      // Its write can run past the save's wait on a busy machine: the job is done once it lands.
      const nextJob = () => mirror.getProviderJob(next.jobId)
      await until(() => nextJob().status === 'done', 'the next save is done once its write lands')
      assert.equal(nextJob().sha256s.length, 1)
      assert.ok(await inLibrary(nextJob().sha256s[0]))
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'no scan puts the held file again')
      assert.equal(ctl.appends.length, 2, 'one write per track')

      ctl.held[0].release()
      await ctl.held[0].write
      await until(async () => inLibrary(ctl.held[0].op.sha256), 'the held write lands')
      await until(() => job().status === 'done', 'the job is done once its write lands')
      assert.deepEqual(job().sha256s, [ctl.held[0].op.sha256])
      assert.equal(job().note, undefined, 'no track is reported as pending or not saved')
      await sleep(200)
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'the ledger records the late write')
      assert.equal(ctl.appends.length, 2, 'still one write per track')
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

// Saves of `n` tracks for each provider that ends its save with `finishSave`. Each URL is new for each album.
const lateSaves = {
  youtube: (album, n, seed) => ({
    artist: 'Late',
    album,
    tracks: Array.from({ length: n }, (_, i) => ({
      videoId: `${seed.repeat(10)}${i + 1}`,
      title: `Track ${i + 1}`
    }))
  }),
  soundcloud: (album, n) => ({
    artist: 'Late',
    album,
    tracks: Array.from({ length: n }, (_, i) => ({
      url: `https://soundcloud.com/late/${encodeURIComponent(album)}-${i + 1}`,
      title: `Track ${i + 1}`
    }))
  }),
  rumble: (album, n) => ({
    audio: true,
    artist: 'Late',
    album,
    tracks: Array.from({ length: n }, (_, i) => ({
      url: `https://rumble.com/v${encodeURIComponent(album)}-${i + 1}.html`,
      title: `Track ${i + 1}`
    }))
  })
}

// A save whose writes ran past its wait showed "done" at once, with no sha for those files, and never changed again.
test(
  'each provider shows a late library write as pending until it settles, and keeps the file of a write that fails',
  { timeout: 180_000 },
  async (t) => {
    const { ctl, host, inLibrary, watchDir } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 })
    const media = (album) => mediaIn(watchDir, album)
    const save = (name, payload) => within(saveWait(mirror, name, payload), 20_000)
    try {
      for (const [name, payload] of Object.entries(lateSaves)) {
        // One write lands late, one fails late.
        const album = `Split ${name}`
        ctl.mode = 'hold'
        const from = ctl.held.length
        const before = ctl.appends.length
        const res = await save(name, payload(album, 2, 'b'))
        assert.ok(res, `${name}: the save answered while its writes still run`)
        assert.deepEqual([res.error, res.files, res.ingested, res.pending], [undefined, 2, 0, 2])
        const job = () => mirror.getProviderJob(res.jobId)
        assert.deepEqual(
          [job().status, job().phase, job().sha256s],
          ['announcing', 'importing', []],
          `${name}: not done while its writes run`
        )
        assert.match(job().note, /2 of 2 \w+ are still being added to the library/)
        const [lands, fails] = ctl.held.slice(from)
        assert.ok(lands && fails, `${name}: both writes are held`)
        lands.release()
        await until(() => job().sha256s.length === 1, `${name}: the write that landed counts`)
        assert.equal(job().status, 'announcing', `${name}: one write still runs`)
        assert.match(job().note, /1 of 2 \w+ are still being added to the library/)
        ctl.mode = 'pass'
        fails.fail()
        await until(() => job().status === 'done', `${name}: done once each write settled`)
        assert.deepEqual(job().sha256s, [lands.op.sha256])
        assert.ok(await inLibrary(lands.op.sha256))
        assert.equal(job().skipped.length, 1)
        assert.match(job().skipped[0].error, /Adding to the library failed/)
        assert.match(job().note, /1 of 2 \w+ not saved/)
        assert.doesNotMatch(job().note, /still being added/)
        assert.equal(media(album).length, 2, `${name}: both files stay`)
        assert.equal(ctl.appends.length - before, 2, `${name}: one write per file`)
        await nextImportAdds({ mirror, ctl, inLibrary }, `${name}: the next import adds it`)
        assert.equal((await mirror.run('watch-dir')).ingested, 0, `${name}: once`)
        assert.equal(ctl.appends.length - before, 3, `${name}: no second write of the landed file`)

        // The only write fails late: the job fails, and the file stays for the next import.
        const gone = `Gone ${name}`
        ctl.mode = 'hold'
        const one = await save(name, payload(gone, 1, 'c'))
        assert.ok(one, `${name}: the second save answered`)
        assert.deepEqual([one.error, one.pending], [undefined, 1])
        ctl.mode = 'pass'
        ctl.held.at(-1).fail()
        const failed = () => mirror.getProviderJob(one.jobId)
        await until(
          () => failed().status === 'failed',
          `${name}: a save with no file imported fails`
        )
        assert.match(failed().error, /could not import the saved .*Adding to the library failed/)
        assert.equal(media(gone).length, 1, `${name}: its file stays`)
        await nextImportAdds({ mirror, ctl, inLibrary }, `${name}: the next import adds it`)
      }
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

// The check of "the next import adds it" fails when that import skipped the file or the write it started failed,
// though a later import adds the file: it never runs a second import.
test(
  'the next-import check fails when that import skips the file or its write fails',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, watchDir, inLibrary } = await setup(t)
    const mirror = await host({})
    const check = { mirror, ctl, inLibrary }
    writeFileSync(
      join(watchDir, 'Drop.m4a'),
      Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.from('drop')])
    )
    // The import cannot read the file into the library, so it starts no write.
    ctl.holdNextPut()
    ctl.nextPut.stop()
    await assert.rejects(nextImportAdds(check, 'skipped'), /skipped: this import writes it once/)
    // The import starts the write, and the write fails.
    ctl.mode = 'rejectOnce'
    await assert.rejects(nextImportAdds(check, 'failed', 1, 1_000), /failed: its write lands/)
    // The import after them adds the file.
    const [op] = await nextImportAdds(check, 'added')
    assert.equal(ctl.appends.length, 2, 'two writes started: the failed one and this one')
    assert.ok(await inLibrary(op.sha256))
  }
)

// The import stops at a close before the second of two tracks. The save counted that track as imported: its count was
// the placed files less the refused ones. `settle(entry)` ends the held first write once the close has begun.
async function stopDuringFirstWrite(t, settle) {
  const { ctl, host, watchDir } = await setup(t)
  // Longer than the test takes to settle the write: the close waits for it, not for this limit.
  const mirror = await youtubeHost(host, { announceTimeoutMs: 5_000 })
  try {
    ctl.mode = 'hold'
    const queued = await mirror.mirrorProvider('youtube', lateSaves.youtube('Stop', 2, 'd'))
    await until(() => ctl.held.length === 1, 'the first write started')
    const closing = mirror.close().then(
      () => true,
      (err) => ({ error: String(err?.message || err) })
    )
    settle(ctl.held[0])
    assert.equal(await within(closing, 10_000), true, 'the host stopped')
    assert.equal(ctl.appends.length, 1, 'the import stopped before the second track')
    assert.equal(mediaIn(watchDir, 'Stop').length, 2, 'both files stay')
    return { job: mirror.getProviderJob(queued.job.jobId), held: ctl.held[0] }
  } finally {
    for (const e of ctl.held) e.release?.()
  }
}

test(
  'a save whose first write fails at a close does not count its second track, which the import never reached',
  { timeout: 120_000 },
  async (t) => {
    const { job } = await stopDuringFirstWrite(t, (entry) => entry.fail())
    assert.notEqual(job.status, 'done', `no track was imported: ${JSON.stringify(job)}`)
    assert.deepEqual(job.sha256s ?? [], [])
  }
)

test(
  'a save whose first write lands at a close counts only that track, and names the track the import never reached',
  { timeout: 120_000 },
  async (t) => {
    const { job, held } = await stopDuringFirstWrite(t, (entry) => entry.release())
    assert.equal(job.status, 'done')
    assert.deepEqual(job.sha256s, [held.op.sha256])
    assert.match(job.note ?? '', /1 of 2 tracks not saved/)
    assert.deepEqual(
      job.skipped.map((s) => [s.title, s.error]),
      [['Track 2', 'Not imported: The import did not add this file. The next import adds it.']]
    )
  }
)

// A file that the ledger already records, as it now is, is not imported again: the save counts it with the
// sha256 of the import that recorded it.
test(
  'a placed file that the ledger already records counts as imported, with its recorded sha256',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage } = await setup(t)
    const at = 1_700_000_000
    const url = 'https://www.youtube.com/watch?v=eeeeeeeeee1'
    const recorded = 'e'.repeat(64)
    writeFileSync(
      join(storage, 'mirror-watch.json'),
      JSON.stringify({
        'Late - Known [YouTube]/01 - Track 1.m4a': {
          size: 12 + Buffer.byteLength(url),
          mtimeMs: at * 1000,
          id: 'recorded',
          sha256: recorded
        }
      })
    )
    const mirror = await youtubeHost(host, {}, at)
    const res = await within(
      saveWait(mirror, 'youtube', lateSaves.youtube('Known', 1, 'e')),
      20_000
    )
    assert.ok(res, 'the save answered')
    assert.deepEqual(
      [res.error, res.files, res.ingested],
      [undefined, 1, 0],
      'nothing new to write'
    )
    assert.equal(ctl.appends.length, 0)
    const job = mirror.getProviderJob(res.jobId)
    assert.deepEqual([job.status, job.sha256s, job.note], ['done', [recorded], undefined])
  }
)

// A scan skips a file whose write still runs as it skips a file the ledger records. Only the ledger shows an import:
// a save whose file a held write covers counted it as imported.
test(
  'a placed file that a held write still covers is not counted as imported, and is written once after that write fails',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir, inLibrary } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 })
    try {
      ctl.mode = 'hold'
      const first = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Reuse', 1, 'f')),
        20_000
      )
      assert.ok(first, 'the first save answered while its write runs')
      assert.deepEqual([first.error, first.pending], [undefined, 1])
      // The held file moves out of the folder, so the next save of the album places its file under the same name.
      const name = join(watchDir, 'Late - Reuse [YouTube]', '01 - Track 1.m4a')
      const moved = join(storage, 'moved.m4a')
      renameSync(name, moved)
      ctl.mode = 'pass'
      const second = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Reuse', 1, 'g')),
        20_000
      )
      assert.ok(second, 'the second save answered')
      assert.match(
        second.error ?? '',
        /could not import the saved tracks: The import did not add this file/
      )
      assert.equal(
        (await mirror.run('watch-dir')).ingested,
        0,
        'no scan writes a file a held write covers'
      )
      assert.equal(ctl.appends.length, 1, 'only the held write')

      ctl.held[0].fail()
      const job = () => mirror.getProviderJob(first.jobId)
      await until(() => job().status === 'failed', 'the first save fails once its write fails')
      assert.deepEqual(job().sha256s, [])
      await nextImportAdds({ mirror, ctl, inLibrary }, 'the next import adds the placed file')
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'once')
      assert.equal(ctl.appends.length, 2, 'one write per file')
      assert.ok(existsSync(name) && existsSync(moved), 'both files stay')
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

// The import ledger, or `{}` before its first record.
const ledgerOf = (storage) => {
  const path = join(storage, 'mirror-watch.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
}

// The ledger records a late write only after the import reads the file back, and the save sees the write settle only
// after that. A save that heard of the write as soon as it landed answered before the ledger was up to date.
test(
  'a write that lands late within the wait settles for the save only once the ledger records its unchanged file',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 20_000 })
    const read = fs.read
    t.after(() => {
      fs.read = read
    })
    try {
      ctl.mode = 'hold'
      const answer = within(saveWait(mirror, 'youtube', lateSaves.youtube('Wait', 1, 'k')), 30_000)
      await until(() => ctl.held.length === 1, 'the write started')
      const rel = 'Late - Wait [YouTube]/01 - Track 1.m4a'
      const { ino } = statSync(join(watchDir, rel))
      // File streams read through `fs.read`: each read of the file waits at the gate, so the check that reads the file
      // back holds until the test opens it.
      let open = null
      const gate = new Promise((resolve) => {
        open = resolve
      })
      let paused = false
      fs.read = function (fd, ...args) {
        if (fs.fstatSync(fd).ino !== ino) return read.call(this, fd, ...args)
        paused = true
        gate.then(() => read.call(this, fd, ...args))
      }
      await sleep(400)
      ctl.held[0].release()
      await until(() => paused, 'the check reads the file back')
      assert.equal(await within(answer, 1_000), false, 'the save waits for the check')
      assert.equal(ledgerOf(storage)[rel], undefined, 'not recorded yet')
      open()
      const res = await answer
      fs.read = read
      assert.ok(res, 'the save answered')
      assert.deepEqual([res.error, res.ingested, res.pending], [undefined, 1, 0])
      const { sha256 } = ctl.held[0].op
      const job = mirror.getProviderJob(res.jobId)
      assert.deepEqual([job.status, job.sha256s, job.note], ['done', [sha256], undefined])
      assert.equal(ledgerOf(storage)[rel]?.sha256, sha256)
    } finally {
      fs.read = read
      for (const e of ctl.held) e.release?.()
    }
  }
)

// A write that landed while the save waited counted only through the ledger: when the check could not read the file
// back, the save called the file not imported, though a write that landed after the wait counted.
test(
  'a write that lands before or after the wait counts with its sha256 when the ledger cannot record it',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 3_000 })
    const real = { openSync: fs.openSync, fstatSync: fs.fstatSync }
    const restore = () => {
      Object.assign(fs, real)
      syncBuiltinESMExports()
    }
    t.after(restore)
    // Mocked: a file goes in `failing` once its write began, and the stat of its next open fails, so the check cannot
    // read it back. The scan reads the tags before the write, so only the check meets it.
    const failing = new Set()
    const checks = new Set()
    fs.openSync = (path, flags, ...rest) => {
      const fd = real.openSync(path, flags, ...rest)
      if (failing.delete(path)) checks.add(fd)
      return fd
    }
    fs.fstatSync = (fd, ...rest) => {
      if (!checks.delete(fd)) return real.fstatSync(fd, ...rest)
      throw Object.assign(new Error('EIO: mocked stat failure'), { code: 'EIO' })
    }
    syncBuiltinESMExports()
    const rel = (album) => `Late - ${album} [YouTube]/01 - Track 1.m4a`
    try {
      ctl.mode = 'hold'
      // Before the wait ends.
      const answer = within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Inside', 1, 'p')),
        20_000
      )
      await until(() => ctl.held.length === 1, 'the first write started')
      failing.add(join(watchDir, rel('Inside')))
      await sleep(400)
      ctl.held[0].release()
      const inside = await answer
      assert.ok(inside, 'the first save answered')
      assert.deepEqual([inside.error, inside.ingested, inside.pending], [undefined, 1, 0])
      const first = mirror.getProviderJob(inside.jobId)
      assert.deepEqual(
        [first.status, first.sha256s, first.note],
        ['done', [ctl.held[0].op.sha256], undefined]
      )
      assert.deepEqual([failing.size, checks.size], [0, 0], 'the check met the failing stat')
      assert.equal(
        ledgerOf(storage)[rel('Inside')],
        undefined,
        'the ledger holds only what an import read back'
      )

      // After the wait ends. Another album's file of the same name lands in the same import, and is not this save's.
      const other = join(watchDir, rel('Aaa'))
      mkdirSync(dirname(other), { recursive: true })
      writeFileSync(
        other,
        Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.from('other')])
      )
      const otherSha = createHash('sha256').update(readFileSync(other)).digest('hex')
      // The import scans the whole folder: the other file and the first one (which the ledger does not record) are
      // written again in it, and land at once. The test knows each held write by the sha256 of its file.
      const afterName = join(watchDir, rel('After'))
      const afterSha = () =>
        existsSync(afterName) && createHash('sha256').update(readFileSync(afterName)).digest('hex')
      const released = new Set([ctl.held[0]])
      let own = null
      const later = within(saveWait(mirror, 'youtube', lateSaves.youtube('After', 1, 'q')), 20_000)
      await until(() => {
        for (const e of ctl.held)
          if (e.op.sha256 === afterSha()) own = e
          else if (!released.has(e)) {
            released.add(e)
            e.release()
          }
        return own
      }, 'the second write started')
      failing.add(afterName)
      const after = await later
      for (const e of ctl.held) if (e !== own && !released.has(e)) e.release()
      assert.ok(after, 'the second save answered while its write runs')
      assert.deepEqual([after.error, after.pending], [undefined, 1])
      assert.ok(
        ctl.held.some((e) => e.op.sha256 === otherSha),
        'the other file was written in this import'
      )
      assert.deepEqual(mirror.getProviderJob(after.jobId).sha256s, [], 'not the other file')
      own.release()
      const second = () => mirror.getProviderJob(after.jobId)
      await until(() => second().status === 'done', 'the second save is done once its write lands')
      assert.deepEqual(second().sha256s, [own.op.sha256])

      assert.deepEqual([failing.size, checks.size], [0, 0], 'the check met the failing stat')
      const ledger = ledgerOf(storage)
      assert.equal(
        ledger[rel('After')],
        undefined,
        'the ledger holds only what an import read back'
      )
      assert.equal(ledger[rel('Aaa')]?.sha256, otherSha)
    } finally {
      restore()
      for (const e of ctl.held) e.release?.()
    }
  }
)

// A write that lands after its file was replaced under the same name, size and mtime recorded the replacement as
// imported, so no scan ever added it.
test(
  'a late write that lands after its file was replaced records only an unchanged file, and the next import adds the replacement once',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir, inLibrary } = await setup(t)
    const at = 1_700_000_000
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 }, at)
    try {
      // Control: a late write that lands on its unchanged file is recorded, so no scan writes it again.
      ctl.mode = 'hold'
      const kept = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Kept', 1, 'h')),
        20_000
      )
      assert.ok(kept, 'the control save answered')
      assert.deepEqual([kept.error, kept.pending], [undefined, 1])
      ctl.held[0].release()
      await until(
        () =>
          ledgerOf(storage)['Late - Kept [YouTube]/01 - Track 1.m4a']?.sha256 ===
          ctl.held[0].op.sha256,
        'the ledger records the unchanged file'
      )
      assert.equal(mirror.getProviderJob(kept.jobId).status, 'done')
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'no second write of the control')

      const first = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Swap', 1, 'i')),
        20_000
      )
      assert.ok(first, 'the first save answered while its write runs')
      assert.deepEqual([first.error, first.pending], [undefined, 1])
      const name = join(watchDir, 'Late - Swap [YouTube]', '01 - Track 1.m4a')
      const original = join(storage, 'original.m4a')
      renameSync(name, original)
      ctl.mode = 'pass'
      const second = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Swap', 1, 'j')),
        20_000
      )
      assert.ok(second, 'the second save answered')
      assert.match(second.error ?? '', /The import did not add this file/, 'a held write covers it')
      const [a, b] = [statSync(original), statSync(name)]
      assert.deepEqual([b.size, b.mtimeMs], [a.size, a.mtimeMs], 'the same size and mtime')
      assert.notEqual(sha(name), sha(original), 'other bytes')

      const landed = ctl.held[1]
      landed.release()
      const job = () => mirror.getProviderJob(first.jobId)
      await until(() => job().status === 'done', 'the first save is done once its write lands')
      assert.equal(landed.op.sha256, sha(original))
      assert.deepEqual(job().sha256s, [landed.op.sha256])
      await nextImportAdds({ mirror, ctl, inLibrary }, 'the next import adds the replacement')
      assert.ok(await inLibrary(sha(name)), 'the replacement is in the library')
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'once')
      assert.equal(ctl.appends.length, 3, 'one write per file')
      assert.ok(existsSync(name) && existsSync(original), 'both files stay')
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

// A file whose mtime alone changed while its write ran was recorded with the old mtime, so the next scan wrote the
// same bytes again.
test(
  'a late write whose file got a new mtime but kept its bytes is recorded as the file is now, and written once',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir } = await setup(t)
    const at = 1_700_000_000
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 }, at)
    try {
      ctl.mode = 'hold'
      const res = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('Touch', 1, 'l')),
        20_000
      )
      assert.ok(res, 'the save answered while its write runs')
      assert.deepEqual([res.error, res.pending], [undefined, 1])
      const rel = 'Late - Touch [YouTube]/01 - Track 1.m4a'
      const name = join(watchDir, rel)
      const bytes = sha(name)
      utimesSync(name, at + 60, at + 60)
      ctl.mode = 'pass'
      ctl.held[0].release()
      const job = () => mirror.getProviderJob(res.jobId)
      await until(() => job().status === 'done', 'the save is done once its write lands')
      assert.deepEqual(job().sha256s, [ctl.held[0].op.sha256])
      assert.equal(ctl.held[0].op.sha256, bytes)
      await until(() => ledgerOf(storage)[rel]?.sha256 === bytes, 'the ledger records the file')
      assert.equal(ledgerOf(storage)[rel].mtimeMs, (at + 60) * 1000, 'as it is now')
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'no second write of the same bytes')
      assert.equal(ctl.appends.length, 1)
      assert.equal(sha(name), bytes, 'the file stays')
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

// The read that checks a landed write found the bytes that landed in a file the name no longer led to: a file put
// under the name during that read, with the same size and mtime, was recorded as imported and never added.
test(
  'a file replaced while the import reads back a landed write is not recorded, and the next import adds it once',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir, inLibrary } = await setup(t)
    const at = 1_700_000_000
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 }, at)
    const read = fs.read
    t.after(() => {
      fs.read = read
    })
    try {
      ctl.mode = 'hold'
      const res = await within(
        saveWait(mirror, 'youtube', lateSaves.youtube('During', 1, 'm')),
        20_000
      )
      assert.ok(res, 'the save answered while its write runs')
      assert.deepEqual([res.error, res.pending], [undefined, 1])
      const name = join(watchDir, 'Late - During [YouTube]', '01 - Track 1.m4a')
      const original = join(storage, 'original.m4a')
      const { ino } = statSync(name)
      const other = readFileSync(name)
      other[other.length - 1] ^= 1
      // File streams read through `fs.read`. The first read of the held file moves it away and puts other bytes of
      // the same size and mtime under its name: the read goes on in the file it opened.
      let swapped = false
      fs.read = function (fd, ...args) {
        if (!swapped && fs.fstatSync(fd).ino === ino) {
          swapped = true
          renameSync(name, original)
          writeFileSync(name, other)
          utimesSync(name, at, at)
        }
        return read.call(this, fd, ...args)
      }
      ctl.mode = 'pass'
      ctl.held[0].release()
      const job = () => mirror.getProviderJob(res.jobId)
      await until(() => job().status === 'done', 'the save is done once its write lands')
      assert.deepEqual(job().sha256s, [ctl.held[0].op.sha256], 'the bytes that landed')
      await until(() => swapped, 'the import read the file back')
      fs.read = read
      assert.equal(sha(original), ctl.held[0].op.sha256)
      const [a, b] = [statSync(original), statSync(name)]
      assert.deepEqual([b.size, b.mtimeMs], [a.size, a.mtimeMs], 'the same size and mtime')
      await nextImportAdds({ mirror, ctl, inLibrary }, 'the next import adds the replacement')
      assert.ok(await inLibrary(digest(other)), 'the replacement is in the library')
      assert.equal((await mirror.run('watch-dir')).ingested, 0, 'once')
      assert.equal(ctl.appends.length, 2, 'one write per file')
      assert.ok(existsSync(name) && existsSync(original), 'both files stay')
    } finally {
      fs.read = read
      for (const e of ctl.held) e.release?.()
    }
  }
)

// The check of a landed write opened the file with a plain open, which waits on a FIFO, and kept the file open when
// its stat failed. Mocked: only the two checks' opens change, so no real FIFO or failing disk is needed.
test(
  'the check of a landed write does not wait to open, reads only a regular file, and closes the file on each early exit',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host, storage, watchDir } = await setup(t)
    const mirror = await youtubeHost(host, { importWaitMs: 1_000 })
    const real = {
      openSync: fs.openSync,
      fstatSync: fs.fstatSync,
      closeSync: fs.closeSync,
      createReadStream: fs.createReadStream
    }
    const restore = () => {
      Object.assign(fs, real)
      syncBuiltinESMExports()
    }
    t.after(restore)
    try {
      ctl.mode = 'hold'
      const saves = []
      for (const [album, seed] of [
        ['Throws', 'n'],
        ['Fifo', 'o']
      ]) {
        const res = await within(
          saveWait(mirror, 'youtube', lateSaves.youtube(album, 1, seed)),
          20_000
        )
        assert.deepEqual([res?.error, res?.pending], [undefined, 1], `${album}: its write runs`)
        saves.push({ album, res, rel: `Late - ${album} [YouTube]/01 - Track 1.m4a` })
      }
      const byName = new Map(saves.map((s) => [join(watchDir, s.rel), s.album]))
      // Each open of a held file, in order; `open` holds the ones not closed yet. The system may give the second open
      // the number the first one closed, so an entry leaves `open` when it closes.
      const opens = [] // { album, fd, flags, closes }
      const open = new Map() // fd -> its entry in `opens`
      let streams = 0
      fs.openSync = (path, flags, ...rest) => {
        const fd = real.openSync(path, flags, ...rest)
        if (byName.has(path)) {
          const entry = { album: byName.get(path), fd, flags, closes: 0 }
          opens.push(entry)
          open.set(fd, entry)
        }
        return fd
      }
      fs.fstatSync = (fd, ...rest) => {
        const st = real.fstatSync(fd, ...rest)
        const album = open.get(fd)?.album
        if (album === 'Throws')
          throw Object.assign(new Error('EIO: mocked stat failure'), { code: 'EIO' })
        return album === 'Fifo' ? { ...st, isFile: () => false } : st
      }
      fs.closeSync = (fd) => {
        const entry = open.get(fd)
        if (entry) {
          entry.closes++
          open.delete(fd)
        }
        return real.closeSync(fd)
      }
      fs.createReadStream = (path, opts) => {
        if (byName.has(path)) streams++
        return real.createReadStream(path, opts)
      }
      syncBuiltinESMExports()
      ctl.mode = 'pass'
      for (const e of ctl.held) e.release()
      for (const { album, res } of saves)
        await until(
          () => mirror.getProviderJob(res.jobId).status === 'done',
          `${album}: done once its write lands`
        )
      await until(
        () => opens.length === 2 && opens.every((f) => f.closes > 0),
        'each check opened its file and closed it'
      )
      restore()
      t.diagnostic(`fds: ${opens.map((f) => `${f.album}=${f.fd}`).join(' ')}`)
      assert.deepEqual(opens.map((f) => f.album).sort(), ['Fifo', 'Throws'], 'one open per check')
      assert.deepEqual(
        opens.map((f) => f.closes),
        [1, 1],
        'one close per open'
      )
      assert.equal(open.size, 0)
      assert.equal(streams, 0, 'no check read a file it could not trust')
      if (fs.constants.O_NONBLOCK)
        for (const f of opens)
          assert.ok(f.flags & fs.constants.O_NONBLOCK, `${f.album}: the open does not wait`)
      const ledger = ledgerOf(storage)
      for (const { album, rel } of saves)
        assert.equal(ledger[rel], undefined, `${album}: not recorded`)
      assert.equal(
        await within(
          mirror.close().then(() => true),
          10_000
        ),
        true,
        'the host stops'
      )
    } finally {
      restore()
      for (const e of ctl.held) e.release?.()
    }
  }
)

test(
  'a host stops while a YouTube save waits for a library write that never lands',
  { timeout: 120_000 },
  async (t) => {
    const { ctl, host } = await setup(t)
    // Far longer than the test: only the stop can end the wait.
    const mirror = await youtubeHost(host, { importWaitMs: 600_000 })
    try {
      ctl.mode = 'hold'
      const settled = saveOne(mirror, 'Stopped', 'aaaaaaaaaa3').then(() => true)
      await until(() => ctl.held.length === 1, 'the library write started')
      await sleep(400)
      assert.equal(
        await within(
          mirror.close().then(() => true),
          10_000
        ),
        true,
        'the host stopped'
      )
      assert.equal(await within(settled, 1_000), true, 'the save answered')
      assert.equal(ctl.appends.length, 1, 'written once')
    } finally {
      for (const e of ctl.held) e.release?.()
    }
  }
)

const sha = (path) => {
  assert.ok(existsSync(path), `${basename(path)} is there`)
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}
const digest = (buf) => createHash('sha256').update(buf).digest('hex')
const text = (path) => {
  assert.ok(existsSync(path), `${basename(path)} is there`)
  return readFileSync(path, 'utf8')
}

// The import adds every file in `albumDir`, then the user removes them all from the library.
async function importThenRemoveAll(mirror, storage, albumDir) {
  const ledgerFile = join(storage, 'mirror-watch.json')
  const rows = () => (existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : {})
  await until(async () => {
    await mirror.run('watch-dir')
    const keys = Object.keys(rows())
    return readdirSync(albumDir)
      .filter((n) => n.endsWith('.flac'))
      .every((n) => keys.some((k) => k.endsWith(`/${n}`)))
  }, 'the import adds every file')
  await mirror.forgetImported(Object.values(rows()).map(({ id, sha256 }) => ({ id, sha256 })))
}

// `releaseId`: the mirror pins its album folder to that release (ALBUM_PIN) before it moves a file. `allGone`: no
// download is in its folder at the restart, so the restore moves nothing. `orphans`: another program has a sidecar
// with no file beside it at the free name of One and at the planned name of Three. The process is still stopped at
// the restart, so the restore at load moves nothing, and the user then dismisses the job: the dismiss moves the files.
async function restartKeepsOtherFiles(
  t,
  { releaseId = null, allGone = false, orphans = false } = {}
) {
  const { host, storage, watchDir } = await setup(t)
  const jobsFile = join(storage, 'soulseek-jobs.json')
  // `stop`: the process stops after the plan is saved, before any file moves.
  let stop = false
  const moveFile = (from, to) => {
    if (stop) throw new Error('the process stopped')
    renameSync(from, to)
  }
  const slsk = () =>
    host({
      slskUser: 'alice',
      slskPass: 'secret',
      soulseekOpts: { persistJobs: true, loadAddon: async () => fakeAddon(), moveFile }
    })
  const first = await slsk()
  stop = true
  await first
    .mirrorProvider('soulseek', {
      username: 'bob',
      files: ['01 - One', '02 - Two', '03 - Three'].map((name) => ({
        filename: `@@m\\Artist\\Owned (2001)\\${name}.flac`,
        size: 100
      })),
      ...(releaseId ? { releaseId } : {}),
      wait: true
    })
    .catch(() => null)
  await first.close()
  const [entry] = JSON.parse(readFileSync(jobsFile, 'utf8')).jobs.filter((j) => j.placing)
  assert.ok(entry, 'the plan was saved before the stop')
  const track = (p) => basename(p.to, '.flac')
  const planned = Object.fromEntries(entry.placing.map((p) => [track(p), join(watchDir, p.to)]))
  const src = Object.fromEntries(
    entry.placing.map((p) => [track(p), join(storage, `.slsk-job-${entry.id}`, p.from)])
  )
  const albumDir = dirname(planned['01 - One'])
  assert.equal(
    existsSync(join(albumDir, ALBUM_PIN)),
    Boolean(releaseId),
    'the folder has a pin only when the mirror names a release'
  )

  // Before the restart, another program puts files at two planned names, each with a sidecar: a copy with the same
  // bytes as the download of One, and a different file at Two, whose download is no longer in its folder (with
  // `allGone`, no download is).
  const ours = Object.fromEntries(Object.entries(src).map(([k, p]) => [k, readFileSync(p)]))
  const theirs = {
    one: Buffer.from(ours['01 - One']),
    two: buildFlac({ TRACKNUMBER: '2', TITLE: 'Theirs', ALBUM: 'Owned', ARTIST: 'Other' }),
    oneSidecar: '{"id":"theirs-one"}',
    twoSidecar: '{"id":"theirs-two"}'
  }
  mkdirSync(albumDir, { recursive: true })
  writeFileSync(planned['01 - One'], theirs.one)
  writeFileSync(`${planned['01 - One']}.json`, theirs.oneSidecar)
  writeFileSync(planned['02 - Two'], theirs.two)
  writeFileSync(`${planned['02 - Two']}.json`, theirs.twoSidecar)
  const kept = join(storage, 'kept-download')
  mkdirSync(kept)
  const gone = allGone ? Object.keys(src) : ['02 - Two']
  for (const k of gone) renameSync(src[k], join(kept, `${k}.flac`))
  const orphanSidecars = orphans
    ? {
        [join(albumDir, '01 - One (2).flac.json')]: '{"id":"theirs-one-2"}',
        [`${planned['03 - Three']}.json`]: '{"id":"theirs-three"}'
      }
    : {}
  for (const [path, body] of Object.entries(orphanSidecars)) writeFileSync(path, body)

  stop = orphans
  const second = await slsk()
  const oursAtFreeName = join(albumDir, `01 - One (${orphans ? 3 : 2}).flac`)
  const oursThree = orphans ? join(albumDir, '03 - Three (2).flac') : planned['03 - Three']
  if (orphans) {
    assert.ok(second.getProviderJob(entry.id), 'the restore at load keeps the job')
    assert.ok(existsSync(src['03 - Three']), 'and its download, which it did not move')
    stop = false
    const dismissed = second.cancelProviderJob(entry.id)
    assert.equal(dismissed?.status, 'removed', 'the dismiss moves the files and removes the job')
    assert.equal(second.getProviderJob(entry.id), null)
  }
  const listFile = join(albumDir, MIRRORED_LIST)
  const marked = existsSync(listFile) ? JSON.parse(readFileSync(listFile, 'utf8')).sort() : null

  await importThenRemoveAll(second, storage, albumDir)

  for (const [path, body] of Object.entries(orphanSidecars))
    assert.equal(text(path), body, `their sidecar ${basename(path)} stays`)
  assert.equal(sha(planned['01 - One']), digest(theirs.one), 'their copy with the same bytes stays')
  assert.equal(
    readFileSync(`${planned['01 - One']}.json`, 'utf8'),
    theirs.oneSidecar,
    'with its sidecar'
  )
  assert.equal(
    sha(planned['02 - Two']),
    digest(theirs.two),
    'their file at a name whose download was gone stays'
  )
  assert.equal(
    readFileSync(`${planned['02 - Two']}.json`, 'utf8'),
    theirs.twoSidecar,
    'with its sidecar'
  )
  assert.deepEqual(
    marked,
    allGone ? [] : [basename(oursAtFreeName), basename(oursThree)].sort(),
    'the restart marked only the files that it moved as mirrored, in a list that exists even when it is empty'
  )
  assert.equal(
    existsSync(oursAtFreeName),
    false,
    'the removal deletes the files that the relay mirrored'
  )
  assert.equal(existsSync(oursThree), false, 'including the file of a normal recovery')
  for (const k of gone) assert.equal(sha(join(kept, `${k}.flac`)), digest(ours[k]))
}

// A mirror with no stop, into a folder where another program has a sidecar with no file beside it at the name of One,
// and a file at the name of Two with a sidecar with no file beside it at the next free name of Two.
async function freshKeepsOtherSidecars(t) {
  const { host, storage, watchDir } = await setup(t)
  const mirror = await host({
    slskUser: 'alice',
    slskPass: 'secret',
    soulseekOpts: { persistJobs: true, loadAddon: async () => fakeAddon() }
  })
  const albumDir = join(
    watchDir,
    formatAlbumDir({ artist: 'Artist', album: 'Fresh', year: '2001' })
  )
  mkdirSync(albumDir, { recursive: true })
  const theirTwo = buildFlac({ TRACKNUMBER: '2', TITLE: 'Theirs', ALBUM: 'Fresh', ARTIST: 'Other' })
  writeFileSync(join(albumDir, '02 - Two.flac'), theirTwo)
  const orphanSidecars = {
    [join(albumDir, '01 - One.flac.json')]: '{"id":"theirs-one"}',
    [join(albumDir, '02 - Two (2).flac.json')]: '{"id":"theirs-two-2"}'
  }
  for (const [path, body] of Object.entries(orphanSidecars)) writeFileSync(path, body)

  const res = await mirror.mirrorProvider('soulseek', {
    username: 'bob',
    files: ['01 - One', '02 - Two'].map((name) => ({
      filename: `@@m\\Artist\\Fresh (2001)\\${name}.flac`,
      size: 100
    })),
    wait: true
  })
  assert.equal(mirror.getProviderJob(res.jobId).status, 'done')
  const ours = [join(albumDir, '01 - One (2).flac'), join(albumDir, '02 - Two (3).flac')]
  for (const path of ours) sha(path)
  await importThenRemoveAll(mirror, storage, albumDir)

  for (const [path, body] of Object.entries(orphanSidecars))
    assert.equal(text(path), body, `their sidecar ${basename(path)} stays`)
  assert.equal(sha(join(albumDir, '02 - Two.flac')), digest(theirTwo), 'their file stays')
  for (const path of ours) assert.equal(existsSync(path), false, `${basename(path)} is removed`)
}

test(
  'a restart marks only the files that it moved as mirrored, so a removal keeps every file of another program',
  { timeout: 120_000 },
  (t) => restartKeepsOtherFiles(t)
)

test(
  'in a folder pinned to a release, a removal after a restart also keeps every file of another program',
  { timeout: 120_000 },
  (t) => restartKeepsOtherFiles(t, { releaseId: `mb:${'e'.repeat(32)}` })
)

test(
  'in a pinned folder where the restore moves nothing, a removal keeps every file of another program',
  { timeout: 120_000 },
  (t) => restartKeepsOtherFiles(t, { releaseId: `mb:${'f'.repeat(32)}`, allGone: true })
)

test(
  'a restart, a dismiss, and a removal keep every sidecar of another program, at a planned or a numbered name',
  { timeout: 120_000 },
  (t) => restartKeepsOtherFiles(t, { orphans: true })
)

test(
  'a mirror never pairs a file with a sidecar of another program, so a removal keeps every sidecar',
  { timeout: 120_000 },
  (t) => freshKeepsOtherSidecars(t)
)
