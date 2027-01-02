import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import b4a from 'b4a'
import Hyperblobs from 'hyperblobs'
import createTestnet from 'hyperdht/testnet.js'
import { createAcquirer } from '../src/acquire.js'
import { createNode } from '../src/index.js'
import { closeHttpServer, parseByteRange, sleep, until } from './helpers/common.mjs'

process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'

const BLOCK = 512 * 1024
const BATCH = 16 * BLOCK
const FILE = randomBytes(24 * 1024 * 1024 + 12345)
const WANT = createHash('sha256').update(FILE).digest('hex')
const BIG = randomBytes(96 * 1024 * 1024 + 12345)
const WANT_BIG = createHash('sha256').update(BIG).digest('hex')
const CHECKPOINT = 64 * 1024 * 1024

async function serveFilm(
  bodyOrState,
  etag,
  {
    chunk = 64 * 1024,
    delay = 4,
    instant = false,
    path = '/dld/fixture?filename=Fixture%20(2026).mkv'
  } = {}
) {
  const seen = { bytes: 0, ranges: [], ifRanges: [], requests: [] }
  const server = createServer((req, res) => {
    const body = Buffer.isBuffer(bodyOrState) ? bodyOrState : bodyOrState.body
    const tag = Buffer.isBuffer(bodyOrState) ? etag : bodyOrState.etag
    const parsed = parseByteRange(req.headers.range, body.length)
    const start = parsed ? parsed.start : 0
    const end = parsed ? parsed.end : body.length - 1
    const ifRange = req.headers['if-range'] || null
    seen.ranges.push(start)
    seen.ifRanges.push(ifRange)
    seen.requests.push({ start, ifRange })
    res.writeHead(parsed ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'content-length': String(Math.max(0, end - start + 1)),
      'accept-ranges': 'bytes',
      ...(tag ? { etag: tag } : {}),
      ...(parsed ? { 'content-range': `bytes ${start}-${end}/${body.length}` } : {})
    })
    if (instant) return res.end(body.subarray(start, end + 1))
    let at = start
    const pump = () => {
      if (res.destroyed || at > end) return res.end()
      const next = Math.min(at + chunk, end + 1)
      seen.bytes += next - at
      res.write(body.subarray(at, next))
      at = next
      setTimeout(pump, delay)
    }
    pump()
    req.on('close', () => {
      res.destroyed = true
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, seen, url: `http://127.0.0.1:${server.address().port}${path}` }
}

const makeJobRecord = (overrides) => ({
  plugin: 'http-acquire',
  channel: true,
  private: false,
  status: 'queued',
  created: Date.now(),
  ...overrides
})

const readStoredBlob = async (pub, jobsFile) => {
  const { announce } = JSON.parse(readFileSync(jobsFile, 'utf8'))[0]
  const core = await pub.blobCore(announce.blobs)
  return new Hyperblobs(core, { blockSize: BLOCK }).get(announce.blob)
}

const waitJobDone = (acq, label, timeout = 120_000, allowFail = () => false) =>
  until(
    () => {
      const job = acq.list()[0]
      if (job?.status === 'failed' && !allowFail(job))
        throw new Error(`${label} failed: ${job.error}`)
      return job?.status === 'done' ? job : null
    },
    timeout,
    label
  )

test(
  'an interrupted acquisition resumes from the core, not from byte 0',
  { timeout: 180_000 },
  async () => {
    const body = BIG
    const film = await serveFilm(body, '"resume-fixture"', {
      path: '/dld/fixture?filename=Resume%20Me%20(2026).mkv'
    })
    const { seen: served, url } = film

    const testnet = await createTestnet(2)
    const storage = mkdtempSync(join(tmpdir(), 'peartube-resume-'))
    const jobsFile = join(storage, 'jobs.json')
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })

    try {
      let acq = createAcquirer(pub, jobsFile, {
        concurrency: 1,
        defaultChannel: true,
        retryDelay: 0
      })
      acq.add({ id: 'imdb:tt9900001', title: 'Resume Me 2026', source: { url } })

      const killedAt = await until(
        () => {
          const job = acq.list()[0]
          return job?.bytes >= 70 * 1024 * 1024 ? job.bytes : 0
        },
        60_000,
        'the first blocks to land'
      )
      acq.close()
      await until(
        () => acq.list()[0]?.status === 'failed',
        30_000,
        'the interrupted attempt to settle'
      )

      const saved = JSON.parse(readFileSync(jobsFile, 'utf8'))[0]
      assert.ok(saved.store, 'the job keeps its core name across a restart')
      assert.equal(saved.source?.url, url, 'the source survives so the job can continue')
      assert.ok(saved.hashState, 'the running sha256 state is checkpointed with the job')
      assert.ok(saved.hashBytes >= CHECKPOINT, `the checkpoint covers ${saved.hashBytes} bytes`)
      const sodium = (await import('sodium-native')).default
      const st = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
      st.set(b4a.from(saved.hashState, 'base64'))
      sodium.crypto_hash_sha256_update(st, body.subarray(saved.hashBytes))
      const dg = b4a.alloc(sodium.crypto_hash_sha256_BYTES)
      sodium.crypto_hash_sha256_final(st, dg)
      assert.equal(
        b4a.toString(dg, 'hex'),
        WANT_BIG,
        'the saved state continues into the whole film digest'
      )
      const firstRunBytes = served.bytes
      assert.ok(firstRunBytes < body.length, 'the first attempt must not have finished')

      await pub.close()
      pub = await createNode({ storage, bootstrap: testnet.bootstrap })

      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      const done = await waitJobDone(acq, 'the resumed job to finish')

      const resumedAt = served.ranges.find((start) => start > 0)
      assert.ok(resumedAt, 'the second attempt asked for a Range, not the whole file')
      assert.equal(resumedAt % BLOCK, 0, 'resume lands on a block boundary')
      assert.equal(
        served.ifRanges.find(Boolean),
        '"resume-fixture"',
        'the resume proves it is the same file with If-Range'
      )
      assert.ok(
        resumedAt >= BATCH && resumedAt <= killedAt,
        `resumed at ${resumedAt} after ~${killedAt} bytes`
      )
      assert.ok(
        served.bytes < body.length + BATCH,
        `served ${served.bytes} bytes for a ${body.length}-byte film`
      )
      assert.equal(done.size, body.length)
      assert.equal(done.sha256, WANT_BIG, 'the resumed file hashes as the whole film')

      const stored = await readStoredBlob(pub, jobsFile)
      assert.equal(stored.length, body.length)
      assert.ok(b4a.equals(stored, body), 'the stored media is byte-identical to the source')
    } finally {
      await Promise.allSettled([pub.close(), closeHttpServer(film.server), testnet.destroy()])
    }
  }
)

test(
  'a rotated source is fetched again, never stitched to the old half',
  { timeout: 180_000 },
  async () => {
    const OTHER = randomBytes(FILE.length)
    const state = { body: FILE, etag: '"v1"' }
    const film = await serveFilm(state, null, {
      delay: 8,
      path: '/dld/fixture?filename=Rotated%20(2026).mkv'
    })
    const {
      url,
      seen: { requests: ranges }
    } = film

    const testnet = await createTestnet(2)
    const storage = mkdtempSync(join(tmpdir(), 'peartube-rotate-'))
    const jobsFile = join(storage, 'jobs.json')
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })

    try {
      let acq = createAcquirer(pub, jobsFile, {
        concurrency: 1,
        defaultChannel: true,
        retryDelay: 20
      })
      acq.add({ id: 'imdb:tt9900003', title: 'Rotated 2026', source: { url } })
      await until(
        () => (acq.list()[0]?.bytes || 0) >= 22 * BLOCK,
        60_000,
        'the first blocks to land'
      )
      acq.close()
      await until(
        () => acq.list()[0]?.status === 'failed',
        30_000,
        'the interrupted attempt to settle'
      )

      state.body = OTHER
      state.etag = '"v2"'
      await pub.close()
      pub = await createNode({ storage, bootstrap: testnet.bootstrap })

      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 20 })
      const done = await waitJobDone(
        acq,
        'the rotated source to land intact',
        120_000,
        (j) => j.attempts <= 1
      )

      assert.equal(
        done.sha256,
        createHash('sha256').update(OTHER).digest('hex'),
        'the film is the new encode, whole'
      )
      assert.equal(done.size, OTHER.length)
      assert.ok(
        ranges.some((r) => r.ifRange === '"v1"'),
        'the resume offered the old validator'
      )
      assert.ok(
        ranges.some((r) => r.start === 0 && r.ifRange === null),
        'the mismatched half was thrown away and refetched'
      )
    } finally {
      await Promise.allSettled([pub.close(), closeHttpServer(film.server), testnet.destroy()])
    }
  }
)

test(
  'a core that finished without announcing is announced, not re-downloaded',
  { timeout: 120_000 },
  async () => {
    const storage = mkdtempSync(join(tmpdir(), 'peartube-complete-'))
    const jobsFile = join(storage, 'jobs.json')
    const testnet = await createTestnet(2)
    const store = 'video:0123456789abcdef0123456789abcdef'
    let requests = 0
    const server = createServer((req, res) => {
      requests++
      res.writeHead(500)
      res.end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/dld/complete?filename=Complete%20(2026).mkv`
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })

    try {
      await pub.put(
        { id: 'imdb:tt9900004', title: 'Complete 2026', store, expectedSize: FILE.length },
        Readable.from([FILE])
      )
      await pub.close()
      writeFileSync(
        jobsFile,
        JSON.stringify([
          makeJobRecord({
            jobId: 'complete-job',
            id: 'imdb:tt9900004',
            title: 'Complete 2026',
            store,
            total: FILE.length,
            bytes: FILE.length,
            source: { url, headers: {}, page: false }
          })
        ])
      )

      pub = await createNode({ storage, bootstrap: testnet.bootstrap })
      const acq = createAcquirer(pub, jobsFile, {
        concurrency: 1,
        defaultChannel: true,
        retryDelay: 20
      })
      const done = await waitJobDone(acq, 'the finished core to be announced', 60_000)

      assert.equal(requests, 0, 'a finished core never touches the source again')
      assert.equal(done.sha256, WANT)
      assert.equal(done.size, FILE.length)
      const stored = await readStoredBlob(pub, jobsFile)
      assert.ok(b4a.equals(stored, FILE), 'the announced media is the whole film')
    } finally {
      await Promise.allSettled([pub.close(), closeHttpServer(server), testnet.destroy()])
    }
  }
)

test('a checkpoint behind the core folds the gap in byte order', { timeout: 120_000 }, async () => {
  const FULL = randomBytes(48 * 1024 * 1024 + 999)
  const HALF = 48 * BLOCK
  const WANT_FULL = createHash('sha256').update(FULL).digest('hex')
  const storage = mkdtempSync(join(tmpdir(), 'peartube-fold-'))
  const jobsFile = join(storage, 'jobs.json')
  const store = 'video:fedcba9876543210fedcba9876543210'
  const film = await serveFilm(FULL, null, {
    instant: true,
    path: '/dld/fold?filename=Folded%20(2026).mkv'
  })
  const {
    url,
    seen: { ranges }
  } = film
  const testnet = await createTestnet(2)
  let pub = await createNode({ storage, bootstrap: testnet.bootstrap })

  try {
    await pub.put(
      { id: 'imdb:tt9900005', title: 'Folded 2026', store, expectedSize: HALF },
      Readable.from([FULL.subarray(0, HALF)])
    )
    await pub.close()
    writeFileSync(
      jobsFile,
      JSON.stringify([
        makeJobRecord({
          jobId: 'fold-job',
          id: 'imdb:tt9900005',
          title: 'Folded 2026',
          store,
          total: FULL.length,
          bytes: HALF,
          source: { url, headers: {}, page: false }
        })
      ])
    )

    pub = await createNode({ storage, bootstrap: testnet.bootstrap })
    const acq = createAcquirer(pub, jobsFile, {
      concurrency: 1,
      defaultChannel: true,
      retryDelay: 20
    })
    const done = await waitJobDone(acq, 'the half-stored film to finish', 90_000)

    assert.deepEqual(ranges, [HALF], 'only the missing half was fetched')
    assert.equal(done.sha256, WANT_FULL, 'the folded prefix and the tail hash in byte order')
    const stored = await readStoredBlob(pub, jobsFile)
    assert.ok(b4a.equals(stored, FULL), 'the stored media is the whole film')
  } finally {
    await Promise.allSettled([pub.close(), closeHttpServer(film.server), testnet.destroy()])
  }
})

test(
  'a job left announcing is announced instead of wedging the acquirer',
  { timeout: 120_000 },
  async () => {
    const storage = mkdtempSync(join(tmpdir(), 'peartube-announcing-'))
    const jobsFile = join(storage, 'jobs.json')
    const testnet = await createTestnet(2)
    const store = 'video:aaaabbbbccccddddaaaabbbbccccdddd'
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })

    try {
      const announce = await pub.put(
        { id: 'imdb:tt9900006', title: 'Announcing 2026', store, expectedSize: FILE.length },
        Readable.from([FILE])
      )
      await pub.close()
      writeFileSync(
        jobsFile,
        JSON.stringify([
          makeJobRecord({
            jobId: 'announcing-job',
            id: 'imdb:tt9900006',
            title: 'Announcing 2026',
            status: 'announcing',
            store,
            total: FILE.length,
            bytes: FILE.length,
            announce,
            source: null
          })
        ])
      )

      pub = await createNode({ storage, bootstrap: testnet.bootstrap })
      const acq = createAcquirer(pub, jobsFile, {
        concurrency: 1,
        defaultChannel: true,
        retryDelay: 20
      })
      await sleep(200)
      const done = await waitJobDone(acq, 'the announcing job to be appended', 60_000)

      assert.equal(done.sha256, WANT)
      assert.equal(done.size, FILE.length)
      acq.close()
    } finally {
      await Promise.allSettled([pub.close(), testnet.destroy()])
    }
  }
)

test(
  'a crash after the first batch resumes with the size the source gave',
  { timeout: 180_000 },
  async () => {
    const body = BIG
    const film = await serveFilm(body, '"early-fixture"')
    const testnet = await createTestnet(2)
    const storage = mkdtempSync(join(tmpdir(), 'peartube-early-'))
    const jobsFile = join(storage, 'jobs.json')
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })
    let acq = null

    try {
      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      acq.add({ id: 'imdb:tt9900007', title: 'Early 2026', source: { url: film.url } })
      const killedAt = await until(
        () => {
          const job = acq.list()[0]
          return job?.bytes >= 3 * BATCH ? job.bytes : 0
        },
        60_000,
        'the first batches to be written'
      )

      const crashing = JSON.parse(readFileSync(jobsFile, 'utf8'))[0]
      acq.close()
      await until(
        () => acq.list()[0]?.status === 'failed',
        30_000,
        'the interrupted attempt to settle'
      )

      assert.ok(killedAt < CHECKPOINT, `killed at ${killedAt}, before the first hash checkpoint`)
      assert.equal(crashing.total, body.length, 'the size the source announced is durable')
      assert.equal(crashing.etag, '"early-fixture"', 'so is the validator a resume must offer')
      assert.ok(!crashing.hashState, 'no hash checkpoint had been taken yet')

      await pub.close()
      pub = await createNode({ storage, bootstrap: testnet.bootstrap })
      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      const done = await waitJobDone(acq, 'the film to finish after the early crash')

      assert.equal(done.size, body.length)
      assert.equal(done.sha256, WANT_BIG, 'the resumed film hashes whole')
      const resumedAt = film.seen.ranges.find((start) => start > 0)
      assert.ok(resumedAt > 0 && resumedAt < body.length, `resumed at ${resumedAt}`)
      assert.equal(
        film.seen.ranges.filter((start) => start === body.length).length,
        0,
        'never asked for bytes past the end'
      )
      assert.equal(film.seen.ifRanges.find(Boolean), '"early-fixture"')
    } finally {
      acq?.close()
      await Promise.allSettled([pub.close(), closeHttpServer(film.server), testnet.destroy()])
    }
  }
)

test(
  'cancelling a queued job purges the core it had already written',
  { timeout: 120_000 },
  async () => {
    const storage = mkdtempSync(join(tmpdir(), 'peartube-cancel-'))
    const jobsFile = join(storage, 'jobs.json')
    const testnet = await createTestnet(2)
    const store = 'video:ccccddddeeeeffffccccddddeeeeffff'
    const HALF = 32 * BLOCK
    const stall = createServer(() => {})
    await new Promise((resolve) => stall.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${stall.address().port}/dld/stall?filename=Stall%20(2026).mkv`
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })
    let acq = null

    try {
      await assert.rejects(
        pub.put(
          { id: 'imdb:tt9900008', title: 'Cancelled 2026', store, expectedSize: BIG.length },
          Readable.from([BIG.subarray(0, HALF)])
        )
      )
      await pub.close()
      writeFileSync(
        jobsFile,
        JSON.stringify([
          makeJobRecord({
            jobId: 'blocker',
            id: 'imdb:tt9900009',
            title: 'Blocker 2026',
            store: 'video:99998888777766669999888877776666',
            total: BIG.length,
            bytes: 0,
            source: { url, headers: {}, page: false }
          }),
          makeJobRecord({
            jobId: 'queued-cancel',
            id: 'imdb:tt9900008',
            title: 'Cancelled 2026',
            store,
            total: BIG.length,
            bytes: HALF,
            source: { url, headers: {}, page: false }
          })
        ])
      )

      pub = await createNode({ storage, bootstrap: testnet.bootstrap })
      const dropped = []
      const realDrop = pub.dropStore
      pub.dropStore = (name) => {
        dropped.push(name)
        return realDrop(name)
      }
      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      await until(
        () => acq.list().find((job) => job.jobId === 'blocker')?.status === 'running',
        15_000,
        'the blocker to take the slot'
      )
      assert.equal(acq.get('queued-cancel').status, 'queued')

      const core = pub.store.get({ name: store, active: false })
      await core.ready()
      assert.equal(core.byteLength, HALF, 'the half from the earlier attempt is on disk')

      acq.cancel('queued-cancel')
      assert.deepEqual(dropped, [store], 'the cancelled job dropped its core')
      await until(() => core.byteLength === 0, 15_000, 'the half-written core to be purged')
    } finally {
      acq?.close()
      await Promise.allSettled([pub.close(), closeHttpServer(stall), testnet.destroy()])
    }
  }
)

test(
  'a checkpoint never covers bytes the core has not committed',
  { timeout: 180_000 },
  async () => {
    const body = BIG
    const film = await serveFilm(body, '"checkpoint-fixture"')
    const testnet = await createTestnet(2)
    const storage = mkdtempSync(join(tmpdir(), 'peartube-checkpoint-'))
    const jobsFile = join(storage, 'jobs.json')
    let pub = await createNode({ storage, bootstrap: testnet.bootstrap })
    let acq = null

    const probes = new Map()
    const committed = (name) => {
      if (!probes.has(name)) probes.set(name, pub.store.get({ name, active: false }))
      return probes.get(name).byteLength
    }
    const observed = []
    const realPut = pub.put
    pub.put = (meta, source, onData) => {
      const inner = meta.onHashState
      return realPut(
        {
          ...meta,
          onHashState: (state, bytes) => {
            observed.push({ bytes, committed: committed(meta.store) })
            inner?.(state, bytes)
          }
        },
        source,
        onData
      )
    }

    try {
      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      acq.add({ id: 'imdb:tt9900010', title: 'Checkpoint 2026', source: { url: film.url } })
      const store = acq.list()[0].store
      await until(
        () => committed(store) >= CHECKPOINT + 4 * BLOCK,
        90_000,
        'the core to commit past the first checkpoint'
      )
      acq.close()
      await until(
        () => acq.list()[0]?.status === 'failed',
        30_000,
        'the interrupted attempt to settle'
      )

      const crashing = JSON.parse(readFileSync(jobsFile, 'utf8'))[0]
      const committedAtKill = committed(store)
      assert.ok(observed.length >= 1, 'the run checkpointed its hash at all')
      for (const seen of observed) {
        assert.ok(
          seen.bytes <= seen.committed,
          `a checkpoint at ${seen.bytes} ran ahead of the ${seen.committed} bytes the core held`
        )
      }
      assert.ok(crashing.hashState, 'the checkpoint survives the crash')
      assert.ok(
        crashing.hashBytes <= committedAtKill,
        `checkpoint ${crashing.hashBytes} is behind the core's ${committedAtKill}`
      )
      assert.ok(
        committedAtKill - crashing.hashBytes <= BATCH + 2 * BLOCK,
        `the resume folds ${committedAtKill - crashing.hashBytes} bytes, not one batch`
      )

      await pub.close()
      pub = await createNode({ storage, bootstrap: testnet.bootstrap })
      acq = createAcquirer(pub, jobsFile, { concurrency: 1, defaultChannel: true, retryDelay: 0 })
      const done = await waitJobDone(acq, 'the film to finish from the committed checkpoint')

      assert.equal(done.size, body.length)
      assert.equal(done.sha256, WANT_BIG, 'the folded prefix and tail hash whole')
    } finally {
      acq?.close()
      await Promise.allSettled([pub.close(), closeHttpServer(film.server), testnet.destroy()])
    }
  }
)
