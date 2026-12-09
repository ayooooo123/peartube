// Spec-compatible AbortController helper that works in Bare (which has no
// global AbortController), Node 22+, and Browsers / Web Workers.

export function createAbortError(reason) {
  if (reason instanceof Error) return reason
  const msg = typeof reason === 'string' && reason.length > 0 ? reason : 'The operation was aborted'
  const err = new Error(msg)
  err.name = 'AbortError'
  return err
}

export function createAbortController() {
  if (typeof globalThis.AbortController === 'function') {
    return new globalThis.AbortController()
  }
  const listeners = new Set()
  const signal = {
    aborted: false,
    reason: undefined,
    onabort: null,
    throwIfAborted() {
      if (signal.aborted) throw createAbortError(signal.reason)
    },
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
      signal.reason = reason === undefined ? createAbortError() : reason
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

export function checkAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(signal.reason)
  }
}
