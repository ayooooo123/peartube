// Clear Cache empties the provider work folders only while no download can still be writing to them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNodeMethods } from '../worklet/node-methods.js'

// `providerJobs`: the jobs of each mirror plugin by name; the stub filters by name as src/mirror.js does.
function setup(t, { acquireJobs = [], providerJobs = {} }) {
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
      state: {
        mirror: {
          listProviderJobs: (names = null) =>
            Object.entries(providerJobs)
              .filter(([name]) => !names || names.includes(name))
              .flatMap(([, jobs]) => jobs)
        }
      }
    }),
    ensureCast: async () => null,
    castOnLan: async () => null,
    getStorageContext: () => ({})
  })
  return { methods, part }
}

for (const [name, jobs] of [
  [
    'a YouTube save transfers',
    { providerJobs: { youtube: [{ jobId: 'p', status: 'transferring' }] } }
  ],
  ['a Rumble save is queued', { providerJobs: { rumble: [{ jobId: 'p', status: 'queued' }] } }],
  [
    'a SoundCloud save announces',
    { providerJobs: { soundcloud: [{ jobId: 'p', status: 'announcing' }] } }
  ]
]) {
  test(`Clear Cache keeps the work folders while ${name}`, async (t) => {
    const { methods, part } = setup(t, jobs)
    await methods.clearCache({})
    assert.ok(existsSync(part), 'the partial download stays')
  })
}

// Neither of these jobs writes a work folder; a queued Soulseek job is restored after every restart.
test('Clear Cache empties the work folders while only other jobs are live', async (t) => {
  const { methods, part } = setup(t, {
    acquireJobs: [{ id: 'a', status: 'announcing' }],
    providerJobs: {
      youtube: [{ jobId: 'y', status: 'done' }],
      rumble: [{ jobId: 'r', status: 'failed' }],
      soundcloud: [{ jobId: 's', status: 'cancelled' }],
      soulseek: [{ jobId: 'q', status: 'queued' }]
    }
  })
  const res = await methods.clearCache({})
  assert.equal(existsSync(part), false, 'the abandoned partial is gone')
  assert.ok(res.reclaimedBytes >= 4096)
})
