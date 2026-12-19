// Bare / QuickJS-NG worklets do not expose a global AbortController. Provide a
// minimal AbortController-compatible fallback so HRPC streaming cancellation
// works identically in Node and embedded Bare runtimes.
export function createAbortController() {
  if (typeof globalThis.AbortController === 'function') {
    return new globalThis.AbortController()
  }
  const listeners = new Set()
  const signal = {
    aborted: false,
    reason: undefined,
    onabort: null,
    addEventListener(type, fn, opts) {
      if (type !== 'abort' || typeof fn !== 'function' || signal.aborted) return
      listeners.add({ fn, once: Boolean(opts && typeof opts === 'object' && opts.once) })
    },
    removeEventListener(type, fn) {
      if (type !== 'abort' || typeof fn !== 'function') return
      for (const entry of listeners) {
        if (entry.fn === fn) listeners.delete(entry)
      }
    }
  }
  return {
    signal,
    abort(reason) {
      if (signal.aborted) return
      signal.aborted = true
      signal.reason = reason === undefined ? new Error('The operation was aborted') : reason
      const snapshot = [...listeners]
      listeners.clear()
      if (typeof signal.onabort === 'function') {
        signal.onabort({ type: 'abort', target: signal })
      }
      for (const entry of snapshot) {
        entry.fn({ type: 'abort', target: signal })
      }
    }
  }
}
