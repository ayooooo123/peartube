// Client-facing release search jobs: one unified search per ask, streamed to the client as each
// source answers.
import { randomBytes } from 'node:crypto'
import b4a from 'b4a'
import { startUnifiedSearch } from './unified.js'

const JOB_TTL_MS = 60_000
const MAX_JOBS = 16
const WAIT_MS = 8_000
const WAIT_MAX_MS = 15_000

// Client-facing release search. `search(req)` with `partial: true` answers as soon as any source
// has results, with `searchId`, `version` and the `pending` sources; asking again with that
// `searchId` and `version` waits (up to `waitMs`) for the next source and answers the merged
// ranking, until `complete`. Without either it answers once every source has, like
// `run(rawReq, includePearTube)`. Every answer's candidates stay playable through `sessions`;
// `options()` gives `{ node, cfg, allowPrivateUrls }` for each new search.
export function createSearchJobs({ sessions, options }) {
  const jobs = new Map()

  function start(rawReq, includePearTube = true) {
    return startUnifiedSearch({
      rawReq,
      includePearTube,
      ...options(),
      getCachedCandidatesForId: sessions.getCachedCandidatesForId
    })
  }

  function remember({ ranked, meta }) {
    for (const c of ranked) sessions.rememberCandidate(c, meta)
  }

  async function run(rawReq = {}, includePearTube = true) {
    const job = start(rawReq, includePearTube)
    await job.done
    const snap = job.snapshot()
    remember(snap)
    return snap.response
  }

  function answer(searchId, entry) {
    const snap = entry.job.snapshot()
    if (entry.remembered !== entry.job.version) {
      entry.remembered = entry.job.version
      remember(snap)
    }
    return { ...snap.response, searchId }
  }

  async function search(req = {}) {
    const { partial, searchId, version, waitMs, ...rawReq } = req
    const now = Date.now()
    for (const [id, e] of jobs) if (now - e.at > JOB_TTL_MS) jobs.delete(id)
    const known = typeof searchId === 'string' ? jobs.get(searchId) : null
    if (known) {
      known.at = now
      const ms = Math.min(Math.max(Number(waitMs) || WAIT_MS, 0), WAIT_MAX_MS)
      await known.job.waitFor(Number(version) || 0, ms)
      return answer(searchId, known)
    }
    if (!partial) return run(rawReq)
    const job = start(rawReq)
    const id = b4a.toString(randomBytes(12), 'hex')
    const entry = { job, at: now, remembered: -1 }
    if (jobs.size >= MAX_JOBS) jobs.delete(jobs.keys().next().value)
    jobs.set(id, entry)
    await job.firstResults()
    return answer(id, entry)
  }

  return { search, run }
}
