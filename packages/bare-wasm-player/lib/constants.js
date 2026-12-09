import { utf8Decode } from '#runtime'

export const STREAM_BLOCK_BYTES = 2 * 1024 * 1024
export const STEP_SLOT_BYTES = 88
export const HOST_WOULD_BLOCK = -2

export const STEP_NEED_BYTES = -3
export const STEP_NEEDS_FULL = -2
export const STEP_ERROR = -1
export const STEP_EOF = 0
export const STEP_DONE = 0
export const STEP_MSE_INIT = 1
export const STEP_MSE_SEGMENT = 2
export const STEP_VIDEO_RGBA = 3
export const STEP_AUDIO_PLANAR_F32 = 4
export const STEP_SUB_TEXT = 5
export const STEP_SUB_BITMAP = 6
export const STEP_VIDEO_YUV420 = 7
export const STEP_VIDEO_PACKET = 8
export const STEP_YIELD = 9
export const STEP_YIELD_BLOCK = 10
export const STEP_MSE_AUDIO_INIT = 11
export const STEP_MSE_AUDIO_SEGMENT = 12

export const MODE_SOFTWARE = 0
export const MODE_MSE = 1
export const MODE_WEBCODECS = 2

export const STEP = Object.freeze({
  NEED_BYTES: STEP_NEED_BYTES,
  NEEDS_FULL: STEP_NEEDS_FULL,
  ERROR: STEP_ERROR,
  EOF: STEP_EOF,
  DONE: STEP_DONE,
  MSE_INIT: STEP_MSE_INIT,
  MSE_SEGMENT: STEP_MSE_SEGMENT,
  VIDEO_RGBA: STEP_VIDEO_RGBA,
  AUDIO_PLANAR_F32: STEP_AUDIO_PLANAR_F32,
  SUB_TEXT: STEP_SUB_TEXT,
  SUB_BITMAP: STEP_SUB_BITMAP,
  VIDEO_YUV420: STEP_VIDEO_YUV420,
  VIDEO_PACKET: STEP_VIDEO_PACKET,
  YIELD: STEP_YIELD,
  YIELD_BLOCK: STEP_YIELD_BLOCK,
  MSE_AUDIO_INIT: STEP_MSE_AUDIO_INIT,
  MSE_AUDIO_SEGMENT: STEP_MSE_AUDIO_SEGMENT
})

export const MODE = Object.freeze({
  SOFTWARE: MODE_SOFTWARE,
  MSE: MODE_MSE,
  WEBCODECS: MODE_WEBCODECS
})

export const MODE_BY_NAME = Object.freeze({
  software: MODE_SOFTWARE,
  mse: MODE_MSE,
  webcodecs: MODE_WEBCODECS
})

export const KIND_BY_STEP = Object.freeze({
  [STEP_MSE_INIT]: 'mse-init',
  [STEP_MSE_SEGMENT]: 'mse-segment',
  [STEP_MSE_AUDIO_INIT]: 'mse-audio-init',
  [STEP_MSE_AUDIO_SEGMENT]: 'mse-audio-segment',
  [STEP_VIDEO_RGBA]: 'video-rgba',
  [STEP_VIDEO_YUV420]: 'video-yuv420',
  [STEP_VIDEO_PACKET]: 'video-packet',
  [STEP_AUDIO_PLANAR_F32]: 'audio-planar-f32',
  [STEP_SUB_TEXT]: 'sub-text',
  [STEP_SUB_BITMAP]: 'sub-bitmap'
})

export function decodeSegment(code, slot, abi) {
  const kind = KIND_BY_STEP[code]
  if (!kind) return null
  const data = abi.copyOut(slot.ptr, slot.len)
  const base = { code, kind, pts: slot.pts, dur: slot.dur, data }

  if (code === STEP_MSE_INIT) {
    return { ...base, pts: 0, dur: 0 }
  }
  if (code === STEP_MSE_SEGMENT) {
    const keyPts = slot.w !== 0xffff_ffff ? slot.w / 1000 : null
    return {
      ...base,
      end: slot.dur,
      dur: Math.max(0, slot.dur - slot.pts),
      keyPts,
      maxEvictCap: slot.maxEvictCap
    }
  }
  if (code === STEP_MSE_AUDIO_INIT) {
    return { ...base, pts: 0, dur: 0, rate: slot.rate }
  }
  if (code === STEP_MSE_AUDIO_SEGMENT) {
    return {
      ...base,
      end: slot.dur,
      dur: Math.max(0, slot.dur - slot.pts),
      rate: slot.rate,
      samples: slot.samples
    }
  }
  if (code === STEP_VIDEO_RGBA) {
    return { ...base, dur: 0, width: slot.w, height: slot.h }
  }
  if (code === STEP_VIDEO_YUV420) {
    return {
      ...base,
      dur: 0,
      width: slot.w,
      height: slot.h,
      matrixId: slot.x,
      fullRange: slot.y !== 0
    }
  }
  if (code === STEP_VIDEO_PACKET) {
    return { ...base, keyframe: slot.w !== 0 }
  }
  if (code === STEP_AUDIO_PLANAR_F32) {
    const dur = slot.rate > 0 ? slot.samples / slot.rate : 0
    return { ...base, dur, rate: slot.rate, channels: 2, samples: slot.samples }
  }
  if (code === STEP_SUB_TEXT) {
    return {
      ...base,
      text: utf8Decode(data),
      end: slot.dur,
      dur: Math.max(0, slot.dur - slot.pts)
    }
  }
  if (code === STEP_SUB_BITMAP) {
    return {
      ...base,
      end: slot.dur,
      dur: Math.max(0, slot.dur - slot.pts),
      x: slot.x,
      y: slot.y,
      width: slot.w,
      height: slot.h,
      canvasWidth: slot.cw,
      canvasHeight: slot.ch
    }
  }
  return base
}
