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
