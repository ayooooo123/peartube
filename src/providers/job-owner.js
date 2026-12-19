// A redacted list says nothing about which saves remain. Do not expose the account key
// (or a stable identifier derived from it) to callers of either transport.
export function listJobs(state) {
  if (state.node && !state.node.accountKey?.trim()) {
    if (state.node.status?.().guest === true) return { jobs: [], complete: true }
    return { jobs: [], complete: false, locked: true }
  }
  const base = state.acquirer ? state.acquirer.list() : state.fallbackJobs?.() || []
  const extra = state.mirror?.listProviderJobs?.() || []
  return {
    jobs: extra.length ? [...base, ...extra] : base,
    complete: state.mirror?.jobsReady === true
  }
}

// An empty key also means a locked vault. It is never a shared anonymous account.
export function jobOwner(node, name) {
  const current = () => {
    const key = node?.accountKey
    return typeof key === 'string' ? key.trim() : ''
  }
  const owns = (job) => Boolean(job?.accountKey && job.accountKey === current())
  const requireOwner = () => {
    const key = current()
    if (!key) throw Object.assign(new Error('Unlock your account before saving.'), { status: 503 })
    return key
  }
  function check(job) {
    if (!owns(job))
      throw Object.assign(
        new Error('The account changed. Return to the original account to resume.'),
        { status: 409, code: 'JOB_ACCOUNT_CHANGED' }
      )
  }
  function list(jobs, legacy, project) {
    const visible = []
    for (const job of jobs.values()) if (owns(job)) visible.push(project(job))
    if (legacy)
      visible.push({
        jobId: `${name}-recovery`,
        plugin: name,
        status: 'failed',
        phase: 'failed',
        error: 'This save has no account information. Recover it from the original account.'
      })
    return visible
  }
  return { owns, requireOwner, check, list }
}
