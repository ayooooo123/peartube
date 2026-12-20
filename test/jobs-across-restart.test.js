// The job list after an engine start: every provider's jobs are listed while the startup backfill still runs, and a
// save that an engine restart interrupted is listed again and runs again. One row per job kind and case.
import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createApi } from '../src/http.js'
import { createPeerCommands } from '../src/peer-commands.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { openPeerApi } from '../src/peer-api.js'
import { createRumblePlugin } from '../src/providers/rumble.js'
import { createSaveJobs } from '../src/providers/save-jobs.js'
import { createSoundcloudPlugin } from '../src/providers/soundcloud.js'
import { createSoulseekPlugin } from '../src/providers/soulseek.js'
import { createYoutubePlugin } from '../src/providers/youtube.js'
import { clearStateFileBlock } from '../src/state-file.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check, label, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await sleep(20)
  }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'removed'])

// A download that never ends by itself: it ends when its save is cancelled or the engine closes.
function stallingDownloads() {
  const calls = []
  const download = (url, _outDir, { controller } = {}) =>
    new Promise((_resolve, reject) => {
      calls.push(url)
      if (controller) controller.onabort = () => reject(new Error('Cancelled'))
    })
  return { calls, download }
}

// Soulseek with a stub client whose transfers end only when the client closes.
function stallingSoulseek() {
  const calls = []
  const loadAddon = async () => ({
    Soulseek: class {
      constructor() {
        this.closing = new Promise((_resolve, reject) => {
          this.close = () => reject(new Error('client closed'))
        })
        this.closing.catch(() => {})
      }

      state() {
        return { connected: true, logged_in: true, listen_port: 0 }
      }

      async login() {
        return this.state()
      }

      async download(_user, filename, _dest, onProgress) {
        calls.push(filename)
        onProgress?.({ phase: 'transferring', bytes: 1, total: 15 })
        return this.closing
      }
    }
  })
  return { calls, loadAddon }
}

const tracks = (extra) =>
  ['One', 'Two'].map((title, i) => ({ title, track: i + 1, ...extra(i + 1) }))

// Each job kind: its host options (one set per engine, sharing the download calls) and the save that starts it.
const kinds = [
  {
    name: 'soulseek',
    fakes: stallingSoulseek,
    options: ({ loadAddon }) => ({
      slskUser: 'tester',
      slskPass: 'secret',
      slskListenPort: 0,
      soulseekOpts: { persistJobs: true, loadAddon }
    }),
    payload: {
      username: 'peer1',
      title: 'Artist - Album (2024)',
      files: [
        { filename: 'Music\\Album\\01 - One.flac', size: 15 },
        { filename: 'Music\\Album\\02 - Two.flac', size: 16 }
      ]
    }
  },
  {
    name: 'youtube',
    fakes: stallingDownloads,
    options: ({ download }) => ({ youtube: { info: async () => ({}), download } }),
    payload: {
      artist: 'Artist',
      album: 'Album',
      tracks: tracks((n) => ({ videoId: `aaaaaaaaaa${n}` }))
    }
  },
  {
    name: 'soundcloud',
    fakes: stallingDownloads,
    options: ({ download }) => ({
      soundcloud: { download, fetchBytes: async () => ({ status: 404 }) }
    }),
    payload: {
      artist: 'Artist',
      album: 'Album',
      tracks: tracks((n) => ({ url: `https://soundcloud.com/artist/track-${n}` }))
    }
  },
  {
    name: 'rumble',
    fakes: stallingDownloads,
    options: ({ download }) => ({
      rumble: { download, fetchBytes: async () => ({ status: 404 }), info: async () => ({}) }
    }),
    payload: {
      artist: 'Artist',
      album: 'Album',
      audio: true,
      tracks: tracks((n) => ({ url: `https://rumble.com/v1aa${n}-t.html` }))
    }
  }
]

const listed = (host, jobId) =>
  (host?.listProviderJobs?.() || []).find((j) => j.jobId === jobId) || null

// Runs a save on a first engine until its first download is in flight, then closes that engine. Returns the job id.
async function interruptedSave(t, kind) {
  const storage = mkdtempSync(join(tmpdir(), `pt-jobs-restart-${kind.name}-`))
  const node = await createNode({ storage, bootstrap: [] })
  t.after(async () => {
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const fakes = kind.fakes()
  const options = { node, storage, acquirer: null, pollIntervalMs: 0, ...kind.options(fakes) }
  const first = await createMirrorHost({ ...options, mirrorChannel: false })
  await first.run(kind.name, kind.payload)
  await until(() => fakes.calls.length >= 1, `${kind.name} first download started`)
  const running = first.listProviderJobs([kind.name]).find((j) => !TERMINAL.has(j.status))
  assert.ok(running, `the ${kind.name} save runs`)
  await first.close()
  return { node, options, fakes, jobId: running.jobId, callsBefore: fakes.calls.length }
}

for (const kind of kinds) {
  test(
    `${kind.name} job: an engine restart mid-transfer lists the job again and runs it again`,
    { timeout: 60_000 },
    async (t) => {
      const { options, fakes, jobId, callsBefore } = await interruptedSave(t, kind)
      const second = await createMirrorHost({ ...options, mirrorChannel: false })
      t.after(() => second.close())
      const job = listed(second, jobId)
      assert.ok(job, `the restarted engine lists the ${kind.name} job that the restart interrupted`)
      assert.ok(
        !TERMINAL.has(job.status),
        `the interrupted job is not ended (status ${job.status})`
      )
      await until(
        () => fakes.calls.length > callsBefore,
        `${kind.name} job downloads again after the restart`
      )
      assert.ok(
        !TERMINAL.has(listed(second, jobId)?.status),
        'the job runs again after the restart'
      )
    }
  )

  test(
    `${kind.name} job: listed while the startup backfill still runs`,
    { timeout: 60_000 },
    async (t) => {
      const { node, options, jobId } = await interruptedSave(t, kind)
      let release
      const gate = new Promise((resolve) => (release = resolve))
      const sync = node.syncLocalChannel
      node.syncLocalChannel = async () => {
        await gate
        return sync()
      }
      let starting = null
      let started = false
      const opening = createMirrorHost({
        ...options,
        mirrorChannel: true,
        onstarting: (host) => {
          starting = host
        }
      }).then((host) => {
        started = true
        return host
      })
      t.after(async () => {
        release()
        await (await opening).close()
      })
      await until(() => starting, 'the host starts')
      await sleep(100)
      assert.equal(started, false, 'the backfill is still running')
      const job = listed(starting, jobId)
      assert.ok(job, `the starting engine lists the ${kind.name} job before its backfill ends`)
      assert.ok(!TERMINAL.has(job.status), `the job is not ended (status ${job.status})`)
    }
  )
}

function blockStartupScan(node, storage) {
  const staging = join(storage, 'staging')
  mkdirSync(staging, { recursive: true })
  writeFileSync(join(staging, 'startup.flac'), Buffer.alloc(32))
  const gate = Promise.withResolvers()
  const put = node.put.bind(node)
  let scanning = false
  node.put = async (...args) => {
    scanning = true
    await gate.promise
    return put(...args)
  }
  return {
    release: gate.resolve,
    started: () => until(() => scanning, 'the startup scan holds the folder')
  }
}

async function completingSoulseek(kind, calls) {
  const { Soulseek } = await stallingSoulseek().loadAddon()
  class Client extends Soulseek {
    async download(_user, filename, dest, onProgress) {
      calls.push(filename)
      const { size } = kind.payload.files.find((f) => f.filename === filename)
      writeFileSync(dest, Buffer.alloc(size, size))
      onProgress?.({ phase: 'completed', bytes: size, total: size })
      return { size }
    }
  }
  return kind.options({ loadAddon: async () => ({ Soulseek: Client }) })
}

test('a late Soulseek import cannot overwrite or retire the next host’s queued save', async (t) => {
  const kind = kinds.find((k) => k.name === 'soulseek')
  const root = mkdtempSync(join(tmpdir(), 'pt-slsk-owner-'))
  const storage = join(root, 'shared')
  const other = join(root, 'other')
  const gate = Promise.withResolvers()
  const plugins = []
  const open = (dir, options, placeAndScan) => {
    mkdirSync(dir, { recursive: true })
    const plugin = createSoulseekPlugin({
      node: { accountKey: 'tester' },
      storage: dir,
      ...options,
      ...options.soulseekOpts,
      placeAndScan
    })
    plugins.push(plugin)
    return plugin
  }
  t.after(async () => {
    gate.resolve()
    for (const plugin of plugins) await plugin.stop()
    rmSync(root, { recursive: true, force: true })
  })
  const completed = await completingSoulseek(kind, [])
  const first = open(storage, completed, async (place) => {
    place()
    await gate.promise
    return { items: [] }
  })
  const result = first.mirror({ ...kind.payload, wait: true })
  await until(() => first.listJobs()[0]?.phase === 'importing', 'the first import is held')
  await first.stop()
  const next = open(storage, kind.options(stallingSoulseek()))
  const control = open(other, completed)
  const { job } = await next.mirror({ ...kind.payload, username: 'second-peer' })
  const saved = () => JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'))).jobs
  assert.ok(
    saved().some((j) => j.id === job.jobId),
    'opening a different store leaves the successor writable'
  )
  gate.resolve()
  await result
  await first.stop()
  assert.ok(
    saved().some((j) => j.id === job.jobId),
    'the old completion leaves the successor intact'
  )
  next.cancelJob(job.jobId)
  assert.ok(!saved().some((j) => j.id === job.jobId), 'the old stop did not retire the successor')
  const done = await control.mirror({ ...kind.payload, wait: true })
  await control.stop()
  assert.equal(
    open(other, completed).getJob(done.jobId)?.status,
    'done',
    'a drained completion survives reopening'
  )
})

for (const mode of ['automatic', 'manual', 'settings', 'shutdown']) {
  test(`Soulseek: long startup scan, ${mode} retry`, async (t) => {
    const shutdown = mode === 'shutdown'
    const kind = kinds.find((k) => k.name === 'soulseek')
    const { node, options, jobId } = await interruptedSave(t, kind)
    if (mode === 'manual') {
      const file = join(options.storage, 'soulseek-jobs.json')
      const state = JSON.parse(readFileSync(file))
      state.jobs.find((j) => j.id === jobId).status = 'failed'
      writeFileSync(file, JSON.stringify(state))
    }
    const scan = blockStartupScan(node, options.storage)
    const calls = []
    let host
    const opening = createMirrorHost({
      ...options,
      ...(await completingSoulseek(kind, calls)),
      mirrorChannel: false,
      importWaitMs: 1,
      onstarting: (h) => {
        host = h
      }
    })
    try {
      await scan.started()
      assert.ok(host && listed(host, jobId), 'the queued job is visible before the scan finishes')
      if (mode === 'manual') {
        assert.equal(listed(host, jobId).status, 'failed')
        assert.equal(host.retryProviderJob(jobId).status, 'queued')
        host.retryProviderJob(jobId)
      }
      if (mode === 'settings') host.configure({ slskPass: 'changed' })
      host.wakeProviderJobs()
      await sleep(150)
      assert.deepEqual(calls, [], 'startup outlasts the import timeout without starting a transfer')
      if (shutdown) await host.close()
      scan.release()
      await opening
      if (shutdown) {
        assert.deepEqual(calls, [], 'closing during startup prevents a later resume')
      } else {
        const job = await until(() => {
          const j = listed(host, jobId)
          return TERMINAL.has(j?.status) && j
        }, 'the resumed job ends')
        assert.equal(job.status, 'done', job.error)
        assert.deepEqual(
          calls,
          kind.payload.files.map((f) => f.filename)
        )
      }
    } finally {
      scan.release()
      await (await opening).close()
    }
  })
}

for (const kind of kinds) {
  const modes = kind.name === 'soundcloud' ? ['finish', 'cancel', 'restart'] : ['finish']
  for (const mode of modes) {
    test(`${kind.name}: new save during startup scan, ${mode}`, { timeout: 15_000 }, async () => {
      const storage = mkdtempSync(join(tmpdir(), 'pt-new-save-'))
      const node = await createNode({ storage, bootstrap: [] })
      const scan = blockStartupScan(node, storage)
      const calls = []
      const provider =
        kind.name === 'soulseek'
          ? await completingSoulseek(kind, calls)
          : kind.options({
              download: (url, dir) => {
                calls.push(url)
                return fileDownload(url, dir)
              }
            })
      const options = {
        node,
        storage,
        ...provider,
        mirrorChannel: false,
        pollIntervalMs: 0,
        importWaitMs: 1
      }
      let host
      let second
      const opening = createMirrorHost({
        ...options,
        onstarting: (h) => {
          host = h
        }
      })
      try {
        await scan.started()
        assert.ok(host, 'the engine takes requests before the scan finishes')
        assert.equal(typeof host.mirrorProvider, 'function', 'startup exposes provider admission')
        const payload = { ...kind.payload, wait: true }
        if (kind.name === 'soundcloud') {
          const admitted = await host.mirrorProvider(kind.name, kind.payload)
          assert.equal(admitted.queued, true)
          assert.equal(admitted.job.status, 'queued')
          payload.jobId = admitted.job.jobId
        }
        let outcome
        const waiting = host.mirrorProvider(kind.name, payload).then(
          (value) => {
            outcome = { value }
          },
          (error) => {
            outcome = { error }
          }
        )
        const job = await until(
          () => host.listProviderJobs([kind.name])[0],
          'admitted job is visible'
        )
        const { jobId } = job
        await sleep(150)
        assert.deepEqual(
          calls,
          [],
          'no transfer during a scan longer than the ordinary import timeout'
        )
        assert.equal(outcome, undefined, 'wait has not returned a queued job as a completed save')
        const file = join(storage, `${kind.name}-jobs.json`)
        const persisted = () =>
          JSON.parse(readFileSync(file)).jobs.find((j) => (j.jobId || j.id) === jobId)
        assert.equal(persisted()?.status, 'queued')
        if (mode === 'cancel') {
          assert.equal(host.cancelProviderJob(jobId).status, 'cancelled')
          await waiting
          assert.ok(outcome.error, 'Cancel settles the waiting caller without a scan')
          assert.equal(persisted(), undefined)
        } else if (mode === 'restart') {
          await host.close()
          await waiting
          assert.ok(outcome.error, 'close settles the waiting caller without a scan')
          assert.equal(persisted()?.status, 'queued')
        }
        scan.release()
        await opening
        if (mode === 'finish') {
          await waiting
          assert.ifError(outcome.error)
          assert.equal(outcome.value.jobId, jobId)
          assert.equal(listed(host, jobId).status, 'done')
        } else {
          await host.close()
          second = await createMirrorHost(options)
          if (mode === 'cancel') {
            assert.equal(listed(second, jobId), null)
            assert.deepEqual(calls, [])
            return
          }
          await until(
            () => listed(second, jobId)?.status === 'done',
            'the next host finishes the save'
          )
        }
        assert.equal(
          calls.length,
          (kind.payload.tracks || kind.payload.files).length,
          'one dispatch per track'
        )
      } finally {
        scan.release()
        await (await opening).close()
        await second?.close()
        await node.close()
        rmSync(storage, { recursive: true, force: true })
      }
    })
  }
}

test(
  'failed watch startup settles waiters, rejects later saves and recovers each queued job once',
  { timeout: 15_000 },
  async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-failed-watch-'))
    const node = await createNode({ storage, bootstrap: [] })
    const watchDir = join(storage, 'unavailable')
    writeFileSync(watchDir, 'not a directory')
    const gate = Promise.withResolvers()
    const sync = node.syncLocalChannel
    node.syncLocalChannel = async () => {
      await gate.promise
      return sync()
    }
    const calls = []
    const kind = kinds.find((k) => k.name === 'soundcloud')
    const options = {
      storage,
      node,
      watchDir,
      pollIntervalMs: 0,
      mirrorChannel: true,
      ...kind.options({
        download: (url, dir) => {
          calls.push(url)
          return fileDownload(url, dir)
        }
      })
    }
    const state = { node }
    const request = await serveJobs(t, state)
    const commands = createPeerCommands(() => state)
    let host
    const opening = createMirrorHost({
      ...options,
      apiState: state,
      onstarting: (published) => {
        host = published
      }
    }).catch((err) => err)
    let recovered
    try {
      await until(() => host, 'the host is published before backfill')
      assert.equal(typeof host.mirrorProvider, 'function', 'startup exposes provider admission')
      const payload = { ...kind.payload, tracks: kind.payload.tracks.slice(0, 1) }
      const queued = await host.mirrorProvider(kind.name, payload)
      const waiting = rejection(() =>
        host.mirrorProvider(kind.name, {
          ...payload,
          tracks: kind.payload.tracks.slice(1, 2),
          album: 'Waiting',
          wait: true
        })
      )
      const jobs = host.listProviderJobs([kind.name])
      assert.equal(jobs.length, 2)
      assert.ok(jobs.some((j) => j.jobId === queued.job.jobId))
      gate.resolve()
      const failure = await opening
      assert.equal(failure.code, 'MIRROR_STARTUP_FAILED')
      assert.equal(state.mirror, null, 'the failed host is detached')
      assert.equal((await waiting)?.status, 503)
      assert.deepEqual(calls, [])
      assert.throws(() => host.mirrorProvider(kind.name, payload), { status: 503 })
      const late = await request('providers/soundcloud/mirror', 'POST', payload)
      assert.equal(late.status, 503)
      assert.match(late.body.error, /import folder/)
      assert.equal((await request('jobs')).body.complete, false)
      await assert.rejects(
        commands.dispatchControl('providers.mirror', { name: kind.name, ...payload }),
        { status: 503 }
      )
      rmSync(watchDir)
      recovered = await createMirrorHost({ ...options, apiState: state })
      assert.equal(state.mirror, recovered)
      assert.equal(state.mirrorError, null)
      await until(
        () => jobs.every((j) => listed(recovered, j.jobId)?.status === 'done'),
        'both queued jobs finish'
      )
      assert.deepEqual(
        calls,
        kind.payload.tracks.slice(0, 2).map((track) => track.url)
      )
    } finally {
      gate.resolve()
      await opening
      await host?.close()
      await recovered?.close()
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    }
  }
)

async function serveJobs(t, state) {
  const api = createApi(state)
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => api.close(resolve)))
  return async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${api.address().port}/v1/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() }
  }
}

for (const broken of ['soulseek', 'soundcloud']) {
  test(`${broken}: unreadable jobs keep both lists incomplete until a clean reopen`, async (t) => {
    const { node, options, jobId } = await interruptedSave(
      t,
      kinds.find((k) => k.name === 'youtube')
    )
    const path = join(options.storage, `${broken}-jobs.json`)
    const state = { node }
    const request = await serveJobs(t, state)
    const commands = createPeerCommands(() => state)
    rmSync(path, { force: true })
    mkdirSync(path)
    for (const complete of [false, true]) {
      state.mirror = await createMirrorHost({
        ...options,
        soulseekOpts: { persistJobs: true },
        mirrorChannel: false
      })
      try {
        const http = await request('jobs')
        const peer = await commands.dispatchControl('jobs.list')
        for (const answer of [http.body, peer]) {
          assert.equal(answer.complete, complete, 'only a fully loaded list is complete')
          assert.ok(
            answer.jobs.some((j) => j.jobId === jobId),
            'the healthy provider remains visible'
          )
        }
      } finally {
        await state.mirror.close()
      }
      if (!complete) {
        rmSync(path, { recursive: true })
        writeFileSync(path, JSON.stringify({ version: 1, jobs: [] }))
      }
    }
  })
}

// The worker's job list (GET /v1/jobs) answers with the persisted save jobs while the startup backfill runs, and
// says whether it holds every job store.
test(
  'GET /v1/jobs lists persisted save jobs while the startup backfill runs, as a complete list',
  { timeout: 60_000 },
  async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-jobs-api-'))
    const node = await createNode({ storage, bootstrap: [] })
    const plugin = createYoutubePlugin({
      node,
      storage,
      info: async () => ({}),
      download: async (url, outDir) => {
        const path = join(outDir, 'audio.m4a')
        writeFileSync(path, url)
        return { path }
      }
    })
    await plugin.mirror({
      artist: 'Artist',
      album: 'Album',
      tracks: tracks((n) => ({ videoId: `aaaaaaaaaa${n}` })),
      wait: true
    })
    const [done] = plugin.listJobs()
    await plugin.stop?.()
    assert.equal(done?.status, 'done')

    let release
    const gate = new Promise((resolve) => (release = resolve))
    const sync = node.syncLocalChannel
    node.syncLocalChannel = async () => {
      await gate
      return sync()
    }
    const peer = await openPeerApi({ node, storage, preferredPort: 0 })
    t.after(async () => {
      release()
      await peer.close()
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const answer = await until(async () => {
      const body = await (await fetch(`${peer.url}/v1/jobs`)).json()
      return body.jobs.some((j) => j.jobId === done.jobId) ? body : null
    }, 'the saved job is listed').catch(() => null)
    assert.ok(
      answer,
      'the job list holds the save that the last run finished, before the backfill ends'
    )
    assert.equal(answer.complete, true, 'the list says it holds every job store')
  }
)

// Each save provider, made with test downloads and a host step that counts the placements.
const savers = [
  ['youtube', (o) => createYoutubePlugin({ ...o, info: async () => ({}) })],
  ['soundcloud', (o) => createSoundcloudPlugin({ ...o, searchTracks: async () => [] })],
  ['rumble', (o) => createRumblePlugin({ ...o, fetchBytes: async () => ({ status: 404 }) })]
]

const fileDownload = (url, outDir) => {
  const path = join(outDir, 'audio.m4a')
  writeFileSync(path, url)
  return { path }
}

test('Soulseek checks the account again after retry backoff', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-retry-lock-'))
  const node = { accountKey: 'A' }
  const kind = kinds.find((k) => k.name === 'soulseek')
  const { Soulseek } = await stallingSoulseek().loadAddon()
  let attempts = 0
  class Client extends Soulseek {
    async download(_user, filename, dest) {
      if (++attempts === 1) throw new Error('server session disconnected')
      const { size } = kind.payload.files.find((f) => f.filename === filename)
      writeFileSync(dest, Buffer.alloc(size))
      return { size }
    }
  }
  const plugin = createSoulseekPlugin({
    node,
    storage,
    persistJobs: true,
    slskUser: 'tester',
    slskPass: 'test',
    loadAddon: async () => ({ Soulseek: Client })
  })
  t.after(async () => {
    await plugin.stop()
    rmSync(storage, { recursive: true, force: true })
  })
  const waiting = rejection(() => plugin.mirror({ ...kind.payload, wait: true }))
  await until(() => plugin.listJobs()[0]?.phase === 'retrying', 'the first attempt reached backoff')
  const { jobId } = plugin.listJobs()[0]
  node.accountKey = ''
  plugin.wakeJobs()
  const err = await waiting
  assert.equal(attempts, 1, 'no second transfer while locked')
  assert.equal(err?.code, 'JOB_ACCOUNT_CHANGED')
  node.accountKey = 'A'
  plugin.wakeJobs()
  await until(() => plugin.getJob(jobId)?.status === 'done', 'the owner resumes after unlock')
  assert.equal(attempts, 1 + kind.payload.files.length)
})

test('deleting one mirrored track releases its name for an ordinary replacement', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-forget-owner-'))
  const watchDir = join(storage, 'watch')
  const album = join(watchDir, 'Album')
  mkdirSync(album, { recursive: true })
  const names = ['One.flac', 'Two.flac']
  for (const name of names) writeFileSync(join(album, name), name)
  const manifest = join(album, '.peartube-owners.json')
  writeFileSync(
    manifest,
    JSON.stringify({ version: 1, owners: { 'One.flac': 'A', 'Two.flac': 'A' } })
  )
  writeFileSync(join(album, '.peartube-mirrored.json'), JSON.stringify(names))
  const node = await createNode({ storage, bootstrap: [] })
  const session = Object.create(node, { accountKey: { value: 'A', writable: true } })
  const imports = []
  session.put = (meta, stream) => {
    imports.push([session.accountKey, stream.path])
    return node.put(meta, stream)
  }
  let host
  t.after(async () => {
    await host?.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  host = await createMirrorHost({
    storage,
    watchDir,
    node: session,
    acquirer: null,
    mirrorChannel: false,
    pollIntervalMs: 0
  })
  const row = JSON.parse(readFileSync(join(storage, 'mirror-watch.json')))['Album/One.flac']
  assert.ok(row, 'first track imported')
  await host.forgetImported([row])
  assert.equal(existsSync(join(album, names[0])), false)
  assert.deepEqual(JSON.parse(readFileSync(manifest)).owners, { 'Two.flac': 'A' })
  imports.length = 0
  session.accountKey = 'B'
  writeFileSync(join(album, names[0]), 'my replacement')
  await host.run('watch-dir')
  assert.deepEqual(imports, [['B', join(album, names[0])]])
})

for (const root of ['watch', 'staging']) {
  test(`${root}: startup and live scans keep staged files with their owner`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-import-owner-'))
    const folder = join(storage, root)
    mkdirSync(folder)
    const real = await createNode({ storage, bootstrap: [] })
    const session = Object.create(real, { accountKey: { value: 'A', writable: true } })
    const imports = []
    const published = []
    const options = {
      storage,
      node: session,
      acquirer: null,
      mirrorChannel: false,
      pollIntervalMs: 0,
      watchDir: root === 'watch' ? folder : null
    }
    let host
    t.after(async () => {
      await host?.close()
      await real.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const payload = kinds.find((k) => k.name === 'youtube').payload
    const put = real.put.bind(real)
    session.put = async (meta, stream) => {
      imports.push([session.accountKey, stream.path])
      assert.ok(!JSON.stringify(meta).includes('accountKey'))
      return put(meta, stream)
    }
    session.append = async (op) => {
      published.push(session.accountKey)
      return real.append(op)
    }
    const save = async (key) => {
      const plugin = createYoutubePlugin({
        storage: join(storage, key),
        node: { accountKey: key },
        stagingRoot: folder,
        info: async () => ({}),
        download: fileDownload,
        placeAndScan: async (place) => {
          place()
          throw new Error('stopped after placement')
        }
      })
      try {
        await assert.rejects(plugin.mirror({ ...payload, wait: true }), /stopped after placement/)
      } finally {
        await plugin.stop()
      }
    }
    await Promise.all([save('A'), save('C')])
    const album = join(folder, fs.readdirSync(folder)[0])
    const ordinary = join(folder, 'user.flac')
    writeFileSync(ordinary, 'ordinary')
    session.accountKey = 'B'
    host = await createMirrorHost(options)
    await host.run('watch-dir')
    assert.deepEqual(imports, [['B', ordinary]], 'only the user file goes to B')
    await host.close()
    session.accountKey = 'A'
    host = await createMirrorHost(options)
    await host.run('watch-dir')
    const manifest = join(album, '.peartube-owners.json')
    const { owners } = JSON.parse(readFileSync(manifest))
    assert.equal(imports.length, 1 + payload.tracks.length)
    for (const [, path] of imports.slice(1)) assert.equal(owners[path.slice(album.length + 1)], 'A')
    session.accountKey = 'C'
    writeFileSync(manifest, '{')
    await host.run('watch-dir')
    rmSync(manifest)
    await host.run('watch-dir')
    assert.equal(
      imports.length,
      1 + payload.tracks.length,
      'corrupt and absent ownership never authorize a provider import'
    )
    writeFileSync(manifest, JSON.stringify({ version: 1, owners }))
    await host.run('watch-dir')
    assert.equal(imports.length, 1 + 2 * payload.tracks.length)
    for (const [, path] of imports.slice(1 + payload.tracks.length))
      assert.equal(owners[path.slice(album.length + 1)], 'C')
    assert.deepEqual(
      published,
      imports.map(([owner]) => owner)
    )
  })
}

test('a switch during a staged put cannot append the previous account’s file', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-put-owner-'))
  const folder = join(storage, 'staging', 'album')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'track.flac'), 'A')
  writeFileSync(
    join(folder, '.peartube-owners.json'),
    JSON.stringify({ version: 1, owners: { 'track.flac': 'A' } })
  )
  const real = await createNode({ storage, bootstrap: [] })
  const node = Object.create(real, { accountKey: { value: 'A', writable: true } })
  let switchDuringPut = true
  const appends = []
  node.put = async (...args) => {
    const op = await real.put(...args)
    if (switchDuringPut) node.accountKey = 'B'
    return op
  }
  node.append = (op) => {
    appends.push(node.accountKey)
    return real.append(op)
  }
  const host = await createMirrorHost({ storage, node, mirrorChannel: false, pollIntervalMs: 0 })
  t.after(async () => {
    await host.close()
    await real.close()
    rmSync(storage, { recursive: true, force: true })
  })
  assert.equal(node.accountKey, 'B')
  assert.deepEqual(appends, [], 'B receives nothing from A')
  switchDuringPut = false
  node.accountKey = 'A'
  await host.run('watch-dir')
  assert.deepEqual(appends, ['A'])
})

test('unlock restores Soulseek history without credentials, then configuration resumes once', async (t) => {
  const kind = kinds.find((k) => k.name === 'soulseek')
  const { node, options, jobId } = await interruptedSave(t, kind)
  const path = join(options.storage, 'soulseek-jobs.json')
  const state = JSON.parse(readFileSync(path))
  const [job] = state.jobs
  state.jobs.push({ ...job, id: 'finished', status: 'done', saved: true })
  writeFileSync(path, JSON.stringify(state))
  const calls = []
  let unlock
  const session = Object.create(node, {
    accountKey: { value: '', writable: true },
    onVaultUnlock: {
      value: (fn) => {
        unlock = fn
      }
    }
  })
  const host = await createMirrorHost({
    ...options,
    ...(await completingSoulseek(kind, calls)),
    node: session,
    mirrorChannel: false,
    slskUser: '',
    slskPass: ''
  })
  try {
    assert.equal(typeof unlock, 'function', 'the engine listens for unlock')
    session.accountKey = 'other'
    unlock()
    assert.deepEqual(host.listProviderJobs(['soulseek']), [])
    session.accountKey = node.accountKey
    unlock()
    unlock()
    assert.equal(
      host.getProviderJob('finished')?.status,
      'done',
      'history does not require credentials'
    )
    assert.equal(host.getProviderJob(jobId)?.status, 'queued')
    assert.deepEqual(calls, [])
    host.configure({ slskUser: 'tester', slskPass: 'test' })
    await until(() => host.getProviderJob(jobId)?.status === 'done', 'configured save finished')
    assert.deepEqual(
      calls,
      kind.payload.files.map((f) => f.filename)
    )
  } finally {
    await host.close()
  }
})

for (const busy of [false, true]) {
  test(`unlock recovers placed files once ${busy ? 'behind another import' : 'without polling'}`, async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-owner-wake-'))
    const watchDir = join(storage, 'watch')
    const real = await createNode({ storage, bootstrap: [] })
    const gate = Promise.withResolvers()
    const imports = []
    let unlock
    const node = Object.create(real, {
      accountKey: { value: '', writable: true },
      onVaultUnlock: {
        value: (fn) => {
          unlock = fn
        }
      }
    })
    node.put = async (meta, stream) => {
      imports.push(stream.path)
      if (stream.path.endsWith('busy.flac')) await gate.promise
      return real.put(meta, stream)
    }
    const files = ['staging', 'watch'].map((root) => {
      const dir = join(storage, root, 'album')
      mkdirSync(dir, { recursive: true })
      const name = `${root}.flac`
      writeFileSync(join(dir, name), root)
      writeFileSync(
        join(dir, '.peartube-owners.json'),
        JSON.stringify({ version: 1, owners: { [name]: 'A' } })
      )
      return join(dir, name)
    })
    const host = await createMirrorHost({
      storage,
      node,
      watchDir,
      mirrorChannel: false,
      pollIntervalMs: 0
    })
    t.after(async () => {
      gate.resolve()
      await host.close()
      await real.close()
      rmSync(storage, { recursive: true, force: true })
    })
    assert.deepEqual(imports, [])
    assert.equal(typeof unlock, 'function', 'the engine listens for unlock')
    node.accountKey = 'B'
    unlock()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(imports, [], 'another account cannot claim the files')
    let scan
    if (busy) {
      writeFileSync(join(watchDir, 'busy.flac'), 'ordinary')
      scan = host.run('watch-dir')
      await until(() => imports.length, 'ordinary watch import started')
    }
    node.accountKey = 'A'
    unlock()
    unlock()
    gate.resolve()
    await scan
    const owned = () => imports.filter((path) => files.includes(path))
    await until(() => owned().length === 2, 'both files imported after unlock', 2000)
    await until(
      () =>
        Object.keys(JSON.parse(readFileSync(join(storage, 'mirror-watch.json')))).length ===
        imports.length,
      'all appends recorded'
    )
    unlock()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(owned().sort(), files.sort())
  })
}

test('guest job lists do not report a locked account', async (t) => {
  const state = {
    node: { accountKey: '', status: () => ({ guest: true }) },
    mirror: { jobsReady: true, listProviderJobs: () => [] }
  }
  const request = await serveJobs(t, state)
  const commands = createPeerCommands(() => state)
  for (const answer of [
    (await request('jobs')).body,
    await commands.dispatchControl('jobs.list')
  ]) {
    assert.deepEqual(answer, { jobs: [], complete: true })
  }
})

test('locked job lists are redacted and incomplete until the matching account returns', async (t) => {
  const { node, options, jobId } = await interruptedSave(
    t,
    kinds.find((k) => k.name === 'youtube')
  )
  const session = Object.create(node, { accountKey: { value: '', writable: true } })
  const state = { node: session, fallbackJobs: () => [{ jobId: 'private' }] }
  const request = await serveJobs(t, state)
  const commands = createPeerCommands(() => state)
  state.mirror = await createMirrorHost({ ...options, node: session, mirrorChannel: false })
  t.after(() => state.mirror.close())
  for (const key of ['', 'B', node.accountKey, ' ', node.accountKey]) {
    session.accountKey = key
    const locked = !key.trim()
    for (const answer of [
      (await request('jobs')).body,
      await commands.dispatchControl('jobs.list')
    ]) {
      assert.equal(answer.complete, !locked, 'redaction is not an authoritative empty list')
      if (locked) assert.deepEqual(answer, { jobs: [], complete: false, locked: true })
      else
        assert.deepEqual(
          answer.jobs.map((job) => job.jobId),
          key === 'B' ? [] : [jobId]
        )
    }
    state.fallbackJobs = () => []
  }
})

test('a locked host resumes only the matching account on unlock', async (t) => {
  const kind = kinds.find((k) => k.name === 'youtube')
  const { node, options, jobId } = await interruptedSave(t, kind)
  const calls = []
  let unlock
  const session = Object.create(node, {
    accountKey: { value: '', writable: true },
    onVaultUnlock: {
      value: (fn) => {
        unlock = fn
        return () => {
          unlock = null
        }
      }
    }
  })
  const host = await createMirrorHost({
    ...options,
    node: session,
    mirrorChannel: false,
    ...kind.options({
      download(url, dir) {
        calls.push(session.accountKey)
        return fileDownload(url, dir)
      }
    })
  })
  try {
    assert.equal(host.getProviderJob(jobId), null)
    assert.equal(typeof unlock, 'function', 'the host listens for the account to unlock')
    session.accountKey = 'another-account'
    unlock()
    assert.equal(host.getProviderJob(jobId), null)
    assert.deepEqual(calls, [])
    session.accountKey = node.accountKey
    unlock()
    unlock()
    await until(
      () => host.getProviderJob(jobId)?.status === 'done',
      'unlock starts the matching job'
    )
    assert.deepEqual(
      calls,
      kind.payload.tracks.map(() => node.accountKey)
    )
  } finally {
    await host.close()
  }
  assert.equal(unlock, null)
})

for (const kind of kinds) {
  test(`${kind.name}: account changes during startup and placement keep the original save private`, async (t) => {
    const { name, payload } = kind
    const storage = mkdtempSync(join(tmpdir(), 'pt-job-account-'))
    const node = { accountKey: 'A' }
    const calls = []
    const placements = []
    const gate = Promise.withResolvers()
    const beforeMove = Promise.withResolvers()
    const move = Promise.withResolvers()
    const plugins = []
    const options = name === 'soulseek' ? await completingSoulseek(kind, calls) : {}
    const open = () => {
      const make =
        name === 'soulseek' ? createSoulseekPlugin : savers.find(([id]) => id === name)[1]
      const plugin = make({
        ...options,
        ...options.soulseekOpts,
        node,
        storage,
        download(url, dir) {
          calls.push(url)
          return fileDownload(url, dir)
        },
        async placeAndScan(place) {
          beforeMove.resolve()
          await move.promise
          place()
          placements.push(node.accountKey)
          return { items: [] }
        }
      })
      plugins.push(plugin)
      return plugin
    }
    t.after(async () => {
      gate.resolve()
      move.resolve()
      for (const p of plugins) await p.stop()
      rmSync(storage, { recursive: true, force: true })
    })
    const first = open()
    const waiting = rejection(() =>
      first.mirror({ ...payload, wait: true }, { node, waitForStartup: () => gate.promise })
    )
    const id = first.listJobs()[0]?.jobId
    assert.ok(id, 'A sees its queued job')
    node.accountKey = 'B'
    assert.deepEqual(
      first.listJobs(),
      [],
      'switching accounts hides the previous account before startup ends'
    )
    gate.resolve()
    assert.equal((await waiting)?.code, 'JOB_ACCOUNT_CHANGED')
    assert.deepEqual(calls, [])
    assert.deepEqual(first.listJobs(), [])
    assert.equal(first.cancelJob(id), null)
    await first.stop()
    const next = open()
    next.resumePersisted({ node })
    assert.equal(next.getJob(id), null)
    node.accountKey = ''
    next.wakeJobs({ node })
    await assert.rejects(next.mirror(payload, { node }), { status: 503 })
    assert.deepEqual(next.listJobs(), [])
    assert.deepEqual(calls, [])
    node.accountKey = 'A'
    next.wakeJobs({ node })
    await beforeMove.promise
    node.accountKey = 'B'
    move.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(placements, [])
    assert.equal(next.getJob(id), null)
    await next.stop()
    node.accountKey = 'A'
    const last = open()
    last.resumePersisted({ node })
    await until(() => last.getJob(id)?.status === 'done', 'A resumes its original job')
    assert.deepEqual(placements, ['A'])
    await last.stop()
    const file = join(storage, `${name}-jobs.json`)
    const state = JSON.parse(readFileSync(file))
    const [legacy] = state.jobs
    delete legacy.accountKey
    legacy.status = legacy.phase = 'queued'
    writeFileSync(file, JSON.stringify(state))
    const count = calls.length
    const old = open()
    old.resumePersisted({ node })
    assert.deepEqual(old.listJobs(), [
      {
        jobId: `${name}-recovery`,
        plugin: name,
        status: 'failed',
        phase: 'failed',
        error: 'This save has no account information. Recover it from the original account.'
      }
    ])
    await old.stop()
    assert.equal(calls.length, count)
    assert.deepEqual(JSON.parse(readFileSync(file)).jobs, [legacy])
  })
}

// The job list cannot be saved just before the import: the save fails with the reason and moves nothing. The next
// start finds the list as it was before the failed writes, runs the save again, and places the album once.
for (const [name, make] of savers) {
  test(
    `${name} save: a failed save of the job list before the import moves no file, and the restart places the album once`,
    { timeout: 30_000 },
    async (t) => {
      const storage = mkdtempSync(join(tmpdir(), `pt-jobs-unsaved-${name}-`))
      t.after(() => rmSync(storage, { recursive: true, force: true }))
      const file = join(storage, `${name}-jobs.json`)
      const { payload } = kinds.find((k) => k.name === name)
      let placements = 0
      const open = (download) =>
        make({
          storage,
          node: { accountKey: 'tester' },
          download,
          placeAndScan: async (place) => {
            place()
            placements++
            return { scanned: 0, ingested: 0, items: [] }
          }
        })
      // From the second download on, a folder holds the list's path: every write of the list fails.
      let held = null
      let downloads = 0
      const first = open(async (url, outDir) => {
        if (++downloads === 2) {
          held = readFileSync(file)
          rmSync(file)
          mkdirSync(join(file, 'blocked'), { recursive: true })
        }
        return fileDownload(url, outDir)
      })
      const outcome = await first.mirror({ ...payload, wait: true }).then(
        () => null,
        (err) => err
      )
      const [job] = first.listJobs()
      await first.stop()
      assert.ok(held, 'the job list was saved before its writes failed')
      assert.equal(placements, 0, 'no file moved after the failed save')
      assert.equal(job?.status, 'failed', 'the save fails with the reason')
      assert.match(outcome?.message || '', /could not be saved/)

      rmSync(file, { recursive: true })
      writeFileSync(file, held)
      clearStateFileBlock(file)
      const second = open(async (url, outDir) => fileDownload(url, outDir))
      t.after(() => second.stop())
      second.resumePersisted(null)
      await until(
        () => TERMINAL.has(second.getJob(job.jobId)?.status),
        `${name} save ends after the restart`
      )
      assert.equal(second.getJob(job.jobId).status, 'done', 'the restart runs the save again')
      assert.equal(placements, 1, 'the album was placed once')
    }
  )
}

// A provider's saves on one storage folder. `open(download)` starts an engine's plugin; `block()` makes every write of
// the job list fail from now on, and `crash()` ends that: the file reads as it was before the failed writes, as the
// next start finds it after the engine stopped without another write.
function saveEnv(t, name, make) {
  const storage = mkdtempSync(join(tmpdir(), `pt-jobs-write-${name}-`))
  const file = join(storage, `${name}-jobs.json`)
  const plugins = []
  t.after(async () => {
    for (const p of plugins) await p.stop()
    rmSync(storage, { recursive: true, force: true })
  })
  let held = null
  return {
    storage,
    payload: kinds.find((k) => k.name === name).payload,
    node: { accountKey: 'tester' },
    open(download, placeAndScan = null) {
      const plugin = make({ storage, download, placeAndScan, node: this.node })
      plugins.push(plugin)
      return plugin
    },
    block() {
      if (held) return
      assert.ok(existsSync(file), 'the job list is on disk before its writes fail')
      held = readFileSync(file)
      rmSync(file)
      mkdirSync(join(file, 'blocked'), { recursive: true })
    },
    crash() {
      rmSync(file, { recursive: true })
      writeFileSync(file, held)
      clearStateFileBlock(file)
    }
  }
}

const placeOnly = async (place) => {
  place()
  return { scanned: 0, ingested: 0, items: [] }
}

const rejection = async (start) => {
  try {
    await start()
    return null
  } catch (err) {
    return err
  }
}

// Fail only the parent sync immediately after publishing this list. Other files retain real durability.
async function failParentSync(file, action, when = () => true) {
  const { renameSync, fsyncSync } = fs
  let published = false
  let fired = false
  fs.renameSync = (src, dest) => {
    renameSync(src, dest)
    if (!fired && dest === file && when()) published = true
  }
  fs.fsyncSync = (fd) => {
    if (!published) return fsyncSync(fd)
    fired = true
    published = false
    throw Object.assign(new Error('parent sync failed'), { code: 'EIO' })
  }
  syncBuiltinESMExports()
  try {
    const result = await action()
    assert.ok(fired, 'the list was renamed before the injected sync failure')
    return result
  } finally {
    fs.renameSync = renameSync
    fs.fsyncSync = fsyncSync
    syncBuiltinESMExports()
  }
}

test('HTTP uncertain create and Cancel retain their visible IDs across restart without dispatching twice', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const file = join(env.storage, 'youtube-jobs.json')
  const stall = stallingDownloads()
  let plugin = env.open(stall.download)
  const state = {
    node: {},
    mirror: {
      run: (_name, payload) => plugin.mirror(payload),
      cancelProviderJob: (id) => plugin.cancelJob(id)
    }
  }
  const request = await serveJobs(t, state)
  const start = (payload) => request('plugins/youtube/run', 'POST', payload)
  const created = await failParentSync(file, () => start(env.payload))
  const id = created.body.jobId
  assert.equal(created.status, 503)
  assert.equal(created.body.code, 'JOB_DURABILITY_UNCERTAIN')
  assert.ok(id && created.body.error.includes(id))
  assert.equal((await start({ ...env.payload })).body.job.jobId, id)
  assert.equal(stall.calls.length, 1)
  await plugin.stop()
  plugin = env.open(stall.download)
  assert.equal((await start({ ...env.payload, jobId: id })).body.job.jobId, id)
  const pending = await start({ ...env.payload, jobId: id, wait: true })
  assert.equal(pending.status, 409)
  assert.equal(pending.body.code, 'JOB_PENDING')
  assert.equal(pending.body.jobId, id)
  plugin.resumePersisted()
  await until(() => stall.calls.length === 2, 'one resumed transfer')
  const cancelled = await failParentSync(file, () => request(`jobs/${id}`, 'DELETE'))
  assert.equal(cancelled.status, 503)
  assert.equal(cancelled.body.code, 'JOB_DURABILITY_UNCERTAIN')
  assert.equal(cancelled.body.jobId, id)
  assert.ok(cancelled.body.error.includes(id))
  assert.equal(plugin.getJob(id).status, 'cancelled')
  await plugin.stop()
  plugin = env.open(stall.download)
  assert.equal(plugin.getJob(id), null)
  assert.equal((await start({ ...env.payload, jobId: id })).status, 404)
  assert.equal(stall.calls.length, 2)
  const fresh = await start(env.payload)
  assert.equal(fresh.status, 200)
  assert.notEqual(fresh.body.job.jobId, id)
  assert.equal((await request(`jobs/${fresh.body.job.jobId}`, 'DELETE')).status, 200)
})

test('wait joins the real transfer; stable-ID retries cannot replay completed or removed saves', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const file = join(env.storage, 'youtube-jobs.json')
  const gate = Promise.withResolvers()
  let downloads = 0
  const download = async (...args) => {
    downloads++
    await gate.promise
    return fileDownload(...args)
  }
  const plugin = env.open(download, placeOnly)
  const payload = { ...env.payload, tracks: env.payload.tracks.slice(0, 1) }
  const wait = { ...payload, wait: true }
  const first = plugin.mirror(wait)
  const joined = plugin.mirror(wait)
  gate.resolve()
  const [a, b] = await Promise.all([first, joined])
  assert.equal(a.files, 1)
  assert.equal(b.jobId, a.jobId)
  assert.equal(downloads, 1)
  const err = await failParentSync(file, () => rejection(() => plugin.mirror(payload)))
  assert.equal(err?.code, 'JOB_DURABILITY_UNCERTAIN')
  const jobId = err.jobId
  assert.notEqual(jobId, a.jobId, 'a new intentional save gets its own ID')
  await until(() => plugin.getJob(jobId)?.status === 'done', 'the second save finishes')
  await plugin.stop()
  const next = env.open(download, placeOnly)
  const retry = await next.mirror({ ...payload, jobId })
  assert.equal(retry.job.status, 'done')
  assert.equal(retry.queued, false)
  await assert.rejects(next.mirror({ ...wait, jobId }), {
    status: 409,
    code: 'JOB_FINISHED',
    jobId
  })
  await assert.rejects(next.mirror({ ...payload, album: 'Different', jobId }), {
    status: 409,
    code: 'JOB_CONFLICT',
    jobId
  })
  const removed = await failParentSync(file, () => rejection(() => next.cancelJob(jobId)))
  assert.equal(removed?.code, 'JOB_DURABILITY_UNCERTAIN')
  assert.equal(next.getJob(jobId), null)
  const reopened = env.open(download, placeOnly)
  await assert.rejects(reopened.mirror({ ...payload, jobId }), { status: 404 })
  assert.equal(downloads, 2)
})

test('equivalent saves join only within one account', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const plugin = env.open(stallingDownloads().download)
  const a = { node: env.node }
  env.node.accountKey = 'one'
  const { job } = await plugin.mirror(env.payload, a)
  const { tracks, artist, album } = env.payload
  const retry = await plugin.mirror({ tracks, artist, album }, a)
  assert.equal(retry.job.jobId, job.jobId)
  env.node.accountKey = 'two'
  assert.notEqual((await plugin.mirror(env.payload, a)).job.jobId, job.jobId)
  await assert.rejects(plugin.mirror({ ...env.payload, jobId: job.jobId }, a), { status: 404 })
})

test('an uncertain importing marker cannot permit placement', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const file = join(env.storage, 'youtube-jobs.json')
  let placed = false
  const plugin = env.open(fileDownload, async (place) => {
    place()
    placed = true
  })
  const err = await failParentSync(
    file,
    () => rejection(() => plugin.mirror({ ...env.payload, wait: true })),
    () => JSON.parse(readFileSync(file)).jobs[0].phase === 'importing'
  )
  assert.match(err?.message || '', /no file was moved/)
  assert.equal(placed, false)
})

// Cancel holds only once the job list is saved. A Cancel whose save fails is an error, and the job runs on, as the
// file still has it; a restart then lists it running. A Cancel that is saved ends the job for good.
for (const [name, make] of savers) {
  test(`${name} save: Cancel fails when the job list cannot be saved, and a restart agrees with it`, async (t) => {
    const env = saveEnv(t, name, make)
    const stall = stallingDownloads()
    const first = env.open(stall.download)
    const { jobId } = (await first.mirror(env.payload)).job
    await until(() => stall.calls.length >= 1, 'the download runs')
    env.block()
    assert.throws(
      () => first.cancelJob(jobId),
      (err) => err.status === 503 && /not cancelled/.test(err.message),
      'Cancel fails when its save fails'
    )
    assert.equal(first.getJob(jobId).status, 'transferring', 'the job runs on')

    env.crash()
    const second = env.open(stallingDownloads().download)
    assert.equal(second.getJob(jobId)?.status, 'queued', 'the restart lists the job to run again')
    assert.equal(second.cancelJob(jobId).status, 'cancelled', 'a Cancel that is saved works')
    const third = env.open(stallingDownloads().download)
    assert.equal(third.getJob(jobId), null, 'a saved Cancel ends the job across a restart')
  })
}

// The engine closes (a restart) while a save waits behind another: the file keeps it queued, to run at the next
// start. A Cancel that arrives during the close fails and changes nothing, so it never reports a cancel the file
// does not hold.
for (const [name, make] of savers) {
  test(`${name} save: Cancel during the close fails and the file still has the save queued`, async (t) => {
    const env = saveEnv(t, name, make)
    const stall = stallingDownloads()
    const first = env.open(stall.download)
    await first.mirror(env.payload)
    const { jobId } = (await first.mirror({ ...env.payload, album: 'Second' })).job
    await until(() => stall.calls.length >= 1, 'the first save downloads')
    assert.equal(first.getJob(jobId).status, 'queued', 'the second save waits')
    const closing = first.stop()
    assert.throws(
      () => first.cancelJob(jobId),
      (err) => err.status === 503 && /closing/.test(err.message),
      'Cancel fails while the engine closes'
    )
    await closing
    const saved = JSON.parse(readFileSync(join(env.storage, `${name}-jobs.json`), 'utf8'))
    assert.equal(
      saved.jobs.find((j) => j.jobId === jobId)?.status,
      'queued',
      'the file still has it queued'
    )
  })
}

test('a removal of a finished save fails when the job list cannot be saved', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const first = env.open(async (url, outDir) => fileDownload(url, outDir), placeOnly)
  const { jobId } = await first.mirror({ ...env.payload, wait: true })
  env.block()
  assert.throws(
    () => first.cancelJob(jobId),
    (err) => err.status === 503 && /not removed/.test(err.message),
    'the removal fails when its save fails'
  )
  assert.equal(first.getJob(jobId)?.status, 'done', 'the job stays listed, as the file has it')
})

test('a new save fails when the job list cannot be saved, and nothing starts', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const first = env.open(async (url, outDir) => fileDownload(url, outDir), placeOnly)
  await first.mirror({ ...env.payload, wait: true })
  const calls = []
  const second = env.open(async (url, outDir) => {
    calls.push(url)
    return fileDownload(url, outDir)
  }, placeOnly)
  env.block()
  const err = await rejection(() => second.mirror({ ...env.payload, album: 'Other' }))
  assert.equal(err?.status, 503, 'the request fails when its job is not saved')
  assert.match(err?.message || '', /not started/)
  assert.equal(second.listJobs().length, 1, 'only the saved job is listed')
  await sleep(50)
  assert.deepEqual(calls, [], 'no download started')
})

// A failure that the list cannot record: the file still lists the save to run, so its error says the next start runs
// it again, and the next start does.
test('a failed save whose failure cannot be saved says that the next start runs it again', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const first = env.open(async () => {
    env.block()
    throw new Error('gone')
  }, placeOnly)
  const { jobId } = (await first.mirror(env.payload)).job
  await until(() => TERMINAL.has(first.getJob(jobId)?.status), 'the save ends')
  const job = first.getJob(jobId)
  assert.equal(job.status, 'failed')
  assert.match(
    job.error || '',
    /next start runs the save again/,
    'the error says what a restart does'
  )

  env.crash()
  const second = env.open(stallingDownloads().download)
  assert.equal(
    second.getJob(jobId)?.status,
    'queued',
    'the next start runs it again, as the error said'
  )
})

// A save that placed its files but whose end cannot be saved: the file has it importing, which the next start ends
// as failed. It fails now with the reason, and the next start lists it failed too.
test('a done save whose end cannot be saved fails, as the next start shows it', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const first = env.open(
    async (url, outDir) => fileDownload(url, outDir),
    async (place) => {
      place()
      env.block()
      return { scanned: 0, ingested: 0, items: [] }
    }
  )
  const err = await rejection(() => first.mirror({ ...env.payload, wait: true }))
  const [job] = first.listJobs()
  assert.ok(err, 'the save does not report done')
  assert.match(err.message, /files were placed/)
  assert.equal(job.status, 'failed')

  env.crash()
  const second = env.open(stallingDownloads().download)
  assert.equal(
    second.getJob(job.jobId)?.status,
    job.status,
    'the next start shows it as this engine did'
  )
})

// Pause an import after placement, not the download: its result must still be recorded during a normal drain.
async function drainingImport(env) {
  const gate = Promise.withResolvers()
  const first = env.open(fileDownload, async (place) => {
    place()
    await gate.promise
    return { scanned: 0, ingested: 0, items: [] }
  })
  const { job } = await first.mirror(env.payload)
  await until(() => first.getJob(job.jobId)?.phase === 'importing', 'the first import starts')
  const closing = first.stop()
  return async () => {
    gate.resolve()
    await closing
    return job.jobId
  }
}

test('a draining import cannot overwrite its successor or retire its writer', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const finish = await drainingImport(env)
  const next = env.open(stallingDownloads().download)
  const { job } = await next.mirror({ ...env.payload, album: 'New' })
  await finish()
  const file = join(env.storage, 'youtube-jobs.json')
  assert.ok(existsSync(file), 'the new save is persisted')
  const listed = () =>
    JSON.parse(readFileSync(file, 'utf8')).jobs.some((j) => j.jobId === job.jobId)
  assert.ok(listed(), 'the new save survives the old import')
  next.cancelJob(job.jobId)
  assert.equal(listed(), false, 'the successor still owns the file')
})

test('a failed replacement and a separate store leave a draining import able to finish', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const finish = await drainingImport(env)
  try {
    env.block()
    env.open(fileDownload)
    env.crash()
    saveEnv(t, 'youtube', savers[0][1]).open(fileDownload)
  } finally {
    await finish()
  }
  const next = env.open(fileDownload)
  assert.equal(next.listJobs()[0]?.status, 'done', 'the completed import survives restart')
})

test('a late import receipt after host shutdown cannot replace the next list', async (t) => {
  const env = saveEnv(t, 'youtube', savers[0][1])
  const node = await createNode({ storage: env.storage, bootstrap: [] })
  const receipt = Promise.withResolvers()
  let appending = false
  node.append = () => {
    appending = true
    return receipt.promise
  }
  const host = await createMirrorHost({
    storage: env.storage,
    node,
    acquirer: null,
    mirrorChannel: false,
    pollIntervalMs: 0,
    announceTimeoutMs: 10,
    youtube: { info: async () => ({}), download: fileDownload }
  })
  try {
    await host.run('youtube', { ...env.payload, tracks: env.payload.tracks.slice(0, 1) })
    await until(() => appending, 'the channel write starts')
    await host.close()
    const [old] = host.listProviderJobs(['youtube'])
    assert.equal(old.phase, 'importing', 'the receipt is outstanding after shutdown')
    const next = env.open(stallingDownloads().download)
    const { job } = await next.mirror({ ...env.payload, album: 'New' })
    receipt.resolve()
    await until(() => TERMINAL.has(listed(host, old.jobId)?.status), 'the old receipt lands')
    await next.stop()
    const reopened = env.open(fileDownload)
    assert.ok(reopened.getJob(job.jobId), 'the next save survives the old receipt')
  } finally {
    receipt.resolve()
    await host.close()
    await node.close()
  }
})

// A save that may have placed files when the engine closed never runs again (it would place a second copy): it ends
// failed, with the reason, and the next start lists it so.
test('a save that was importing its files at the restart ends failed with the reason and does not run again', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-jobs-placing-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const node = { accountKey: 'tester' }
  const first = createSaveJobs({ onchange: null, storage, name: 'youtube', node })
  const job = {
    jobId: 'job-placing',
    accountKey: node.accountKey,
    plugin: 'youtube',
    status: 'announcing',
    phase: 'importing',
    created: Date.now(),
    bytes: 10,
    progressAt: Date.now(),
    controller: { aborted: false, onabort: null }
  }
  first.add(job, { artist: 'Artist', album: 'Album', tracks: [] })
  first.abortAll()

  const second = createSaveJobs({ onchange: null, storage, name: 'youtube', node })
  const starts = []
  second.resume?.((request) => starts.push(request))
  const listedJob = second.listJobs().find((j) => j.jobId === 'job-placing')
  assert.ok(listedJob, 'the restarted engine lists the save')
  assert.equal(listedJob.status, 'failed')
  assert.match(listedJob.error || '', /closed/)
  assert.deepEqual(starts, [], 'the save does not run again')
})
