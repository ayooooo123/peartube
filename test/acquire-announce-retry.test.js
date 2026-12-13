// A relay that restarts inside an announce backoff must still announce. jobs.json kept the dead process's retryAt,
// next() skipped the job until that time, and nothing in the new process ever woke it again (network.test.js hung).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcquirer } from '../src/acquire.js'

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
