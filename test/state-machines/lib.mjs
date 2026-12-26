// Shared parts of the engine lane of `npm run e2e:sm`: a loopback media source and the acquire job watcher.
// Relays come from test/e2e_unified/lib/relay-harness.mjs, so `--runtime=rust` drives the Rust relay through the
// same flows.
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { startRelay as startHarnessRelay } from '../e2e_unified/lib/relay-harness.mjs'

export { startTestnet } from '../e2e_unified/lib/relay-harness.mjs'
export { waitFor } from '../e2e_unified/lib/assertions.mjs'

// A relay from the shared harness whose failed requests carry its last log lines: a crash then names its cause.
export async function startRelay(opts) {
  const relay = await startHarnessRelay(opts)
  const apiJson = relay.apiJson
  relay.apiJson = async (path, init) => {
    try {
      return await apiJson(path, init)
    } catch (err) {
      throw new Error(
        `${init?.method || 'GET'} ${path}: ${err.cause?.message || err.message}\n${relay.logs.slice(-15).join('\n')}`
      )
    }
  }
  return relay
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

// One song per name, served with Range support. `/missing/*` answers 404; `/slow/*` sends 64 KiB every 100 ms, so a
// job stays in `running` long enough to cancel it.
export async function startMediaSource() {
  const files = new Map()
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname.startsWith('/missing/')) {
      res.writeHead(404).end()
      return
    }
    if (url.pathname.startsWith('/slow/')) {
      const total = 16 * 1024 * 1024
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': total })
      let sent = 0
      const timer = setInterval(() => {
        if (sent >= total) {
          clearInterval(timer)
          res.end()
          return
        }
        res.write(randomBytes(64 * 1024))
        sent += 64 * 1024
      }, 100)
      res.on('close', () => clearInterval(timer))
      return
    }
    const body = files.get(url.pathname)
    if (!body) {
      res.writeHead(404).end()
      return
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
    if (m) {
      const start = Number(m[1])
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1
      res.writeHead(206, {
        'content-type': 'audio/mpeg',
        'accept-ranges': 'bytes',
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${body.length}`
      })
      res.end(body.subarray(start, end + 1))
      return
    }
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'accept-ranges': 'bytes',
      'content-length': body.length
    })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    base,
    song(name, size = 2 * 1024 * 1024) {
      const body = randomBytes(size)
      files.set(`/${name}.mp3`, body)
      return { url: `${base}/${name}.mp3`, body, sha256: sha256(body) }
    },
    close: () => new Promise((resolve) => server.close(resolve))
  }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'removed'])

// Polls one job and returns every status it showed, in order, up to a terminal one.
export async function traceJob(relay, jobId, { timeoutMs = 60_000, until = TERMINAL } = {}) {
  const seen = []
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { data: job } = await relay.apiJson('/v1/jobs/' + jobId)
    if (job && seen.at(-1) !== job.status) seen.push(job.status)
    if (job && until.has(job.status)) return { job, seen }
    if (Date.now() > deadline)
      throw new Error(`job ${jobId} stuck after ${seen.join(' → ')}: ${job?.error || ''}`)
    await delay(25)
  }
}

// Waits for a job to end `done` and names its states and error when it does not.
export async function acquireDone(relay, song) {
  const created = await acquireSong(relay, song)
  const { job, seen } = await traceJob(relay, created.jobId)
  if (job.status !== 'done')
    throw new Error(`${song.id} ended ${seen.join(' → ')}: ${job.error || ''}`)
  return job
}

export async function acquireSong(relay, { id, title, url, artist = 'Loopback Artist' }) {
  const res = await relay.apiJson('/v1/acquire', {
    method: 'POST',
    body: { id, title, source: { url, page: false, audio: true }, music: { title, artist } }
  })
  if (res.status !== 200) throw new Error(`acquire ${res.status}: ${res.text}`)
  return res.data
}

export async function entries(relay) {
  return (await relay.apiJson('/v1/entries')).data.results
}

export const blobUrl = (relay, entry) => relay.url + '/v1/blob?' + entry.streamUrl.split('?')[1]

export async function readBlob(relay, entry, range) {
  const res = await fetch(blobUrl(relay, entry), range ? { headers: { range } } : {})
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) }
}
