import b4a from 'b4a'
import { checkAborted, createAbortError } from '../abort.js'

let cachedByteStreamCtor = undefined

async function loadByteStreamCtor() {
  if (cachedByteStreamCtor !== undefined) return cachedByteStreamCtor
  try {
    const mod = await import('hypercore-byte-stream')
    cachedByteStreamCtor = mod.default || mod
  } catch (err) {
    void err
    cachedByteStreamCtor = null
  }
  return cachedByteStreamCtor
}

function isHyperblobs(target) {
  return Boolean(
    target &&
    typeof target === 'object' &&
    typeof target.createReadStream === 'function' &&
    typeof target.get === 'function' &&
    typeof target.put === 'function'
  )
}

function concatChunks(chunks, totalLen) {
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) {
    const c = chunks[0]
    return new Uint8Array(c.buffer, c.byteOffset, c.byteLength)
  }
  const merged = b4a.concat(chunks, totalLen)
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
}

async function drainReadable(stream, signal) {
  const chunks = []
  let total = 0
  let onAbort = null
  if (signal) {
    if (signal.aborted) {
      stream.destroy()
      throw createAbortError(signal.reason)
    }
    onAbort = () => {
      stream.destroy(createAbortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    for await (const chunk of stream) {
      checkAborted(signal)
      chunks.push(chunk)
      total += chunk.byteLength
    }
    return concatChunks(chunks, total)
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export class HyperblobSource {
  constructor(coreOrBlobs, blob = null, opts = {}) {
    if (!coreOrBlobs || typeof coreOrBlobs !== 'object') {
      throw new TypeError('HyperblobSource requires a Hypercore or Hyperblobs instance')
    }
    this._target = coreOrBlobs
    this._isBlobs = isHyperblobs(coreOrBlobs)
    this._core = this._isBlobs ? coreOrBlobs.feed || coreOrBlobs.core : coreOrBlobs
    this._blob = blob
    this._ownCore = Boolean(opts.ownCore)
    this._prefetch = opts.prefetch !== false
    this._wait = opts.wait !== false
    this._timeout = opts.timeout || 0
    this.ext = opts.ext || ''
    this._size = null
    this._closed = false
    this._activeStreams = new Set()
  }

  async _ensureBlob() {
    if (this._closed) throw new Error('HyperblobSource is closed')
    if (this._target && typeof this._target.ready === 'function') {
      await this._target.ready()
    } else if (this._core && typeof this._core.ready === 'function') {
      await this._core.ready()
    }
    if (!this._blob) {
      this._blob = {
        blockOffset: 0,
        blockLength: this._core.length,
        byteOffset: 0,
        byteLength: this._core.byteLength
      }
    }
    return this._blob
  }

  async size() {
    if (this._size !== null) return this._size
    const blob = await this._ensureBlob()
    if (this._isBlobs && blob.blockMap && typeof this._target.getByteLength === 'function') {
      this._size = await this._target.getByteLength(blob)
    } else {
      this._size = Number(blob.byteLength || 0)
    }
    return this._size
  }

  async _readDirectFromCore(blob, start, want, signal) {
    const absStart = (blob.byteOffset || 0) + start
    const blockEnd = (blob.blockOffset || 0) + (blob.blockLength || 0)
    let index = blob.blockOffset || 0
    let relOffset = 0
    if (start > 0) {
      const seekRes = await this._core.seek(absStart)
      if (!seekRes) return new Uint8Array(0)
      index = seekRes[0]
      relOffset = seekRes[1]
    }
    const chunks = []
    let remaining = want
    let total = 0
    while (remaining > 0 && index < blockEnd) {
      checkAborted(signal)
      const block = await this._core.get(index, { wait: this._wait, timeout: this._timeout })
      if (!block) break
      let slice = relOffset > 0 ? block.subarray(relOffset) : block
      relOffset = 0
      if (slice.byteLength > remaining) slice = slice.subarray(0, remaining)
      chunks.push(slice)
      total += slice.byteLength
      remaining -= slice.byteLength
      index++
    }
    return concatChunks(chunks, total)
  }

  async _openStream(blob, start, length) {
    if (this._isBlobs) {
      return this._target.createReadStream(blob, {
        start,
        length,
        wait: this._wait,
        timeout: this._timeout
      })
    }
    const ByteStream = await loadByteStreamCtor()
    if (ByteStream && typeof this._core.session === 'function') {
      // hypercore-byte-stream closes its passed core in _teardown(); hand it a
      // lightweight session so the caller's core stays open across range reads.
      const session = this._core.session({ wait: this._wait, timeout: this._timeout })
      return new ByteStream(session, blob, {
        start,
        length,
        prefetch: this._prefetch
      })
    }
    return null
  }

  async read(offset, length, opts = {}) {
    checkAborted(opts.signal)
    if (this._closed || length <= 0) return new Uint8Array(0)
    const totalSize = await this.size()
    const start = Math.max(0, Math.trunc(offset))
    if (start >= totalSize) return new Uint8Array(0)
    const want = Math.min(Math.trunc(length), totalSize - start)
    const blob = await this._ensureBlob()

    const stream = await this._openStream(blob, start, want)
    if (!stream) {
      return this._readDirectFromCore(blob, start, want, opts.signal)
    }
    this._activeStreams.add(stream)
    try {
      const data = await drainReadable(stream, opts.signal)
      return data.byteLength > want ? data.subarray(0, want) : data
    } finally {
      this._activeStreams.delete(stream)
    }
  }

  async *createReadStream(offset = 0, end = undefined, opts = {}) {
    checkAborted(opts.signal)
    const totalSize = await this.size()
    const start = Math.max(0, Math.trunc(offset))
    const limit = end === undefined ? totalSize : Math.min(totalSize, Math.trunc(end))
    if (start >= limit) return
    const length = limit - start
    const blob = await this._ensureBlob()
    const stream = await this._openStream(blob, start, length)
    if (!stream) {
      const data = await this._readDirectFromCore(blob, start, length, opts.signal)
      if (data.byteLength > 0) yield data
      return
    }
    this._activeStreams.add(stream)
    let onAbort = null
    if (opts.signal) {
      onAbort = () => stream.destroy(createAbortError(opts.signal.reason))
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      for await (const chunk of stream) {
        checkAborted(opts.signal)
        yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      }
    } finally {
      this._activeStreams.delete(stream)
      if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort)
    }
  }

  async close() {
    if (this._closed) return
    this._closed = true
    for (const s of [...this._activeStreams]) {
      s.destroy()
    }
    this._activeStreams.clear()
    if (this._ownCore && this._target && typeof this._target.close === 'function') {
      await this._target.close()
    }
  }
}

export default HyperblobSource
