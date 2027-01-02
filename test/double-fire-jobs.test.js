import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { createMirrorHost } from '../src/mirror.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const album = {
  artist: 'Artist',
  album: 'Album',
  tracks: [{ videoId: 'aaaaaaaaaa1', title: 'One' }]
}
const twice = (write) => Promise.all([write(), write()])

async function setup(t, soulseekOpts) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-double-jobs-'))
  const net = await createTestnet(3)
  const node = await createNode({ storage, bootstrap: net.bootstrap })
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let downloads = 0
  let aborts = 0
  const mirror = await createMirrorHost({
    storage,
    node,
    watchDir: join(storage, 'import'),
    pollIntervalMs: 0,
    soulseekOpts,
    youtube: {
      info: async () => ({ entries: [] }),
      async download(url, dir, { controller }) {
        downloads++
        const part = join(dir, 'audio.part')
        writeFileSync(part, 'partial')
        controller.onabort = () => {
          aborts++
        }
        started.resolve(part)
        await release.promise
        throw new Error('Transfer stopped')
      }
    }
  })
  const state = { node, mirror }
  const api = createApi(state)
  t.after(async () => {
    release.resolve()
    await new Promise((resolve) => api.close(resolve))
    await mirror.close()
    await node.close()
    await net.destroy()
    rmSync(storage, { recursive: true, force: true })
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  async function request(path, method = 'GET', payload, expected = 200) {
    const res = await fetch(`http://127.0.0.1:${api.address().port}/v1/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    const data = await res.json()
    assert.equal(res.status, expected, JSON.stringify(data))
    return data
  }
  const methods = createNodeMethods({
    current: async () => node,
    update() {},
    getPeerApi: () => ({ storage, state })
  })
  return {
    request,
    mirror,
    storage,
    release: release.promise,
    save: () => request('providers/youtube/mirror', 'POST', album),
    clear: () => methods.clearCache({}),
    started: started.promise,
    counts: () => ({ downloads, aborts })
  }
}

test('double retry and resume keep one runner for a failed provider download', async (t) => {
  const retryStarted = Promise.withResolvers()
  let attempts = 0
  const { mirror, request, release, storage } = await setup(t, {
    slskUser: 'tester',
    slskPass: 'fixture',
    persistJobs: true,
    loadAddon: async () => ({
      Soulseek: class {
        state() {
          return { connected: true, logged_in: true, listen_port: 0 }
        }
        async login() {
          return this.state()
        }
        async download() {
          if (++attempts > 1) {
            retryStarted.resolve()
            await release
          }
          throw new Error('upload denied by peer: temporarily unavailable')
        }
        close() {}
      }
    })
  })
  await assert.rejects(
    mirror.mirrorProvider('soulseek', {
      username: 'peer1',
      title: 'Artist - Album',
      files: [{ filename: 'Music\\Album\\One.flac', size: 15 }],
      wait: true
    }),
    /refused the file/
  )
  const [failed] = mirror.listProviderJobs()
  assert.equal(failed.status, 'failed')
  const replies = await twice(() => request(`jobs/${failed.jobId}/retry`, 'POST', {}))
  for (const reply of replies) assert.equal(reply.jobId, failed.jobId)
  await retryStarted.promise
  await twice(() => request('jobs/resume', 'POST', {}))
  assert.deepEqual(
    (await request('jobs')).jobs.map((j) => j.jobId),
    [failed.jobId]
  )
  const persisted = JSON.parse(readFileSync(join(storage, 'soulseek-jobs.json'), 'utf8'))
  assert.deepEqual(
    persisted.jobs.map((j) => j.id),
    [failed.jobId]
  )
  assert.notEqual(persisted.jobs[0].status, 'failed', 'retry replaced the persisted failure')
  assert.equal(attempts, 2, 'one original attempt and one retry')
})

test('double YouTube save shares one job without blocking other tracks or a new save after cancel', async (t) => {
  const { save, started, request, counts } = await setup(t)
  const [{ job }, duplicate] = await twice(save)
  await started
  assert.equal(duplicate.job.jobId, job.jobId)
  assert.deepEqual(
    (await request('jobs')).jobs.map((j) => j.jobId),
    [job.jobId]
  )
  assert.equal(counts().downloads, 1)
  const path = 'providers/youtube/mirror'
  await request(path, 'POST', { ...album, wait: true }, 409)
  const other = await request(path, 'POST', {
    ...album,
    tracks: [{ ...album.tracks[0], videoId: 'aaaaaaaaaa2' }]
  })
  assert.notEqual(other.job.jobId, job.jobId)
  await request(`jobs/${job.jobId}`, 'DELETE')
  const retry = await save()
  assert.notEqual(retry.job.jobId, job.jobId)
  assert.notEqual(retry.job.jobId, other.job.jobId)
})

test('double Clear Cache preserves a live provider transfer; double DELETE aborts it once', async (t) => {
  const { save, started, request, clear, counts } = await setup(t)
  const { job } = await save()
  const part = await started
  const path = `jobs/${job.jobId}`
  const cleared = await twice(clear)
  for (const result of cleared) assert.equal(result.reclaimedBytes, 0)
  assert.equal(readFileSync(part, 'utf8'), 'partial')
  assert.equal((await request(path)).status, 'transferring')
  assert.deepEqual(counts(), { downloads: 1, aborts: 0 })

  // The acquisition state machine defines the second DELETE as dismissal.
  const results = await twice(() => request(path, 'DELETE'))
  assert.deepEqual(results.map((j) => j.status).sort(), ['cancelled', 'removed'])
  assert.deepEqual(counts(), { downloads: 1, aborts: 1 })
  assert.deepEqual((await request('jobs')).jobs, [])
})
