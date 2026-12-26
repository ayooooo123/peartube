// A relay that restarts inside an announce backoff must still announce. jobs.json kept the dead process's retryAt,
// next() skipped the job until that time, and nothing in the new process ever woke it again (network.test.js hung).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcquirer } from '../src/acquire.js'
import { joinedWrites } from '../src/announce-within.js'

// One acquirer with one slot over the given saved jobs. `put` and `append` wait until the test settles them, so each
// run ends where the test says; Date is mocked, so each announce backoff ends where the test says.
function oneSlot(t, records) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  const jobsFile = join(mkdtempSync(join(tmpdir(), 'peartube-acquire-fair-')), 'jobs.json')
  writeFileSync(
    jobsFile,
    JSON.stringify(
      records.map(({ jobId, status }, i) => ({
        jobId,
        id: `imdb:tt990010${i}`,
        title: jobId,
        plugin: 'http-acquire',
        channel: true,
        status,
        created: 1_000_000,
        ...(status === 'announcing'
          ? {
              announce: {
                type: 'announce',
                id: jobId,
                size: 1,
                sha256: '2'.repeat(64),
                blobs: '6'.repeat(64),
                blob: { blockOffset: i }
              }
            }
          : { source: { url: `https://example.invalid/${jobId}.mp4` } })
      }))
    )
  )
  const calls = []
  const pending = new Map()
  const wait = (key) =>
    new Promise((resolve, reject) => {
      calls.push(key)
      pending.set(key, { resolve, reject })
    })
  const node = {
    closing: false,
    append: (op) => wait(`append ${op.id}`),
    put: (meta) => wait(`put ${meta.title}`)
  }
  const done = []
  const acq = createAcquirer(node, jobsFile, {
    concurrency: 1,
    retryDelay: 0,
    onDone: (job) => done.push(job.jobId)
  })
  t.after(() => acq.close())
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  // Lands the write that waits on `key`.
  const land = async (key) => {
    assert.ok(pending.has(key), `${key} runs: ${calls.join(', ')}`)
    pending.get(key).resolve()
    pending.delete(key)
    for (let i = 0; i < 5; i++) await settle()
  }
  // Ends the run that waits on `key` with an error, then lets the acquirer pick the next job.
  const fail = async (key) => {
    assert.ok(pending.has(key), `${key} runs: ${calls.join(', ')}`)
    pending.get(key).reject(new Error(`${key} failed`))
    pending.delete(key)
    for (let i = 0; i < 5; i++) await settle()
  }
  return { acq, calls, done, fail, land, settle, tick: (ms) => t.mock.timers.tick(ms) }
}

test('two stalled announces that take turns leave the one slot to a queued download', async (t) => {
  const { calls, fail, settle, tick } = oneSlot(t, [
    { jobId: 'a', status: 'announcing' },
    { jobId: 'b', status: 'announcing' },
    { jobId: 'c', status: 'queued' }
  ])
  await settle()
  assert.deepEqual(calls, ['append a'])
  // Each announce attempt ends after its 3 s backoff of the other one ran out.
  tick(3_100)
  await fail('append a')
  tick(3_100)
  if (calls.at(-1) === 'append b') await fail('append b')
  assert.ok(calls.includes('put c'), `the queued download ran: ${calls.join(', ')}`)
  assert.deepEqual(calls.slice(0, 2), ['append a', 'put c'], 'right after the first announce')
})

// Two announces that never land each ended an attempt after the other's 3 s backoff ran out. The first ready announce
// in the list always got the slot, so the two took every turn, and a third ready announce never ran.
test('two stalled announces that take turns leave the one slot to a third announce', async (t) => {
  const { calls, fail, settle, tick } = oneSlot(t, [
    { jobId: 'a', status: 'announcing' },
    { jobId: 'b', status: 'announcing' },
    { jobId: 'c', status: 'announcing' }
  ])
  await settle()
  for (const key of ['append a', 'append b']) {
    tick(3_100)
    await fail(key)
  }
  assert.deepEqual(
    calls,
    ['append a', 'append b', 'append c'],
    'c goes before a gets a second turn'
  )
  tick(3_100)
  await fail('append c')
  assert.deepEqual(calls.slice(3), ['append a'], 'then the turns go round again')
})

test('a long queue of downloads leaves the one slot to an announce whose backoff ran out', async (t) => {
  const { calls, fail, settle, tick } = oneSlot(t, [
    { jobId: 'a', status: 'announcing' },
    { jobId: 'q1', status: 'queued' },
    { jobId: 'q2', status: 'queued' }
  ])
  await settle()
  await fail('append a')
  assert.deepEqual(calls, ['append a', 'put q1'], 'the announce waits out its backoff')
  tick(3_100)
  await fail('put q1')
  assert.deepEqual(calls, ['append a', 'put q1', 'append a'], 'the announce goes before q2')
})

test('a job left announcing with a future retryAt is announced at once after a restart', async () => {
  const jobsFile = join(mkdtempSync(join(tmpdir(), 'peartube-announce-retry-')), 'jobs.json')
  const announce = {
    type: 'announce',
    id: 'imdb:tt9900031',
    title: 'Backoff',
    size: 1,
    sha256: '0'.repeat(64),
    blobs: '0'.repeat(64)
  }
  writeFileSync(
    jobsFile,
    JSON.stringify([
      {
        jobId: 'backoff-job',
        id: announce.id,
        title: announce.title,
        plugin: 'http-acquire',
        channel: true,
        status: 'announcing',
        created: Date.now(),
        announce,
        source: null,
        retryAt: Date.now() + 60_000
      }
    ])
  )
  const appended = []
  const node = {
    closing: false,
    append: async (op) => {
      appended.push(op)
    }
  }
  const acq = createAcquirer(node, jobsFile, { concurrency: 1 })
  try {
    const end = Date.now() + 2_000
    while (acq.get('backoff-job').status !== 'done' && Date.now() < end)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(acq.get('backoff-job').status, 'done')
    assert.deepEqual(appended, [announce])
  } finally {
    acq.close()
  }
})

// A stored file whose channel write never returned sat at "Saving" with a full bar for good: run() awaited
// node.append() with no limit, so the job showed no error and never finished. Each attempt now gives up, the job says
// why, the retry joins the same write instead of appending twice, and the write finishes the job when it lands.
test('a channel write that never returns ends each attempt with a reason and finishes the job when it lands', async () => {
  const jobsFile = join(mkdtempSync(join(tmpdir(), 'peartube-announce-stall-')), 'jobs.json')
  const announce = {
    type: 'announce',
    id: 'imdb:tt9900032',
    title: 'Stalled write',
    size: 1,
    sha256: '1'.repeat(64),
    blobs: '1'.repeat(64)
  }
  writeFileSync(
    jobsFile,
    JSON.stringify([
      {
        jobId: 'stalled-job',
        id: announce.id,
        title: announce.title,
        plugin: 'http-acquire',
        channel: true,
        status: 'announcing',
        created: Date.now(),
        announce,
        source: null
      }
    ])
  )
  let land = null
  const appended = []
  const node = {
    closing: false,
    append: (op) => {
      appended.push(op)
      return new Promise((resolve) => {
        land = resolve
      })
    }
  }
  const done = []
  const acq = createAcquirer(node, jobsFile, {
    concurrency: 1,
    announceTimeout: 100,
    onDone: (job) => done.push(job.jobId)
  })
  const until = async (ok, what) => {
    const end = Date.now() + 5_000
    while (!ok() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(ok(), what)
  }
  try {
    await until(() => acq.get('stalled-job').error, 'the stalled attempt ends with a reason')
    const stalled = acq.get('stalled-job')
    assert.equal(stalled.status, 'announcing')
    assert.match(stalled.error, /took over 1 s/)
    // The retry 3 s later must join the write that still runs, not append the announce again.
    await new Promise((resolve) => setTimeout(resolve, 3_600))
    assert.deepEqual(appended, [announce])
    land()
    await until(() => acq.get('stalled-job').status === 'done', 'the late write finishes the job')
    assert.equal(acq.get('stalled-job').error, null)
    // A retry after the late write lands neither appends again nor finishes the job a second time.
    acq.kick()
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.deepEqual(done, ['stalled-job'])
    assert.deepEqual(appended, [announce])
  } finally {
    acq.close()
  }
})

// One saved job left `announcing` whose channel write the test lands or fails. Cancel did nothing for it: the job sat
// in the list for good while its write hung (Pixel 9 Pro, four songs).
function announcingJob(t, { jobId, existing = null, hold }) {
  const jobsFile = join(mkdtempSync(join(tmpdir(), 'peartube-announce-cancel-')), 'jobs.json')
  const announce = {
    type: 'announce',
    id: `imdb:tt99000${jobId.length}`,
    title: jobId,
    size: 1,
    sha256: '3'.repeat(64),
    blobs: (existing ? '4' : '5').repeat(64)
  }
  writeFileSync(
    jobsFile,
    JSON.stringify([
      {
        jobId,
        id: announce.id,
        title: jobId,
        plugin: 'http-acquire',
        channel: true,
        status: 'announcing',
        created: Date.now(),
        store: 'video:' + 'a'.repeat(32),
        ...(existing ? { existing } : {}),
        announce,
        source: null
      }
    ])
  )
  const calls = []
  let write = null
  const node = {
    closing: false,
    append: () =>
      new Promise((resolve, reject) => {
        write = { resolve, reject }
      }),
    dropStore: async (name) => calls.push(`drop ${name}`),
    keepCopy: async (hex, on = true) => {
      calls.push({ hex, on })
      await hold
    }
  }
  const done = []
  const acq = createAcquirer(node, jobsFile, {
    concurrency: 1,
    onDone: (job) => done.push(job.jobId)
  })
  t.after(() => acq.close())
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  const saved = () => JSON.parse(readFileSync(jobsFile, 'utf8')).map((j) => j.jobId)
  return { acq, calls, done, saved, settle, write: () => write }
}

test('Cancel removes an announcing job whose write hangs, and a late landing does not bring it back', async (t) => {
  const { acq, calls, done, saved, settle, write } = announcingJob(t, { jobId: 'hung' })
  await settle()
  assert.ok(write(), 'the announce runs')
  const removed = acq.cancel('hung')
  assert.equal(removed?.status, 'removed')
  assert.equal(removed.jobId, 'hung')
  assert.deepEqual(acq.list(), [])
  assert.deepEqual(saved(), [])
  write().resolve()
  await settle()
  assert.equal(acq.get('hung'), null, 'the landed write does not bring the job back')
  assert.deepEqual(saved(), [])
  assert.deepEqual(done, [])
  assert.deepEqual(calls, [], 'a landed announce keeps its file: the library holds it')
})

// Autobee may hold a write it refused for now (src/node/channel.js `append`) and land it later; the library then
// refers to the job's core, so a cancelled announce keeps its file and its kept copy.
test('Cancel of an announcing job whose write fails keeps its file and kept copy and stays gone', async (t) => {
  const existing = { key: null, size: 1, sha256: '3'.repeat(64), blobs: '4'.repeat(64), blob: {} }
  const hold = Promise.withResolvers()
  const { acq, calls, done, saved, settle, write } = announcingJob(t, {
    jobId: 'failing',
    existing,
    hold: hold.promise
  })
  await settle()
  assert.deepEqual(calls.splice(0), [{ hex: existing.blobs, on: true }])
  assert.equal(write(), null, 'the write waits for the durable hold')
  hold.resolve()
  await settle()
  assert.ok(write(), 'the write starts after reacquisition')
  assert.equal(acq.cancel('failing')?.status, 'removed')
  write().reject(Object.assign(new Error('refused'), { code: 'CHANNEL_NOT_WRITABLE' }))
  await settle()
  acq.kick()
  await settle()
  assert.deepEqual(calls, [])
  assert.deepEqual(acq.list(), [])
  assert.deepEqual(saved(), [])
  assert.deepEqual(done, [])
})

// Run() can wait minutes for a cancelled job's write to settle; the slot it held went to nobody until then.
test('Cancel of an announcing job whose write hangs gives its slot to a queued download at once', async (t) => {
  const { acq, calls, settle } = oneSlot(t, [
    { jobId: 'a', status: 'announcing' },
    { jobId: 'b', status: 'queued' }
  ])
  await settle()
  assert.deepEqual(calls, ['append a'])
  assert.equal(acq.cancel('a')?.status, 'removed')
  for (let i = 0; i < 5; i++) await settle()
  assert.deepEqual(calls, ['append a', 'put b'])
})

// A write refused for now still waits in Autobee and lands once the device is granted. A retry that appended the op
// again each time (every ~35 s) left copies that all landed after the grant.
test('a retry after a write was refused for now joins that write, and the write still finishes the job', async () => {
  const appended = []
  const landed = []
  let land = null
  const write = joinedWrites(
    (op) => {
      appended.push(op)
      const landing = new Promise((resolve) => {
        land = resolve
      })
      return Promise.reject(
        Object.assign(new Error('not admitted'), { code: 'CHANNEL_NOT_WRITABLE', landing })
      )
    },
    1_000,
    (key) => landed.push(key)
  )
  await assert.rejects(write('job', { id: 'x' }), { code: 'CHANNEL_NOT_WRITABLE' })
  await assert.rejects(write('job', { id: 'x' }), { code: 'CHANNEL_NOT_WRITABLE' })
  assert.equal(appended.length, 1, 'the retry did not append the op again')
  land()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(landed, ['job'])
  await assert.rejects(write('job', { id: 'x' }), { code: 'CHANNEL_NOT_WRITABLE' })
  assert.equal(appended.length, 2, 'a write after the landing is a new one')
})

// repointBlob replaced the job object while `running` kept the old one: Cancel then freed no slot, and the old job's
// late write finished the job that Cancel had removed.
test('Cancel after the announcing job was repointed frees its slot, and its late write does not finish it', async (t) => {
  const { acq, calls, done, land, settle } = oneSlot(t, [
    { jobId: 'a', status: 'announcing' },
    { jobId: 'b', status: 'queued' }
  ])
  await settle()
  assert.deepEqual(calls, ['append a'])
  const target = { blobs: '7'.repeat(64), blob: { blockOffset: 0 } }
  assert.equal(acq.repointBlob(`${'6'.repeat(64)}:0`, target), 1)
  assert.equal(acq.cancel('a')?.status, 'removed')
  for (let i = 0; i < 5; i++) await settle()
  assert.deepEqual(calls, ['append a', 'put b'])
  await land('append a')
  assert.deepEqual(done, [], 'the removed job did not finish')
  assert.equal(acq.get('a'), null)
})

// A repair of a finished job whose write was refused for now (CHANNEL_NOT_WRITABLE) appended the announce again on
// each unlock or resume while the first write still waited, and every copy landed once the device was granted.
test('a repair joins the announce write that an earlier repair left pending, and its landing finishes the job once', async () => {
  const jobsFile = join(mkdtempSync(join(tmpdir(), 'peartube-announce-repair-')), 'jobs.json')
  const announce = {
    type: 'announce',
    id: 'imdb:tt9900077',
    title: 'Repair',
    size: 1,
    sha256: '8'.repeat(64),
    blobs: '8'.repeat(64)
  }
  writeFileSync(
    jobsFile,
    JSON.stringify([
      {
        jobId: 'repair',
        id: announce.id,
        title: announce.title,
        plugin: 'http-acquire',
        channel: true,
        status: 'done',
        created: Date.now(),
        announce,
        source: null
      }
    ])
  )
  const appended = []
  let land = null
  const node = {
    closing: false,
    search: async () => [],
    adoptOwned: async () => true,
    append: (op) => {
      appended.push(op)
      const landing = new Promise((resolve) => {
        land = resolve
      })
      const err = new Error('not admitted')
      return Promise.reject(Object.assign(err, { code: 'CHANNEL_NOT_WRITABLE', landing }))
    }
  }
  const done = []
  const acq = createAcquirer(node, jobsFile, { onDone: (job) => done.push(job.jobId) })
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  try {
    await settle()
    acq.kick()
    await settle()
    assert.equal(appended.length, 1, 'the second repair did not append the announce again')
    land()
    await settle()
    assert.deepEqual(done, ['repair'])
    acq.kick()
    await settle()
    assert.equal(appended.length, 1, 'a verified job is not repaired again')
  } finally {
    acq.close()
  }
})
