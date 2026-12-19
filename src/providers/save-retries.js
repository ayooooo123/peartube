// Provider payloads are JSON. Object key order is irrelevant; track order is not.
function sameRequest(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameRequest(a[k], b[k]))
  )
}

function jobError(jobId, status, code, message) {
  return Object.assign(new Error(`Job ${jobId}: ${message}`), { jobId, status, code })
}

export function uncertain(jobId) {
  return jobError(
    jobId,
    503,
    'JOB_DURABILITY_UNCERTAIN',
    'the change may have applied; check status before retrying.'
  )
}

function active(job) {
  return ['queued', 'transferring', 'announcing'].includes(job.status)
}

// A retry with an ID must never create a new save. Without one, join only a live transfer.
export function reconcileSave({
  jobs,
  requests,
  running,
  publicJob,
  accountKey,
  request,
  wait,
  jobId
}) {
  let existing
  if (jobId) {
    existing = jobs.get(jobId)
    if (!existing || (existing.accountKey || '') !== accountKey)
      throw jobError(jobId, 404, 'JOB_NOT_FOUND', 'not found.')
    if (!sameRequest(requests.get(jobId), request))
      throw jobError(jobId, 409, 'JOB_CONFLICT', 'the request does not match.')
  } else {
    for (const j of jobs.values()) {
      if (
        active(j) &&
        (j.accountKey || '') === accountKey &&
        sameRequest(requests.get(j.jobId), request)
      ) {
        existing = j
        break
      }
    }
  }
  if (!existing) return null
  if (wait !== true) return { queued: active(existing), job: publicJob(existing) }
  const result = running.get(existing.jobId)
  if (result) return result
  const code = active(existing) ? 'JOB_PENDING' : 'JOB_FINISHED'
  throw jobError(existing.jobId, 409, code, 'check the job list for its status.')
}
