// MediaSource / ManagedMediaSource bridge with bounded QuotaExceededError eviction
// and instant in-buffer seek range lookup for large 4K MKV remuxes.

const MAX_QUOTA_RETRIES = 6

export function isMseSupported(mime) {
  const MS = window.MediaSource || window.ManagedMediaSource
  return Boolean(mime && MS && MS.isTypeSupported(mime))
}

export function createMseBridge({ video, onPrimed, onFallback, onEvictCut, onRebufferCheck }) {
  let ms = null
  let msUrl = ''
  let sb = null
  let queue = []
  let ready = false
  let startAt = 0
  let pendingClearAll = false
  let pendingEvictTo = 0
  let pendingEvictRemove = false
  let rustMaxEvictCap = 0
  let minPrimeLead = 0.04
  let quotaRetries = 0
  let retryTimer = 0
  let gen = 0
  let getNow = () => startAt
  let isPrimed = () => false

  function clearRetryTimer() {
    if (!retryTimer) return
    clearTimeout(retryTimer)
    retryTimer = 0
  }

  function revokeUrl() {
    if (!msUrl) return
    try {
      URL.revokeObjectURL(msUrl)
    } catch (err) {
      void err
    }
    msUrl = ''
  }

  function safeEvictCut(now, keepBehind) {
    if (!sb || sb.buffered.length === 0) return 0
    const b0 = sb.buffered.start(0)
    const bEnd = sb.buffered.end(sb.buffered.length - 1)
    const maxSafe = rustMaxEvictCap > 0 ? rustMaxEvictCap : now - Math.max(keepBehind, 10)
    const cut = Math.min(bEnd - 0.5, now - keepBehind, maxSafe)
    return cut > b0 + 0.2 ? cut : 0
  }

  function applyEvict(cut) {
    if (!sb || ms?.readyState !== 'open' || sb.updating || sb.buffered.length === 0 || !(cut > 0)) {
      return false
    }
    const b0 = sb.buffered.start(0)
    const bEnd = sb.buffered.end(sb.buffered.length - 1)
    if (cut <= b0 + 0.2) return false
    const now = isPrimed() ? getNow() : startAt
    if (video.currentTime < cut + 0.5) {
      try {
        video.currentTime = Math.min(Math.max(b0, bEnd - 0.25), Math.max(cut + 0.5, now - 0.5))
      } catch (err) {
        void err
      }
    }
    try {
      sb.remove(0, cut)
      pendingEvictRemove = true
      return true
    } catch (err) {
      void err
      return false
    }
  }

  function handleAppendError(err) {
    if (err?.name !== 'QuotaExceededError') {
      clearRetryTimer()
      onFallback?.(getNow())
      return
    }
    quotaRetries++
    if (quotaRetries > MAX_QUOTA_RETRIES) {
      clearRetryTimer()
      onFallback?.(getNow())
      return
    }
    if (sb && sb.buffered.length > 0) {
      const now = isPrimed() ? getNow() : startAt
      const keepBehind = Math.max(1.5, 5 - quotaRetries)
      const b0 = sb.buffered.start(0)
      const bEnd = sb.buffered.end(sb.buffered.length - 1)
      onEvictCut?.(now, keepBehind, b0, bEnd)
      const cut = safeEvictCut(now, keepBehind)
      if (cut > 0 && applyEvict(cut)) return
    }
    if (!retryTimer) {
      const myGen = gen
      retryTimer = setTimeout(() => {
        retryTimer = 0
        if (gen === myGen) drain()
      }, 250)
    }
  }

  function drain() {
    if (!sb || ms?.readyState !== 'open' || sb.updating || pendingClearAll || pendingEvictRemove || retryTimer) {
      return
    }
    if (pendingEvictTo > 0) {
      const cut = pendingEvictTo
      pendingEvictTo = 0
      if (applyEvict(cut)) return
    }
    if (queue.length === 0) return
    const head = queue[0]
    try {
      sb.appendBuffer(head)
      queue.shift()
      quotaRetries = 0
      clearRetryTimer()
    } catch (err) {
      handleAppendError(err)
    }
  }

  function finalizePrime(eof) {
    if (ready || !sb || ms?.readyState !== 'open' || sb.buffered.length === 0) return
    const bStart = sb.buffered.start(0)
    const bEnd = sb.buffered.end(sb.buffered.length - 1)
    if (bEnd >= startAt + minPrimeLead || (eof && !sb.updating && queue.length === 0)) {
      ready = true
      const snap = Math.max(bStart, Math.min(startAt, bEnd > bStart + 0.02 ? bEnd - 0.02 : bStart))
      video.currentTime = snap
      onPrimed?.(snap)
    }
  }

  function setup(opts) {
    gen++
    clearRetryTimer()
    const myGen = gen
    startAt = opts.startAt || 0
    minPrimeLead = opts.minPrimeLead ?? 0.04
    getNow = opts.getNow || (() => startAt)
    isPrimed = opts.isPrimed || (() => false)
    quotaRetries = 0
    rustMaxEvictCap = 0
    video.pause()
    video.playbackRate = 1
    video.muted = true
    video.playsInline = true
    video.disableRemotePlayback = true
    revokeUrl()
    queue = []
    sb = null
    ready = false
    pendingClearAll = false
    pendingEvictTo = 0
    pendingEvictRemove = false
    const MS = window.MediaSource || window.ManagedMediaSource
    if (!MS || !opts.mime || !MS.isTypeSupported(opts.mime)) {
      onFallback?.(startAt)
      return
    }
    const nextMs = new MS()
    ms = nextMs
    msUrl = URL.createObjectURL(nextMs)
    video.style.display = 'block'
    video.src = msUrl
    nextMs.addEventListener(
      'sourceopen',
      () => {
        if (gen !== myGen || ms !== nextMs) return
        try {
          const nextSb = nextMs.addSourceBuffer(opts.mime)
          nextSb.mode = 'segments'
          sb = nextSb
          nextSb.addEventListener('updateend', () => {
            if (gen !== myGen || sb !== nextSb || ms?.readyState !== 'open') return
            if (pendingClearAll) pendingClearAll = false
            if (pendingEvictRemove) {
              pendingEvictRemove = false
              clearRetryTimer()
            }
            finalizePrime(false)
            onRebufferCheck?.()
            drain()
          })
          drain()
        } catch (err) {
          void err
          onFallback?.(getNow())
        }
      },
      { once: true }
    )
  }

  return {
    setup,
    reuseOrSetup(opts) {
      clearRetryTimer()
      quotaRetries = 0
      rustMaxEvictCap = 0
      if (ms?.readyState === 'open' && sb) {
        try {
          video.pause()
          video.playbackRate = 1
          queue = []
          ready = false
          startAt = opts.startAt || 0
          pendingEvictTo = 0
          pendingEvictRemove = false
          if (sb.updating) sb.abort()
          if (sb.buffered.length > 0) {
            const end = Math.max(opts.duration || 0, sb.buffered.end(sb.buffered.length - 1) + 10)
            pendingClearAll = true
            sb.remove(0, end)
          } else {
            pendingClearAll = false
          }
          return
        } catch (err) {
          void err
          pendingClearAll = false
        }
      }
      setup(opts)
    },
    enqueue(buf, maxEvictCap) {
      if (typeof maxEvictCap === 'number' && maxEvictCap > 0) rustMaxEvictCap = maxEvictCap
      queue.push(buf)
      drain()
    },
    applySyncCtrl(m, s) {
      if (typeof m.maxEvictCap === 'number' && m.maxEvictCap > 0) rustMaxEvictCap = m.maxEvictCap
      if (m.evictTo > 0 && !applyEvict(m.evictTo)) pendingEvictTo = m.evictTo
      if (!s.primed || s.paused || s.rebuffering || video.seeking) return
      if (m.snapTo >= 0) {
        drain()
        s.lastHardSync = performance.now()
        s.lastMseTime = m.snapTo
        s.lastMseAdvanceWall = s.lastHardSync
        try {
          video.currentTime = m.snapTo
        } catch (err) {
          void err
        }
        if (video.paused) video.play().catch(() => {})
      } else if (
        typeof m.rate === 'number' &&
        m.rate > 0 &&
        Math.abs(video.playbackRate - m.rate) > 0.005
      ) {
        video.playbackRate = m.rate
      }
    },
    drain,
    finalizePrime,
    isReady: () => ready,
    hasQueued: () => queue.length > 0,
    hasBufferedAt(atTime) {
      for (let i = 0; i < video.buffered.length; i++) {
        if (atTime >= video.buffered.start(i) && atTime + 0.25 <= video.buffered.end(i)) return true
      }
      return false
    },
    bufferedAhead(atTime) {
      if (!sb) return 0
      let best = 0
      for (let i = 0; i < sb.buffered.length; i++) {
        const bs = sb.buffered.start(i)
        const be = sb.buffered.end(i)
        if (atTime + 0.35 >= bs && atTime <= be + 0.05) {
          best = Math.max(best, be - Math.max(atTime, bs))
        }
      }
      return best
    },
    activeStart(atTime) {
      if (!sb || sb.buffered.length === 0) return -1
      for (let i = 0; i < sb.buffered.length; i++) {
        const bs = sb.buffered.start(i)
        const be = sb.buffered.end(i)
        if (atTime + 0.35 >= bs && atTime <= be + 0.05) return bs
      }
      return sb.buffered.start(0)
    },
    findSeekRangeEnd(targetSecs) {
      if (!sb || ms?.readyState !== 'open' || sb.updating || pendingClearAll) return -1
      for (let i = 0; i < sb.buffered.length; i++) {
        const bs = sb.buffered.start(i)
        const be = sb.buffered.end(i)
        if (targetSecs >= bs && targetSecs <= be - 0.15) return be
      }
      return -1
    },
    teardown() {
      gen++
      clearRetryTimer()
      quotaRetries = 0
      rustMaxEvictCap = 0
      sb = null
      ms = null
      queue = []
      ready = false
      pendingClearAll = false
      pendingEvictTo = 0
      pendingEvictRemove = false
      video.pause()
      video.removeAttribute('src')
      video.load()
      video.style.display = 'none'
      revokeUrl()
    }
  }
}
