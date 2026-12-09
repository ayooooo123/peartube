import { utf8Decode, utf8Encode } from '#runtime'
import { STEP_SLOT_BYTES, STREAM_BLOCK_BYTES } from './constants.js'

export {
  STREAM_BLOCK_BYTES,
  STEP_SLOT_BYTES,
  HOST_WOULD_BLOCK,
  STEP_NEED_BYTES,
  STEP_NEEDS_FULL,
  STEP_ERROR,
  STEP_EOF,
  STEP_DONE,
  STEP_MSE_INIT,
  STEP_MSE_SEGMENT,
  STEP_VIDEO_RGBA,
  STEP_AUDIO_PLANAR_F32,
  STEP_SUB_TEXT,
  STEP_SUB_BITMAP,
  STEP_VIDEO_YUV420,
  STEP_VIDEO_PACKET,
  STEP_YIELD,
  STEP_YIELD_BLOCK,
  STEP_MSE_AUDIO_INIT,
  STEP_MSE_AUDIO_SEGMENT,
  MODE_SOFTWARE,
  MODE_MSE,
  MODE_WEBCODECS,
  STEP,
  MODE,
  MODE_BY_NAME,
  KIND_BY_STEP,
  decodeSegment
} from './constants.js'

function toU8(data) {
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(0)
}

export class WasmAbi {
  constructor(instance) {
    this.instance = instance
    this.exports = instance.exports
    this._slotPtr = this.exports.pt_step_slot_ptr ? this.exports.pt_step_slot_ptr() >>> 0 : 0
    this._slotBuf = null
    this._slotView = null
    this._cachedBlocks = new Set()
    this._headBytes = 0
    this._tailBytes = 0
    this._partialBytes = 0
    this._prewarmBytes = 0
    this.info = this.readAbiJson()
    this.tier = (this.info && this.info.tier) || 'lite'
  }

  get memory() {
    return this.exports.memory
  }

  memoryBytes() {
    if (!this.exports || !this.exports.memory) return 0
    return this.exports.memory.buffer.byteLength
  }

  _view(ptr, len) {
    return new Uint8Array(this.exports.memory.buffer, ptr >>> 0, len >>> 0)
  }

  copyOut(ptr, len) {
    const n = len >>> 0
    if (n === 0 || !ptr) return new Uint8Array(0)
    return new Uint8Array(this.exports.memory.buffer, ptr >>> 0, n).slice()
  }

  _withTempBuf(bytes, fn) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return fn(0, 0)
    const ptr = this.exports.pt_alloc(u8.byteLength) >>> 0
    if (!ptr) throw new Error(`WASM pt_alloc(${u8.byteLength}) failed`)
    try {
      this._view(ptr, u8.byteLength).set(u8)
      return fn(ptr, u8.byteLength)
    } finally {
      this.exports.pt_free(ptr, u8.byteLength)
    }
  }

  readJson() {
    const ptr = this.exports.pt_json_ptr() >>> 0
    const len = this.exports.pt_json_len() >>> 0
    if (!ptr || !len) return null
    const text = utf8Decode(this._view(ptr, len))
    return text ? JSON.parse(text) : null
  }

  readAbiJson() {
    if (!this.exports.pt_abi_json) return null
    this.exports.pt_abi_json()
    return this.readJson()
  }

  _ensureSlotView() {
    if (!this._slotPtr) return null
    const buf = this.exports.memory.buffer
    if (buf !== this._slotBuf) {
      this._slotBuf = buf
      this._slotView = new DataView(buf, this._slotPtr, STEP_SLOT_BYTES)
    }
    return this._slotView
  }

  // Exact 88-byte C-layout StepSlot from web/src/lib.rs (#[repr(C, align(8))])
  readStepSlot() {
    const dv = this._ensureSlotView()
    if (!dv) {
      return {
        pts: this.outPts(),
        dur: this.outDur(),
        maxEvictCap: 0,
        reservedF64: 0,
        ptr: this.outPtr(),
        len: this.outLen(),
        w: this.outW(),
        h: this.outH(),
        x: this.outX(),
        y: this.outY(),
        cw: this.outCw(),
        ch: this.outCh(),
        rate: this.outRate(),
        samples: this.outSamples(),
        readReq: this.takeReadReq(),
        yieldFlags: 0,
        bufferedAhead: 0,
        reservedU32: 0
      }
    }
    return {
      pts: dv.getFloat64(0, true),
      dur: dv.getFloat64(8, true),
      maxEvictCap: dv.getFloat64(16, true),
      reservedF64: dv.getFloat64(24, true),
      ptr: dv.getUint32(32, true),
      len: dv.getUint32(36, true),
      w: dv.getUint32(40, true),
      h: dv.getUint32(44, true),
      x: dv.getInt32(48, true),
      y: dv.getInt32(52, true),
      cw: dv.getUint32(56, true),
      ch: dv.getUint32(60, true),
      rate: dv.getUint32(64, true),
      samples: dv.getUint32(68, true),
      readReq: dv.getUint32(72, true),
      yieldFlags: dv.getUint32(76, true),
      bufferedAhead: dv.getUint32(80, true),
      reservedU32: dv.getUint32(84, true)
    }
  }

  open(extHint = '') {
    const extBytes = utf8Encode(extHint)
    const rc = this._withTempBuf(extBytes, (ptr, len) => this.exports.pt_open(ptr, len))
    return { rc, payload: this.readJson() }
  }

  configure(videoStream, audioStream, subStream, modeCode) {
    const rc = this.exports.pt_configure(
      videoStream | 0,
      audioStream | 0,
      subStream | 0,
      modeCode | 0
    )
    return { rc, payload: rc < 0 ? this.readJson() : null }
  }

  setAudioMse(enabled) {
    if (this.exports.pt_set_audio_mse) {
      this.exports.pt_set_audio_mse(enabled ? 1 : 0)
    }
  }

  setSubStream(subStream, curSecs = 0) {
    const rc = this.exports.pt_set_sub_stream(subStream | 0, curSecs)
    return { rc, payload: rc < 0 ? this.readJson() : null }
  }

  prepareMkvCues() {
    return this.exports.pt_prepare_mkv_cues ? this.exports.pt_prepare_mkv_cues() : 0
  }

  injectMkvCue(timeSecs, clusterOff) {
    if (!this.exports.pt_inject_mkv_cue) return 0
    return this.exports.pt_inject_mkv_cue(timeSecs, BigInt(clusterOff))
  }

  seekHint(targetSecs) {
    if (!this.exports.pt_seek_hint) return null
    const hit = this.exports.pt_seek_hint(targetSecs)
    if (hit !== 1) return null
    return {
      timeSecs: this.outPts(),
      clusterOffset: Math.trunc(this.outDur()),
      relPos: this.outW()
    }
  }

  seekEx(targetSecs, snapKeyframe = false, emitInit = true) {
    const rc = this.exports.pt_seek_ex(targetSecs, snapKeyframe ? 1 : 0, emitInit ? 1 : 0)
    return {
      rc,
      pts: this.outPts(),
      payload: rc < 0 ? this.readJson() : null
    }
  }

  seekClusterOff(opts) {
    const { targetSecs, clusterOffset, cueTimeSecs, snapKeyframe = true, emitInit = true } = opts
    const rc = this.exports.pt_seek_cluster_off(
      targetSecs,
      BigInt(clusterOffset),
      cueTimeSecs,
      snapKeyframe ? 1 : 0,
      emitInit ? 1 : 0
    )
    return {
      rc,
      pts: this.outPts(),
      payload: rc < 0 ? this.readJson() : null
    }
  }

  setClock(clockSecs) {
    if (this.exports.pt_set_clock) this.exports.pt_set_clock(clockSecs)
  }

  setHidden(hidden) {
    if (this.exports.pt_set_hidden) this.exports.pt_set_hidden(hidden ? 1 : 0)
  }

  step() {
    return this.exports.pt_step()
  }

  stepFast(opts) {
    if (!this.exports.pt_step_fast || !this._slotPtr) {
      return this.exports.pt_step()
    }
    const {
      nowWallMs = Date.now(),
      clockPlaying = false,
      streamingMode = true,
      pageHidden = false,
      streamLen = 0,
      nowPerfMs = nowWallMs,
      wcSpanSec = 0,
      wcInFlight = 0
    } = opts || {}
    return this.exports.pt_step_fast(
      nowWallMs,
      clockPlaying ? 1 : 0,
      streamingMode ? 1 : 0,
      pageHidden ? 1 : 0,
      BigInt(streamLen),
      nowPerfMs,
      wcSpanSec,
      wcInFlight >>> 0
    )
  }

  close() {
    if (this.exports && this.exports.pt_close) this.exports.pt_close()
  }

  outPtr() {
    return this.exports.pt_out_ptr() >>> 0
  }

  outLen() {
    return this.exports.pt_out_len() >>> 0
  }

  outPts() {
    return this.exports.pt_out_pts()
  }

  outDur() {
    return this.exports.pt_out_dur()
  }

  outW() {
    return this.exports.pt_out_w() >>> 0
  }

  outH() {
    return this.exports.pt_out_h() >>> 0
  }

  outX() {
    return this.exports.pt_out_x() | 0
  }

  outY() {
    return this.exports.pt_out_y() | 0
  }

  outCw() {
    return this.exports.pt_out_cw() >>> 0
  }

  outCh() {
    return this.exports.pt_out_ch() >>> 0
  }

  outRate() {
    return this.exports.pt_out_rate() >>> 0
  }

  outSamples() {
    return this.exports.pt_out_samples() >>> 0
  }

  clearAll() {
    if (this.exports.pt_cache_clear_all) this.exports.pt_cache_clear_all()
    this._cachedBlocks.clear()
    this._headBytes = 0
    this._tailBytes = 0
    this._partialBytes = 0
    this._prewarmBytes = 0
  }

  resetStream() {
    if (this.exports.pt_cache_reset_stream) this.exports.pt_cache_reset_stream()
  }

  setStreamLen(streamLen) {
    if (this.exports.pt_cache_set_stream_len) {
      this.exports.pt_cache_set_stream_len(BigInt(streamLen))
    }
  }

  setHead(bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return
    this._withTempBuf(u8, (ptr, len) => {
      this.exports.pt_cache_put_head(ptr, len)
    })
    this._headBytes = Math.min(u8.byteLength, STREAM_BLOCK_BYTES)
    this._cachedBlocks.add(0)
  }

  setTail(start, bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return
    this._withTempBuf(u8, (ptr, len) => {
      this.exports.pt_cache_put_tail(BigInt(start), ptr, len)
    })
    this._tailBytes = u8.byteLength
  }

  setPartial(start, bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return
    this._withTempBuf(u8, (ptr, len) => {
      this.exports.pt_cache_set_partial(BigInt(start), ptr, len)
    })
    this._partialBytes = u8.byteLength
  }

  appendPartial(start, bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return
    this._withTempBuf(u8, (ptr, len) => {
      this.exports.pt_cache_append_partial(BigInt(start), ptr, len)
    })
    this._partialBytes += u8.byteLength
  }

  setPrewarm(start, bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) {
      this.clearPrewarm()
      return
    }
    this._withTempBuf(u8, (ptr, len) => {
      this.exports.pt_cache_set_prewarm(BigInt(start), ptr, len)
    })
    this._prewarmBytes = u8.byteLength
  }

  clearPrewarm() {
    if (this.exports.pt_cache_clear_prewarm) this.exports.pt_cache_clear_prewarm()
    this._prewarmBytes = 0
  }

  promotePrewarm() {
    if (!this.exports.pt_cache_promote_prewarm) return false
    const promoted = this.exports.pt_cache_promote_prewarm() !== 0
    if (promoted) {
      this._partialBytes = this._prewarmBytes
      this._prewarmBytes = 0
    }
    return promoted
  }

  // Zero-copy block commit directly into WASM StreamCache block slot
  putBlock(idx, bytes) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return -1
    const blockIdx = idx >>> 0
    if (this.exports.pt_cache_alloc_block && this.exports.pt_cache_commit_block) {
      const ptr = this.exports.pt_cache_alloc_block(blockIdx, u8.byteLength) >>> 0
      if (!ptr) return -1
      this._view(ptr, u8.byteLength).set(u8)
      const evicted = this.exports.pt_cache_commit_block(blockIdx, u8.byteLength)
      this._cachedBlocks.add(blockIdx)
      if (evicted >= 0) this._cachedBlocks.delete(evicted)
      return evicted
    }
    const evicted = this._withTempBuf(u8, (ptr, len) => {
      return this.exports.pt_cache_put_block(blockIdx, ptr, len)
    })
    this._cachedBlocks.add(blockIdx)
    if (evicted >= 0) this._cachedBlocks.delete(evicted)
    return evicted
  }

  putChunk(idx, writeOff, bytes, complete = false) {
    const u8 = toU8(bytes)
    if (u8.byteLength === 0) return -1
    const blockIdx = idx >>> 0
    const ptr = this.exports.pt_cache_alloc_chunk(blockIdx, writeOff >>> 0, u8.byteLength) >>> 0
    if (!ptr) return -1
    this._view(ptr, u8.byteLength).set(u8)
    const validLen = (writeOff >>> 0) + u8.byteLength
    const evicted = this.exports.pt_cache_commit_chunk(blockIdx, validLen, complete ? 1 : 0)
    this._cachedBlocks.add(blockIdx)
    if (evicted >= 0) this._cachedBlocks.delete(evicted)
    return evicted
  }

  blockState(idx) {
    const raw = this.exports.pt_cache_block_state(idx >>> 0) >>> 0
    return {
      raw,
      complete: (raw & 0x8000_0000) !== 0,
      validLen: raw & 0x7fff_ffff
    }
  }

  blockCount() {
    return this.exports.pt_cache_block_count ? this.exports.pt_cache_block_count() >>> 0 : 0
  }

  cacheBytes() {
    let total = this._headBytes + this._tailBytes + this._partialBytes + this._prewarmBytes
    for (const idx of [...this._cachedBlocks]) {
      const state = this.blockState(idx)
      if (state.validLen === 0) this._cachedBlocks.delete(idx)
      else total += state.validLen
    }
    return total
  }

  setInflight(idx, active) {
    if (this.exports.pt_cache_set_inflight) {
      this.exports.pt_cache_set_inflight(idx >>> 0, active ? 1 : 0)
    }
  }

  clearInflight() {
    if (this.exports.pt_cache_clear_inflight) this.exports.pt_cache_clear_inflight()
  }

  takeReadReq() {
    return this.exports.pt_cache_take_read_req ? this.exports.pt_cache_take_read_req() >>> 0 : 0
  }

  seekOffset() {
    if (!this.exports.pt_cache_seek_offset) return -1
    return Number(this.exports.pt_cache_seek_offset())
  }

  lastPostedBlock() {
    return this.exports.pt_cache_last_posted_block
      ? this.exports.pt_cache_last_posted_block() | 0
      : -1
  }

  shouldYield(streamingMode, pageHidden, streamLen, nowMs) {
    if (!this.exports.pt_cache_should_yield) return 0
    return (
      this.exports.pt_cache_should_yield(
        streamingMode ? 1 : 0,
        pageHidden ? 1 : 0,
        BigInt(streamLen),
        nowMs
      ) >>> 0
    )
  }

  cacheMissOffset() {
    if (!this.exports.pt_cache_miss_offset) return null
    return Number(this.exports.pt_cache_miss_offset())
  }

  cacheMissLen() {
    if (!this.exports.pt_cache_miss_len) return null
    return this.exports.pt_cache_miss_len() >>> 0
  }

  dispose() {
    this._cachedBlocks.clear()
    this._slotView = null
    this._slotBuf = null
    this._slotPtr = 0
    this.exports = null
    this.instance = null
  }
}
