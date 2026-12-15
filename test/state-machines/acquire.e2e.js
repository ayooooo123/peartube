// Acquisition → library, on a real relay over its loopback API (the same routes the Android app calls):
// - A song walks queued → running → announcing → done, lands in the library with its music tags, and its bytes
//   read back unchanged.
// - A 404 source ends in `failed` with an error and adds nothing to the library.
// - Cancel ends a running job in `cancelled`; a second cancel dismisses it from the job list.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acquireSong,
  entries,
  readBlob,
  startMediaSource,
  startRelay,
  startTestnet,
  traceJob
} from './lib.mjs'

const FORWARD = ['queued', 'running', 'announcing', 'done']

test('acquire: song → library, failed source, cancel', { timeout: 180_000 }, async (t) => {
  const testnet = await startTestnet(3)
  const media = await startMediaSource()
  const relay = await startRelay({ bootstrap: testnet.bootstrap })
  t.after(async () => {
    await relay.close()
    await media.close()
    await testnet.close()
  })

  await t.test('song: queued → running → announcing → done → in the library', async () => {
    const song = media.song('first-light')
    const created = await acquireSong(relay, {
      id: 'music:firstlight',
      title: 'First Light',
      url: song.url
    })
    // The acquirer starts a job in the same tick when a slot is free.
    assert.ok(['queued', 'running'].includes(created.status), 'a new job starts: ' + created.status)
    const { job, seen } = await traceJob(relay, created.jobId)
    assert.equal(job.status, 'done', `job ended ${job.status}: ${job.error || ''}`)
    // Polling can miss a short state, but never sees one out of order.
    const order = seen.map((s) => FORWARD.indexOf(s))
    assert.ok(
      order.every((i) => i >= 0),
      'only forward states: ' + seen.join(' → ')
    )
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      'states move forward: ' + seen.join(' → ')
    )
    assert.equal(job.sha256, song.sha256, 'the job records the hash of the source bytes')
    assert.equal(job.size, song.body.length)

    const entry = (await entries(relay)).find((e) => e.id === 'music:firstlight')
    assert.ok(entry, 'the done song is in the library listing')
    assert.equal(entry.sha256, song.sha256)
    assert.equal(entry.music?.title, 'First Light')
    assert.equal(entry.music?.artist, 'Loopback Artist')
    const byId = (await relay.apiJson('/v1/search?id=music:firstlight')).data.results
    assert.equal(byId.length, 1, 'search by id finds exactly one copy')
    const full = await readBlob(relay, entry)
    assert.equal(full.status, 200)
    assert.ok(full.body.equals(song.body), 'library bytes equal the source bytes')
  })

  await t.test('failed: a 404 source ends failed and adds nothing', async () => {
    const created = await acquireSong(relay, {
      id: 'music:missing',
      title: 'Missing',
      url: media.base + '/missing/song.mp3'
    })
    const { job, seen } = await traceJob(relay, created.jobId)
    assert.equal(job.status, 'failed', 'states: ' + seen.join(' → '))
    assert.ok(job.error, 'a failed job names its error')
    assert.equal(
      (await entries(relay)).some((e) => e.id === 'music:missing'),
      false
    )
  })

  await t.test('cancel: running → cancelled, then dismissed', async () => {
    const created = await acquireSong(relay, {
      id: 'music:slow',
      title: 'Slow',
      url: media.base + '/slow/song.mp3'
    })
    await traceJob(relay, created.jobId, { until: new Set(['running']) })
    const cancelled = await relay.apiJson('/v1/jobs/' + created.jobId, { method: 'DELETE' })
    assert.equal(cancelled.data.status, 'cancelled')
    const { job } = await traceJob(relay, created.jobId)
    assert.equal(job.status, 'cancelled', 'cancel is terminal')
    const dismissed = await relay.apiJson('/v1/jobs/' + created.jobId, { method: 'DELETE' })
    assert.equal(dismissed.data.status, 'removed')
    const { data } = await relay.apiJson('/v1/jobs')
    assert.equal(
      data.jobs.some((j) => j.jobId === created.jobId),
      false,
      'a dismissed job leaves the list'
    )
    assert.equal(
      (await entries(relay)).some((e) => e.id === 'music:slow'),
      false
    )
  })
})
