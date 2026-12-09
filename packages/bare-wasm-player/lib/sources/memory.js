import { checkAborted } from '../abort.js'

function toBytes(input) {
  if (input instanceof Uint8Array) return input
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  throw new TypeError('MemorySource expects a Uint8Array, ArrayBufferView, or ArrayBuffer')
}

export class MemorySource {
  constructor(bytes, opts = {}) {
    this._bytes = toBytes(bytes)
    this._chunkSize = Math.max(1024, opts.chunkSize || 256 * 1024)
    this.ext = opts.ext || ''
    this._closed = false
  }

  async size() {
    if (this._closed) return 0
    return this._bytes.byteLength
  }

  readSync(offset, dst) {
    if (this._closed || !dst || dst.byteLength === 0) return 0
    const start = Math.max(0, Math.trunc(offset))
    if (start >= this._bytes.byteLength) return 0
    const avail = Math.min(dst.byteLength, this._bytes.byteLength - start)
    dst.set(this._bytes.subarray(start, start + avail), 0)
    return avail
  }

  async read(offset, length, opts = {}) {
    checkAborted(opts.signal)
    if (this._closed || length <= 0) return new Uint8Array(0)
    const start = Math.max(0, Math.trunc(offset))
    if (start >= this._bytes.byteLength) return new Uint8Array(0)
    const end = Math.min(this._bytes.byteLength, start + Math.trunc(length))
    return this._bytes.subarray(start, end)
  }

  async *createReadStream(offset = 0, end = undefined, opts = {}) {
    checkAborted(opts.signal)
    if (this._closed) return
    const total = this._bytes.byteLength
    let pos = Math.max(0, Math.trunc(offset))
    const limit = end === undefined ? total : Math.min(total, Math.trunc(end))
    while (pos < limit) {
      checkAborted(opts.signal)
      const next = Math.min(limit, pos + this._chunkSize)
      yield this._bytes.subarray(pos, next)
      pos = next
    }
  }

  async close() {
    this._closed = true
    this._bytes = new Uint8Array(0)
  }
}

export default MemorySource
