import fs from 'node:fs'
import { checkAborted } from '../abort.js'

function inferExt(filePath) {
  if (typeof filePath !== 'string') return ''
  const dot = filePath.lastIndexOf('.')
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (dot <= slash || dot === filePath.length - 1) return ''
  return filePath.slice(dot + 1).toLowerCase()
}

function openAsync(filePath) {
  return new Promise((resolve, reject) => {
    fs.open(filePath, 'r', (err, fd) => {
      if (err) reject(err)
      else resolve(fd)
    })
  })
}

function fstatAsync(fd) {
  return new Promise((resolve, reject) => {
    fs.fstat(fd, (err, st) => {
      if (err) reject(err)
      else resolve(st)
    })
  })
}

function readAsync(fd, buf, offset, len, pos) {
  return new Promise((resolve, reject) => {
    fs.read(fd, buf, offset, len, pos, (err, bytesRead) => {
      if (err) reject(err)
      else resolve(bytesRead)
    })
  })
}

function closeAsync(fd) {
  return new Promise((resolve, reject) => {
    fs.close(fd, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export class FileSource {
  constructor(filePath, opts = {}) {
    if (typeof filePath !== 'string' || filePath.length === 0) {
      throw new TypeError('FileSource requires a non-empty file path')
    }
    this.path = filePath
    this.ext = opts.ext !== undefined ? opts.ext : inferExt(filePath)
    this._chunkSize = Math.max(4096, opts.chunkSize || 256 * 1024)
    this._fd = null
    this._size = null
    this._closed = false
  }

  _ensureOpenSync() {
    if (this._closed) throw new Error('FileSource is closed')
    if (this._fd === null) {
      this._fd = fs.openSync(this.path, 'r')
    }
    return this._fd
  }

  async _ensureOpen() {
    if (this._closed) throw new Error('FileSource is closed')
    if (this._fd === null) {
      this._fd = await openAsync(this.path)
    }
    return this._fd
  }

  async size() {
    if (this._size !== null) return this._size
    const fd = await this._ensureOpen()
    const st = await fstatAsync(fd)
    this._size = Number(st.size)
    return this._size
  }

  readSync(offset, dst) {
    if (this._closed || !dst || dst.byteLength === 0) return 0
    const fd = this._ensureOpenSync()
    if (this._size === null) {
      this._size = Number(fs.fstatSync(fd).size)
    }
    const start = Math.max(0, Math.trunc(offset))
    if (start >= this._size) return 0
    const want = Math.min(dst.byteLength, this._size - start)
    let total = 0
    while (total < want) {
      const n = fs.readSync(fd, dst, total, want - total, start + total)
      if (n <= 0) break
      total += n
    }
    return total
  }

  async read(offset, length, opts = {}) {
    checkAborted(opts.signal)
    if (this._closed || length <= 0) return new Uint8Array(0)
    const totalSize = await this.size()
    const start = Math.max(0, Math.trunc(offset))
    if (start >= totalSize) return new Uint8Array(0)
    const want = Math.min(Math.trunc(length), totalSize - start)
    const fd = await this._ensureOpen()
    const out = new Uint8Array(want)
    let filled = 0
    while (filled < want) {
      checkAborted(opts.signal)
      const n = await readAsync(fd, out, filled, want - filled, start + filled)
      if (n <= 0) break
      filled += n
    }
    return filled === want ? out : out.subarray(0, filled)
  }

  async *createReadStream(offset = 0, end = undefined, opts = {}) {
    checkAborted(opts.signal)
    const totalSize = await this.size()
    let pos = Math.max(0, Math.trunc(offset))
    const limit = end === undefined ? totalSize : Math.min(totalSize, Math.trunc(end))
    while (pos < limit) {
      checkAborted(opts.signal)
      const chunkLen = Math.min(this._chunkSize, limit - pos)
      const chunk = await this.read(pos, chunkLen, opts)
      if (chunk.byteLength === 0) break
      yield chunk
      pos += chunk.byteLength
    }
  }

  async close() {
    if (this._closed) return
    this._closed = true
    const fd = this._fd
    this._fd = null
    if (fd !== null) {
      await closeAsync(fd)
    }
  }
}

export default FileSource
