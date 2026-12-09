import { compileModule, createAbortController, instantiateModule, nowMs } from '#runtime'
import { checkAborted } from './abort.js'
import {
  HOST_WOULD_BLOCK,
  MODE_BY_NAME,
  STEP_EOF,
  STEP_NEED_BYTES,
  STEP_NEEDS_FULL,
  STEP_YIELD,
  STEP_YIELD_BLOCK,
  STREAM_BLOCK_BYTES,
  WasmAbi,
  decodeSegment
} from './abi.js'
import { StreamCacheLoader } from './cache-loader.js'

const DEFAULT_HEAD_PROBE = STREAM_BLOCK_BYTES
const DEFAULT_TAIL_PROBE = 512 * 1024
const DEFAULT_MAX_WOULD_BLOCK = 32
const MAX_STEP_ITERATIONS = 1024

function makeCodedError(message, code) {
  const err = new Error(message)
  err.code = code
  return err
}

function normalizeStreamIdx(val) {
  if (val === null || val === undefined || val === false) return -1
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? n | 0 : -1
}

function resolveModeCode(mode, manifest) {
  if (typeof mode === 'number') return mode | 0
  if (typeof mode === 'string') {
    const key = mode.toLowerCase()
    if (key in MODE_BY_NAME) return MODE_BY_NAME[key]
    throw new TypeError(`Unknown output mode: ${mode}`)
  }
  return manifest && manifest.mseType ? MODE_BY_NAME.mse : MODE_BY_NAME.software
}

export class WasmMediaPlayer {
  constructor(source, opts = {}) {
    if (!source || typeof source.size !== 'function' || typeof source.read !== 'function') {
      throw new TypeError('WasmMediaPlayer requires a source implementing size() and read()')
    }
    this._source = source
    this._hasSyncRead = typeof source.readSync === 'function'
    this._opts = opts
    this._tier = opts.tier === 'full' ? 'full' : 'lite'
    this._autoUpgrade = opts.autoUpgrade !== false
    this._ownSource = Boolean(opts.ownSource)
    this._ext = opts.ext !== undefined ? String(opts.ext) : String(source.ext || '')
    this._maxWouldBlockRetries = Math.max(1, opts.maxWouldBlockRetries || DEFAULT_MAX_WOULD_BLOCK)
    this._streaming = opts.streaming !== false
    this._abi = null
    this._streamLen = 0
    this._pendingMiss = null
    this._ctl = createAbortController()
    this._opened = false
    this._configured = false
    this._eof = false
    this._destroyed = false
    this._lastPts = 0
    this._config = null
    this.manifest = null
    this._stats = {
      bytesRead: 0,
      syncReads: 0,
      asyncReads: 0,
      wouldBlockRetries: 0
    }
    this._loader = new StreamCacheLoader(source, {
      headProbeBytes: Math.max(64 * 1024, opts.headProbeBytes || DEFAULT_HEAD_PROBE),
      tailProbeBytes: Math.max(
        0,
        opts.tailProbeBytes !== undefined ? opts.tailProbeBytes : DEFAULT_TAIL_PROBE
      ),
      stats: this._stats,
      signal: this._ctl.signal
    })
  }

  get tier() {
    return this._tier
  }

  get destroyed() {
    return this._destroyed
  }

  _tierCompileOpts(tier) {
    const nested = this._opts[tier]
    if (nested && typeof nested === 'object') return { ...nested, tier }
    if (tier === 'full') {
      return {
        tier: 'full',
        wasmBytes:
          this._opts.wasmFullBytes ||
          (this._opts.tier === 'full' ? this._opts.wasmBytes : undefined),
        wasmPath:
          this._opts.wasmFullPath || (this._opts.tier === 'full' ? this._opts.wasmPath : undefined),
        wasmUrl:
          this._opts.wasmFullUrl || (this._opts.tier === 'full' ? this._opts.wasmUrl : undefined),
        wasmModule:
          this._opts.wasmFullModule ||
          (this._opts.tier === 'full' ? this._opts.wasmModule : undefined),
        noCache: this._opts.noCache
      }
    }
    return {
      tier: 'lite',
      wasmBytes: this._opts.wasmBytes,
      wasmPath: this._opts.wasmPath,
      wasmUrl: this._opts.wasmUrl,
      wasmModule: this._opts.wasmModule,
      noCache: this._opts.noCache
    }
  }

  _makeHostImports() {
    return {
      env: {
        host_stream_len: () => BigInt(this._streamLen),
        host_read_at: (offBig, dstPtr, len) =>
          this._handleHostReadAt(Number(offBig), dstPtr >>> 0, len >>> 0)
      }
    }
  }

  _handleHostReadAt(offset, dstPtr, reqLen) {
    if (this._destroyed || !this._abi || reqLen === 0) return -1
    if (this._hasSyncRead) {
      try {
        const dst = new Uint8Array(this._abi.memory.buffer, dstPtr, reqLen)
        const n = this._source.readSync(offset, dst)
        if (n > 0) {
          this._stats.syncReads++
          this._stats.bytesRead += n
        }
        return n
      } catch (err) {
        void err
        return -1
      }
    }
    this._pendingMiss = { offset, len: reqLen }
    return HOST_WOULD_BLOCK
  }

  async _loadTier(tier) {
    const imports = this._makeHostImports()
    let instance
    if (typeof this._opts.instantiate === 'function') {
      instance = await this._opts.instantiate(tier, imports)
    } else {
      const mod = await compileModule(this._tierCompileOpts(tier))
      instance = await instantiateModule(mod, imports)
    }
    const abi = new WasmAbi(instance)
    this._abi = abi
    this._tier = abi.tier || tier
    this._loader.attach(abi, this._streamLen)
    return abi
  }

  _takeMissRange() {
    const abiOff = this._abi ? this._abi.cacheMissOffset() : null
    const abiLen = this._abi ? this._abi.cacheMissLen() : null
    const hostMiss = this._pendingMiss
    this._pendingMiss = null
    if (abiOff !== null && abiOff >= 0) {
      return { offset: abiOff, len: abiLen || STREAM_BLOCK_BYTES }
    }
    if (hostMiss) return hostMiss
    return null
  }

  async _upgradeToFull(signal) {
    const oldAbi = this._abi
    this._abi = null
    if (oldAbi) {
      oldAbi.close()
      oldAbi.clearAll()
      oldAbi.dispose()
    }
    await this._loadTier('full')
    this._abi.clearAll()
    this._abi.setStreamLen(this._streamLen)
    await this._loader.stageProbes(signal)
  }

  async _openCurrentTier(signal) {
    for (let attempt = 0; attempt <= this._maxWouldBlockRetries; attempt++) {
      checkAborted(signal)
      this._pendingMiss = null
      const { rc, payload } = this._abi.open(this._ext)
      if (rc === 0) {
        this.manifest = payload
        this._opened = true
        this._eof = false
        return payload
      }
      const miss = this._takeMissRange()
      if ((rc === STEP_NEED_BYTES || (rc < 0 && miss !== null)) && miss !== null) {
        this._stats.wouldBlockRetries++
        const ok = await this._loader.ensureRange(miss.offset, miss.len, signal)
        if (ok) continue
      }
      if (rc === STEP_NEEDS_FULL) {
        if (this._autoUpgrade && this._tier !== 'full') {
          await this._upgradeToFull(signal)
          continue
        }
        throw makeCodedError(
          (payload && payload.error) || 'Stream requires full WASM engine',
          'NEEDS_FULL'
        )
      }
      throw new Error((payload && payload.error) || `pt_open failed with code ${rc}`)
    }
    throw new Error('Exceeded max would-block retries while opening stream')
  }

  async open(opts = {}) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    checkAborted(opts.signal)
    this._streamLen = await this._source.size({ signal: opts.signal })
    if (!Number.isFinite(this._streamLen) || this._streamLen <= 0) {
      throw new Error('Media source has zero bytes')
    }
    await this._loadTier(this._tier)
    this._abi.clearAll()
    this._abi.setStreamLen(this._streamLen)
    await this._loader.stageProbes(opts.signal)
    return this._openCurrentTier(opts.signal)
  }

  async configure(opts = {}) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    if (!this._opened || !this._abi) throw new Error('Call open() before configure()')
    checkAborted(opts.signal)

    const vIdx = normalizeStreamIdx(
      opts.video !== undefined ? opts.video : this.manifest.defaultVideo
    )
    const aIdx = normalizeStreamIdx(
      opts.audio !== undefined ? opts.audio : this.manifest.defaultAudio
    )
    const sIdx = normalizeStreamIdx(
      opts.subtitle !== undefined ? opts.subtitle : this.manifest.defaultSubtitle
    )
    const modeCode = resolveModeCode(opts.mode, this.manifest)
    const audioMse = Boolean(opts.audioMse)

    this._abi.setAudioMse(audioMse)
    let res = this._abi.configure(vIdx, aIdx, sIdx, modeCode)
    if (res.rc === STEP_NEEDS_FULL) {
      if (this._autoUpgrade && this._tier !== 'full') {
        await this._upgradeToFull(opts.signal)
        await this._openCurrentTier(opts.signal)
        this._abi.setAudioMse(audioMse)
        res = this._abi.configure(vIdx, aIdx, sIdx, modeCode)
      } else {
        throw makeCodedError(
          (res.payload && res.payload.error) || 'Tracks require full WASM engine',
          'NEEDS_FULL'
        )
      }
    }
    if (res.rc < 0) {
      throw new Error(
        (res.payload && res.payload.error) || `pt_configure failed with code ${res.rc}`
      )
    }

    this._config = {
      video: vIdx,
      audio: aIdx,
      subtitle: sIdx,
      mode: opts.mode || (modeCode === MODE_BY_NAME.mse ? 'mse' : 'software'),
      modeCode,
      audioMse
    }
    this._configured = true
    this._eof = false
    return { tier: this._tier, ...this._config }
  }

  async nextSegment(opts = {}) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    if (!this._opened || !this._configured || !this._abi) {
      throw new Error('Call open() and configure() before nextSegment()')
    }
    if (this._eof) return null

    let streamingFlag = this._streaming
    let wbRetries = 0
    for (let iter = 0; iter < MAX_STEP_ITERATIONS; iter++) {
      checkAborted(opts.signal)
      checkAborted(this._ctl.signal)
      this._pendingMiss = null
      const code = this._abi.stepFast({
        nowWallMs: Date.now(),
        clockPlaying: false,
        streamingMode: streamingFlag,
        pageHidden: false,
        streamLen: this._streamLen,
        nowPerfMs: nowMs(),
        wcSpanSec: 0,
        wcInFlight: 0
      })
      const slot = this._abi.readStepSlot()

      if (code === STEP_EOF) {
        this._eof = true
        return null
      }
      if (code === STEP_YIELD) continue
      if (code === STEP_YIELD_BLOCK) {
        const blk = this._loader.pickBlockToFetch(slot)
        if (blk >= 0) {
          await this._loader.fetchBlock(blk, opts.signal)
          this._loader.prefetchBackground(blk + 1)
        } else {
          streamingFlag = false
        }
        continue
      }
      if (code < 0) {
        const miss = this._takeMissRange()
        if (
          (code === STEP_NEED_BYTES || miss !== null) &&
          miss !== null &&
          wbRetries < this._maxWouldBlockRetries
        ) {
          wbRetries++
          this._stats.wouldBlockRetries++
          const ok = await this._loader.ensureRange(miss.offset, miss.len, opts.signal)
          if (ok) continue
        }
        const errObj = this._abi.readJson()
        throw new Error((errObj && errObj.error) || `WASM step failed with code ${code}`)
      }

      const seg = decodeSegment(code, slot, this._abi)
      if (!seg) continue
      if (Number.isFinite(seg.pts) && seg.pts >= 0) this._lastPts = seg.pts
      if (slot.readReq & 1) this._loader.prefetchBackground(slot.readReq >>> 2)
      else if (slot.yieldFlags & 2) this._loader.prefetchBackground((slot.yieldFlags >>> 2) + 1)
      return seg
    }
    throw new Error('Exceeded max step iterations without producing a segment')
  }

  async *stream(opts = {}) {
    while (true) {
      checkAborted(opts.signal)
      const seg = await this.nextSegment(opts)
      if (seg === null) return
      yield seg
    }
  }

  async seek(timeSec, opts = {}) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    if (!this._opened || !this._abi) throw new Error('Call open() before seek()')
    checkAborted(opts.signal)

    const target = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0
    if (!this._hasSyncRead) {
      const hint = this._abi.seekHint(target)
      if (hint && hint.clusterOffset >= 0 && hint.clusterOffset < this._streamLen) {
        await this._loader.ensureRange(hint.clusterOffset, STREAM_BLOCK_BYTES, opts.signal)
      }
    }

    const snapKeyframe = opts.snapKeyframe !== false
    const emitInit = opts.emitInit !== false
    for (let attempt = 0; attempt <= this._maxWouldBlockRetries; attempt++) {
      checkAborted(opts.signal)
      this._pendingMiss = null
      const res = this._abi.seekEx(target, snapKeyframe, emitInit)
      if (res.rc === 0) {
        if (!this._hasSyncRead) {
          const seekOff = this._abi.seekOffset()
          if (seekOff >= 0 && seekOff < this._streamLen) {
            await this._loader.ensureRange(seekOff, STREAM_BLOCK_BYTES, opts.signal)
          }
        }
        this._eof = false
        this._lastPts = res.pts
        return res.pts
      }
      const miss = this._takeMissRange()
      if ((res.rc === STEP_NEED_BYTES || miss !== null) && miss !== null) {
        this._stats.wouldBlockRetries++
        const ok = await this._loader.ensureRange(miss.offset, miss.len, opts.signal)
        if (ok) continue
      }
      throw new Error((res.payload && res.payload.error) || `pt_seek_ex failed with code ${res.rc}`)
    }
    throw new Error('Exceeded max would-block retries during seek')
  }

  selectSubtitle(streamIndex, currentTimeSec = this._lastPts) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    if (!this._opened || !this._abi) throw new Error('Call open() before selectSubtitle()')
    const idx = normalizeStreamIdx(streamIndex)
    const { rc, payload } = this._abi.setSubStream(
      idx,
      Number.isFinite(currentTimeSec) ? currentTimeSec : 0
    )
    if (rc === STEP_NEEDS_FULL) {
      throw makeCodedError(
        (payload && payload.error) || 'Subtitle track requires full WASM engine',
        'NEEDS_FULL'
      )
    }
    if (rc < 0) {
      throw new Error((payload && payload.error) || `pt_set_sub_stream failed with code ${rc}`)
    }
    if (this._config) this._config.subtitle = idx
    return rc
  }

  async selectAudio(streamIndex, opts = {}) {
    if (this._destroyed) throw new Error('WasmMediaPlayer is destroyed')
    if (!this._opened || !this._configured) {
      throw new Error('Call open() and configure() before selectAudio()')
    }
    const targetTime = opts.timeSec !== undefined ? opts.timeSec : this._lastPts
    await this.configure({
      video: this._config.video,
      audio: streamIndex,
      subtitle: this._config.subtitle,
      mode: this._config.mode,
      audioMse: this._config.audioMse,
      signal: opts.signal
    })
    let landed = 0
    if (Number.isFinite(targetTime) && targetTime > 0) {
      landed = await this.seek(targetTime, {
        snapKeyframe: opts.snapKeyframe !== false,
        emitInit: opts.emitInit !== false,
        signal: opts.signal
      })
    }
    return { tier: this._tier, audio: this._config.audio, timeSec: landed }
  }

  memoryStats() {
    return {
      tier: this._tier,
      wasmLinearBytes: this._abi ? this._abi.memoryBytes() : 0,
      cachedBlocks: this._abi ? this._abi.blockCount() : 0,
      cachedBytes: this._abi ? this._abi.cacheBytes() : 0,
      bytesRead: this._stats.bytesRead,
      syncReads: this._stats.syncReads,
      asyncReads: this._stats.asyncReads,
      wouldBlockRetries: this._stats.wouldBlockRetries
    }
  }

  async destroy() {
    if (this._destroyed) return
    this._destroyed = true
    this._ctl.abort()
    await this._loader.dispose()
    if (this._abi) {
      this._abi.close()
      this._abi.clearAll()
      this._abi.dispose()
      this._abi = null
    }
    this._pendingMiss = null
    this._opened = false
    this._configured = false
    this._eof = true
    if (this._ownSource && typeof this._source.close === 'function') {
      await this._source.close()
    }
  }
}

export function createPlayer(source, opts = {}) {
  return new WasmMediaPlayer(source, opts)
}

export default WasmMediaPlayer
