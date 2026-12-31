const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function waitFor (fn, opts = {}) {
  const { timeoutMs = 15_000, intervalMs = 100, label = 'condition' } = opts
  const deadline = Date.now() + timeoutMs
  let lastErr = null

  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
      lastErr = null
    } catch (err) {
      lastErr = err
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(intervalMs, remaining))
  }

  const suffix = lastErr ? `: ${lastErr.message || String(lastErr)}` : ''
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`)
}
