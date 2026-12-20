// The Android TV app decides a done save with a library search that starts after a job list showed the job done
// (TvSaves). Two facts of the engine make that sound: a save shows done only after its item is in the library, so such
// a search finds the item; and a done save stays done after the user removes its item, so a done job alone does not
// show that the item is in the library.
// When no job list shows the job of a save, the TV asks the engine for that job (jobs.get). Over IPC, the TV takes only
// the exact error 'Job not found' to mean that the engine holds no such job (hrpcFailureStatus in PearTubeIpc.kt), so
// the engine must answer that way for a job that the user dismissed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createAcquirer } from '../src/acquire.js'
import { createPeerCommands } from '../src/peer-commands.js'

// The source is a loopback HTTP server: opt in to private URLs (src/ssrf.js).
process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'

const FILE = randomBytes(600 * 1024 + 13)
const SHA256 = createHash('sha256').update(FILE).digest('hex')

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const val = await fn()
    if (val) return val
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// A node on a local testnet with an acquirer, and a source that serves FILE. `onDone` runs when a job turns done.
async function engine(t, onDone) {
  const origin = createServer((req, res) => res.end(FILE))
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
  const testnet = await createTestnet(2)
  const storage = mkdtempSync(join(tmpdir(), 'peartube-done-library-'))
  const node = await createNode({ storage, bootstrap: testnet.bootstrap })
  const acq = createAcquirer(node, join(storage, 'jobs.json'), {
    concurrency: 1,
    defaultChannel: true,
    retryDelay: 0,
    onDone: (job) => onDone?.(node, job)
  })
  t.after(async () => {
    acq.close()
    await node.close()
    await testnet.destroy()
    origin.close()
  })
  const url = `http://127.0.0.1:${origin.address().port}/save.mp4`
  return { acq, node, url }
}

// The job list (GET /v1/jobs) shows the job with this status.
const listed = (acq, jobId) => acq.list().find((job) => job.jobId === jobId)?.status

test('a save shows done only after its item is in the library', { timeout: 120_000 }, async (t) => {
  // A library search that starts when the job turns done must find the item.
  let atDone = null
  const { acq, node, url } = await engine(t, (node, job) => {
    atDone = { job, entries: node.search() }
  })
  // The library write of the saved file waits until the test releases it. Until then the job list must not show the
  // job done: the TV reads that list, and a library search that it starts after a done job must find the item.
  let release
  const held = new Promise((resolve) => {
    release = resolve
  })
  let writing = false
  const append = node.append
  node.append = async function (op, ...rest) {
    if (op?.sha256 === SHA256) {
      writing = true
      await held
    }
    return append.call(this, op, ...rest)
  }
  const added = acq.add({ id: 'imdb:tt9900201', title: 'Done Order', source: { url } })
  await until(() => writing, 60_000, 'the library write of the saved file')
  // A job that shows done before its item is in the library shows it within this time.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.notEqual(
    listed(acq, added.jobId),
    'done',
    'the job list shows the save done while its library write waits'
  )
  release()
  await until(() => atDone, 60_000, 'the save to end')

  assert.equal(atDone.job.jobId, added.jobId)
  assert.equal(atDone.job.sha256, SHA256, 'the job names the file that it saved')
  const entries = await atDone.entries
  assert.ok(
    entries.some((e) => e.id === added.id && e.sha256 === SHA256),
    `a search from the done moment lists the item: ${JSON.stringify(entries.map((e) => [e.id, e.sha256]))}`
  )
})

test('a done save stays done after its item is removed', { timeout: 120_000 }, async (t) => {
  const { acq, node, url } = await engine(t)
  const added = acq.add({ id: 'imdb:tt9900202', title: 'Done Then Removed', source: { url } })
  await until(() => listed(acq, added.jobId) === 'done', 60_000, 'the save to end')
  const item = (await node.search()).find((e) => e.id === added.id && e.sha256 === SHA256)
  assert.ok(item, 'the library lists the saved item')

  await node.remove(item.key)
  assert.ok(
    !(await node.search()).some((e) => e.id === added.id),
    'the library no longer lists the item'
  )
  assert.equal(listed(acq, added.jobId), 'done', 'the job list still shows the save done')
})

test('a lookup of a dismissed job fails with Job not found', { timeout: 120_000 }, async (t) => {
  const { acq, url } = await engine(t)
  const commands = createPeerCommands(() => ({ acquirer: acq }))
  const added = acq.add({ id: 'imdb:tt9900203', title: 'Done Then Dismissed', source: { url } })
  await until(() => listed(acq, added.jobId) === 'done', 60_000, 'the save to end')
  const held = await commands.dispatchControl('jobs.get', { id: added.jobId })
  assert.equal(held?.status, 'done', 'the engine answers with the done job while it holds it')

  acq.cancel(added.jobId)
  await assert.rejects(commands.dispatchControl('jobs.get', { id: added.jobId }), {
    message: 'Job not found'
  })
})
