// Clear Cache empties the provider work folders only while no download can still be writing to them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNodeMethods } from '../worklet/node-methods.js'

function setup(t, { acquireJobs = [], providerJobs = [] }) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-clear-work-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const part = join(storage, 'youtube-work', 'job-1', 'video.part')
  mkdirSync(join(storage, 'youtube-work', 'job-1'), { recursive: true })
  writeFileSync(part, Buffer.alloc(4096, 1))
  const methods = createNodeMethods({
    current: async () => ({ clearCache: async () => ({ clearedBytes: 0, reclaimedBytes: 0 }) }),
    send: () => {},
    update: () => {},
    withDownload: (x) => x,
    getPeerApi: () => ({
      storage,
      acquirer: { list: () => acquireJobs },
      state: { mirror: { listProviderJobs: () => providerJobs } }
    }),
    ensureCast: async () => null,
    castOnLan: async () => null,
    getStorageContext: () => ({})
  })
  return { methods, part }
}

for (const [name, jobs] of [
  ['a running acquire job', { acquireJobs: [{ id: 'a', status: 'running' }] }],
  ['an acquire job that announces', { acquireJobs: [{ id: 'a', status: 'announcing' }] }],
  ['a provider save that transfers', { providerJobs: [{ jobId: 'p', status: 'transferring' }] }],
  ['a queued provider save', { providerJobs: [{ jobId: 'p', status: 'queued' }] }],
  ['a provider save that announces', { providerJobs: [{ jobId: 'p', status: 'announcing' }] }]
]) {
  test(`Clear Cache keeps the work folders while ${name}`, async (t) => {
    const { methods, part } = setup(t, jobs)
    await methods.clearCache({})
    assert.ok(existsSync(part), 'the partial download stays')
  })
}

test('Clear Cache empties the work folders once every job has ended', async (t) => {
  const { methods, part } = setup(t, {
    acquireJobs: [
      { id: 'a', status: 'done' },
      { id: 'b', status: 'failed' }
    ],
    providerJobs: [{ jobId: 'p', status: 'cancelled' }]
  })
  const res = await methods.clearCache({})
  assert.equal(existsSync(part), false, 'the abandoned partial is gone')
  assert.ok(res.reclaimedBytes >= 4096)
})
