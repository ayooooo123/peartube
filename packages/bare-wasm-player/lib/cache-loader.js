import { checkAborted } from './abort.js'
import { STREAM_BLOCK_BYTES } from './constants.js'

// Manages async probe staging, deduplicated 2 MiB block fetches, and range
// caching into WASM StreamCache for WasmMediaPlayer.
export class StreamCacheLoader {
  constructor(source, opts) {
    this._source = source
    this._hasSyncRead = typeof source.readSync === 'function'
    this._headProbeBytes = opts.headProbeBytes
    this._tailProbeBytes = opts.tailProbeBytes
    this._stats = opts.stats
    this._signal = opts.signal
    this._abi = null
    this._streamLen = 0
    this._headProbe = null
    this._tailProbe = null
    this._tailProbeStart = 0
    this._inFlightBlocks = new Map()
    this._destroyed = false
  }

  attach(abi, streamLen) {
    this._abi = abi
    this._streamLen = streamLen
    this._inFlightBlocks.clear()
  }

  async readAsync(offset, length, signal) {
    checkAborted(signal)
    checkAborted(this._signal)
    const data = await this._source.read(offset, length, { signal: signal || this._signal })
    this._stats.asyncReads++
    this._stats.bytesRead += data.byteLength
    return data
  }

  isBlockComplete(blockIdx) {
    const start = (blockIdx >>> 0) * STREAM_BLOCK_BYTES
    if (start >= this._streamLen) return true
    const expectedLen = Math.min(STREAM_BLOCK_BYTES, this._streamLen - start)
    const state = this._abi.blockState(blockIdx)
    return state.complete && state.validLen >= expectedLen
  }

  async stageProbes(signal) {
    if (!this._headProbe) {
      const headLen = Math.min(this._streamLen, this._headProbeBytes)
      this._headProbe = await this.readAsync(0, headLen, signal)
    }
    this._abi.setHead(this._headProbe)

    if (this._tailProbeBytes > 0 && this._streamLen > this._headProbe.byteLength) {
      if (!this._tailProbe) {
        const rem = this._streamLen - this._headProbe.byteLength
        const tailLen = Math.min(rem, this._tailProbeBytes)
        this._tailProbeStart = this._streamLen - tailLen
        this._tailProbe = await this.readAsync(this._tailProbeStart, tailLen, signal)
      }
      if (this._tailProbe.byteLength > 0) {
        this._abi.setTail(this._tailProbeStart, this._tailProbe)
      }
    }
  }

  async fetchBlock(blockIdx, signal) {
    const idx = blockIdx >>> 0
    const start = idx * STREAM_BLOCK_BYTES
    if (start >= this._streamLen || !this._abi || this._destroyed) return false
    if (this.isBlockComplete(idx)) return true

    const existing = this._inFlightBlocks.get(idx)
    if (existing) return existing

    const task = (async () => {
      if (!this._abi || this._destroyed) return false
      this._abi.setInflight(idx, true)
      try {
        const want = Math.min(STREAM_BLOCK_BYTES, this._streamLen - start)
        const bytes = await this.readAsync(start, want, signal)
        if (!this._abi || this._destroyed || bytes.byteLength === 0) return false
        this._abi.putBlock(idx, bytes)
        return true
      } finally {
        this._inFlightBlocks.delete(idx)
        if (this._abi && !this._destroyed) this._abi.setInflight(idx, false)
      }
    })()

    this._inFlightBlocks.set(idx, task)
    return task
  }

  prefetchBackground(blockIdx) {
    if (this._hasSyncRead || this._destroyed || !this._abi) return
    const idx = blockIdx >>> 0
    if (idx * STREAM_BLOCK_BYTES >= this._streamLen) return
    if (this.isBlockComplete(idx) || this._inFlightBlocks.has(idx)) return
    this.fetchBlock(idx, this._signal).catch((err) => {
      void err
    })
  }

  async ensureRange(offset, length, signal) {
    const start = Math.max(0, Math.trunc(offset))
    if (start >= this._streamLen || this._destroyed || !this._abi) return false
    const want = Math.max(
      1,
      Math.min(Math.trunc(length || STREAM_BLOCK_BYTES), this._streamLen - start)
    )
    const end = Math.min(this._streamLen, start + want)
    const firstBlk = Math.floor(start / STREAM_BLOCK_BYTES)
    const lastBlk = Math.floor((end - 1) / STREAM_BLOCK_BYTES)
    let fetchedAny = false
    for (let blk = firstBlk; blk <= lastBlk; blk++) {
      const ok = await this.fetchBlock(blk, signal)
      if (ok) fetchedAny = true
    }
    if (!fetchedAny) {
      const bytes = await this.readAsync(start, end - start, signal)
      if (bytes.byteLength > 0 && this._abi && !this._destroyed) {
        this._abi.setPartial(start, bytes)
        fetchedAny = true
      }
    }
    return fetchedAny
  }

  pickBlockToFetch(slot) {
    const totalBlocks = Math.ceil(this._streamLen / STREAM_BLOCK_BYTES)
    const candidates = []
    if (slot.readReq & 1) candidates.push(slot.readReq >>> 2)
    if (slot.yieldFlags & 2) {
      const cur = slot.yieldFlags >>> 2
      candidates.push(cur, cur + 1)
    }
    const seekOff = this._abi.seekOffset()
    if (seekOff >= 0) {
      const sb = Math.floor(seekOff / STREAM_BLOCK_BYTES)
      candidates.push(sb, sb + 1)
    }
    const lastPosted = this._abi.lastPostedBlock()
    if (lastPosted >= 0) candidates.push(lastPosted, lastPosted + 1)

    for (const blk of candidates) {
      if (blk >= 0 && blk < totalBlocks && !this.isBlockComplete(blk)) return blk
    }
    for (let blk = 0; blk < totalBlocks; blk++) {
      if (!this.isBlockComplete(blk)) return blk
    }
    return -1
  }

  async dispose() {
    this._destroyed = true
    const pending = [...this._inFlightBlocks.values()]
    this._inFlightBlocks.clear()
    if (pending.length > 0) await Promise.allSettled(pending)
    this._abi = null
    this._headProbe = null
    this._tailProbe = null
  }
}
