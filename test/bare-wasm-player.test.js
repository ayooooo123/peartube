import b4a from 'b4a'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import {
  FileSource,
  HOST_WOULD_BLOCK,
  HttpRangeSource,
  HyperblobSource,
  MemorySource,
  STEP,
  STREAM_BLOCK_BYTES,
  WasmMediaPlayer,
  createAbortController,
  createPlayer,
  utf8Encode
} from '../packages/bare-wasm-player/index.js'

const isBare = typeof Bare !== 'undefined'

// Cross-runtime platform imports (Node vs Bare)
const fsMod = isBare ? (await import('bare-fs')).default : await import('node:fs')
const httpMod = isBare ? (await import('bare-http1')).default : await import('node:http')
const osMod = isBare ? (await import('bare-os')).default : await import('node:os')
const pathMod = isBare ? (await import('bare-path')).default : await import('node:path')

const assert = isBare
  ? {
      ok(cond, msg) {
        if (!cond) throw new Error(msg || 'Assertion failed: expected truthy')
      },
      equal(actual, expected, msg) {
        if (!Object.is(actual, expected)) {
          throw new Error(msg || `Assertion failed: expected ${expected}, got ${actual}`)
        }
      },
      notEqual(actual, expected, msg) {
        if (Object.is(actual, expected)) {
          throw new Error(msg || `Assertion failed: expected value not equal to ${expected}`)
        }
      },
      deepEqual(actual, expected, msg) {
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw new Error(
            msg || `Assertion failed: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`
          )
        }
      },
      async rejects(fn, pattern, msg) {
        let threw = false
        try {
          await (typeof fn === 'function' ? fn() : fn)
        } catch (err) {
          threw = true
          if (pattern instanceof RegExp && !pattern.test(String(err && err.message))) {
            throw new Error(msg || `Expected error matching ${pattern}, got: ${err}`)
          }
        }
        if (!threw) throw new Error(msg || 'Expected promise to reject')
      }
    }
  : (await import('node:assert/strict')).default

const bareTests = []
const nodeTestFn = isBare ? null : (await import('node:test')).default

function defineTest(name, fn) {
  if (isBare) {
    bareTests.push({ name, fn })
  } else {
    nodeTestFn(name, fn)
  }
}

function makeTempDir(prefix) {
  const dir = pathMod.join(
    osMod.tmpdir(),
    `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  )
  fsMod.mkdirSync(dir, { recursive: true })
  return dir
}

function removeDir(dir) {
  try {
    fsMod.rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    void err
  }
}

// --- Pure-JS binary media fixture builders (zero external binaries) ---

function createBitWriter() {
  const bytes = []
  let cur = 0
  let nbits = 0
  const bit = (b) => {
    cur = (cur << 1) | (b & 1)
    nbits++
    if (nbits === 8) {
      bytes.push(cur)
      cur = 0
      nbits = 0
    }
  }
  const bits = (val, n) => {
    for (let i = n - 1; i >= 0; i--) bit((val >>> i) & 1)
  }
  const ue = (v) => {
    const code = v + 1
    const len = Math.floor(Math.log2(code))
    for (let i = 0; i < len; i++) bit(0)
    bits(code, len + 1)
  }
  const se = (v) => ue(v <= 0 ? -2 * v : 2 * v - 1)
  const finishRbsp = () => {
    bit(1)
    while (nbits > 0) bit(0)
    return Uint8Array.from(bytes)
  }
  return { bit, bits, ue, se, finishRbsp }
}

function packH264Nal(headerByte, rbsp) {
  const out = [headerByte]
  let zeros = 0
  for (const b of rbsp) {
    if (zeros === 2 && b <= 3) {
      out.push(3)
      zeros = 0
    }
    out.push(b)
    zeros = b === 0 ? zeros + 1 : 0
  }
  return Uint8Array.from(out)
}

// Minimal ITU-T H.264 16x16 Baseline Profile SPS, PPS, avcC, and valid IDR slices
function createH264Codec() {
  const s = createBitWriter()
  s.bits(66, 8) // Baseline profile
  s.bits(0xc0, 8) // constraint_set0_flag | constraint_set1_flag
  s.bits(10, 8) // level 1.0
  s.ue(0) // sps_id
  s.ue(0) // log2_max_frame_num_minus4
  s.ue(2) // pic_order_cnt_type = 2
  s.ue(0) // max_num_ref_frames = 0
  s.bit(0) // gaps_in_frame_num_value_allowed_flag
  s.ue(0) // pic_width_in_mbs_minus1 (16px)
  s.ue(0) // pic_height_in_map_units_minus1 (16px)
  s.bit(1) // frame_mbs_only_flag
  s.bit(1) // direct_8x8_inference_flag
  s.bit(0) // frame_cropping_flag
  s.bit(0) // vui_parameters_present_flag
  const sps = packH264Nal(0x67, s.finishRbsp())

  const p = createBitWriter()
  p.ue(0) // pps_id
  p.ue(0) // sps_id
  p.bit(0) // CAVLC
  p.bit(0) // bottom_field_pic_order_in_frame_present_flag
  p.ue(0) // num_slice_groups_minus1
  p.ue(0) // num_ref_idx_l0_default_active_minus1
  p.ue(0) // num_ref_idx_l1_default_active_minus1
  p.bit(0) // weighted_pred_flag
  p.bits(0, 2) // weighted_bipred_idc
  p.se(0) // pic_init_qp_minus26
  p.se(0) // pic_init_qs_minus26
  p.se(0) // chroma_qp_index_offset
  p.bit(0) // deblocking_filter_control_present_flag
  p.bit(0) // constrained_intra_pred_flag
  p.bit(0) // redundant_pic_cnt_present_flag
  const pps = packH264Nal(0x68, p.finishRbsp())

  const makeIdr = (idrPicId) => {
    const sl = createBitWriter()
    sl.ue(0) // first_mb_in_slice
    sl.ue(7) // slice_type = I (all)
    sl.ue(0) // pps_id
    sl.bits(0, 4) // frame_num
    sl.ue(idrPicId & 15) // idr_pic_id
    sl.bit(0) // no_output_of_prior_pics_flag
    sl.bit(0) // long_term_reference_flag
    sl.se(0) // slice_qp_delta
    sl.ue(3) // I_16x16_2_0_0 (DC prediction, zero residual)
    sl.ue(0) // intra_chroma_pred_mode = DC
    sl.se(0) // mb_qp_delta
    sl.bit(1) // Intra16x16DCLevel total_coeff = 0 (nC = 0)
    const nal = packH264Nal(0x65, sl.finishRbsp())
    return Uint8Array.from([
      (nal.length >>> 24) & 0xff,
      (nal.length >>> 16) & 0xff,
      (nal.length >>> 8) & 0xff,
      nal.length & 0xff,
      ...nal
    ])
  }

  const avcC = Uint8Array.from([
    1,
    sps[1],
    sps[2],
    sps[3],
    0xff,
    0xe1,
    (sps.length >> 8) & 0xff,
    sps.length & 0xff,
    ...sps,
    1,
    (pps.length >> 8) & 0xff,
    pps.length & 0xff,
    ...pps
  ])
  return { avcC, makeIdr }
}

function ebmlId(id) {
  const out = []
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff)
  return Uint8Array.from(out)
}

function ebmlVint(n) {
  if (n < 0x7f) return Uint8Array.from([0x80 | n])
  if (n < 0x3fff) return Uint8Array.from([0x40 | (n >> 8), n & 0xff])
  if (n < 0x1fffff) return Uint8Array.from([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff])
  return Uint8Array.from([0x10 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
}

function ebmlUint(v) {
  if (v === 0) return Uint8Array.from([0])
  const out = []
  for (let n = v; n > 0; n = Math.floor(n / 256)) out.unshift(n & 0xff)
  return Uint8Array.from(out)
}

function f64be(v) {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setFloat64(0, v, false)
  return b
}

function ebmlEl(id, body) {
  return b4a.concat([ebmlId(id), ebmlVint(body.byteLength), body])
}

function mkvSimpleBlock(trackNum, relMs, flags, payload) {
  const hdr = new Uint8Array(4)
  hdr[0] = 0x80 | trackNum
  new DataView(hdr.buffer).setInt16(1, relMs, false)
  hdr[3] = flags
  return ebmlEl(0xa3, b4a.concat([hdr, payload]))
}

function flacCrc8(bytes) {
  let c = 0
  for (const b of bytes) {
    c ^= b
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff
  }
  return c
}

function flacCrc16(bytes) {
  let c = 0
  for (const b of bytes) {
    c ^= b << 8
    for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x8005) & 0xffff : (c << 1) & 0xffff
  }
  return c
}

// 48 kHz stereo 16-bit FLAC CodecPrivate ('fLaC' + STREAMINFO, blocksize 1152)
function createFlacCodecPrivate() {
  const si = new Uint8Array(42)
  si.set(b4a.from('fLaC'), 0)
  si[4] = 0x80
  si[7] = 34
  si[8] = 0x04
  si[9] = 0x80
  si[10] = 0x04
  si[11] = 0x80
  si[18] = 0x0b
  si[19] = 0xb8
  si[20] = 0x02
  si[21] = 0xf0
  return si
}

function createFlacFrame(frameNum, sampleVal) {
  const hdr = [0xff, 0xf8, 0x9a, 0x18, frameNum & 0x7f]
  hdr.push(flacCrc8(hdr))
  const hi = (sampleVal >> 8) & 0xff
  const lo = sampleVal & 0xff
  const body = Uint8Array.from([...hdr, 0x00, hi, lo, 0x00, hi, lo])
  const c16 = flacCrc16(body)
  return Uint8Array.from([...body, (c16 >> 8) & 0xff, c16 & 0xff])
}

function buildPcmFrame(sampleRate, channels, ms, freqHz) {
  const frames = Math.round((sampleRate * ms) / 1000)
  const buf = new Uint8Array(frames * channels * 2)
  const dv = new DataView(buf.buffer)
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 4000)
    for (let ch = 0; ch < channels; ch++) {
      dv.setInt16((i * channels + ch) * 2, sample, true)
    }
  }
  return buf
}

// Multi-cluster MKV: H.264 16x16 video + 2x 48 kHz stereo FLAC audio + SRT subtitle + Cues
function buildMkvFixture(h264) {
  const flacPrivate = createFlacCodecPrivate()
  const ebml = ebmlEl(
    0x1a45dfa3,
    b4a.concat([
      ebmlEl(0x4286, ebmlUint(1)),
      ebmlEl(0x4282, b4a.from('matroska')),
      ebmlEl(0x4287, ebmlUint(4))
    ])
  )
  const info = ebmlEl(
    0x1549a966,
    b4a.concat([ebmlEl(0x2ad7b1, ebmlUint(1_000_000)), ebmlEl(0x4489, f64be(3000))])
  )
  const videoTrack = ebmlEl(
    0xae,
    b4a.concat([
      ebmlEl(0xd7, ebmlUint(1)),
      ebmlEl(0x73c5, ebmlUint(1)),
      ebmlEl(0x83, ebmlUint(1)),
      ebmlEl(0x86, b4a.from('V_MPEG4/ISO/AVC')),
      ebmlEl(0x63a2, h264.avcC),
      ebmlEl(0xe0, b4a.concat([ebmlEl(0xb0, ebmlUint(16)), ebmlEl(0xba, ebmlUint(16))]))
    ])
  )
  const makeAudioTrack = (trackNum) =>
    ebmlEl(
      0xae,
      b4a.concat([
        ebmlEl(0xd7, ebmlUint(trackNum)),
        ebmlEl(0x73c5, ebmlUint(trackNum)),
        ebmlEl(0x83, ebmlUint(2)),
        ebmlEl(0x86, b4a.from('A_FLAC')),
        ebmlEl(0x63a2, flacPrivate),
        ebmlEl(
          0xe1,
          b4a.concat([
            ebmlEl(0xb5, f64be(48000)),
            ebmlEl(0x9f, ebmlUint(2)),
            ebmlEl(0x6264, ebmlUint(16))
          ])
        )
      ])
    )
  const subTrack = ebmlEl(
    0xae,
    b4a.concat([
      ebmlEl(0xd7, ebmlUint(4)),
      ebmlEl(0x73c5, ebmlUint(4)),
      ebmlEl(0x83, ebmlUint(0x11)),
      ebmlEl(0x86, b4a.from('S_TEXT/UTF8'))
    ])
  )
  const tracks = ebmlEl(
    0x1654ae6b,
    b4a.concat([videoTrack, makeAudioTrack(2), makeAudioTrack(3), subTrack])
  )

  // Pad between clusters with EBML Void so the MKV spans > 64 KiB and exercises
  // async-only HOST_WOULD_BLOCK / range fetches with small headProbeBytes.
  const voidPad = ebmlEl(0xec, new Uint8Array(24 * 1024))
  const clusters = []
  const clusterOffsets = []
  let segOffset = info.byteLength + tracks.byteLength

  for (let c = 0; c < 3; c++) {
    clusterOffsets.push({ timeMs: c * 1000, relPos: segOffset })
    const blocks = [ebmlEl(0xe7, ebmlUint(c * 1000))]
    for (let f = 0; f < 10; f++) {
      blocks.push(mkvSimpleBlock(1, f * 100, 0x80, h264.makeIdr(c * 10 + f)))
      for (let a = 0; a < 4; a++) {
        const audioRelMs = f * 100 + a * 24
        const seq = (c * 40 + f * 4 + a) & 0x7f
        blocks.push(mkvSimpleBlock(2, audioRelMs, 0x80, createFlacFrame(seq, 400)))
        blocks.push(mkvSimpleBlock(3, audioRelMs, 0x80, createFlacFrame(seq, 800)))
      }
    }
    const cueText = c === 0 ? 'Hello PearTube' : `Cue ${c + 1}`
    const subBlock = b4a.concat([Uint8Array.from([0x84, 0, 0, 0]), b4a.from(cueText)])
    blocks.push(ebmlEl(0xa0, b4a.concat([ebmlEl(0xa1, subBlock), ebmlEl(0x9b, ebmlUint(900))])))
    const cluster = ebmlEl(0x1f43b675, b4a.concat(blocks))
    clusters.push(cluster)
    segOffset += cluster.byteLength
    if (c < 2) {
      clusters.push(voidPad)
      segOffset += voidPad.byteLength
    }
  }

  const cuePoints = clusterOffsets.map(({ timeMs, relPos }) =>
    ebmlEl(
      0xbb,
      b4a.concat([
        ebmlEl(0xb3, ebmlUint(timeMs)),
        ebmlEl(0xb7, b4a.concat([ebmlEl(0xf7, ebmlUint(1)), ebmlEl(0xf1, ebmlUint(relPos))]))
      ])
    )
  )
  const cues = ebmlEl(0x1c53bb6b, b4a.concat(cuePoints))
  const segment = ebmlEl(0x18538067, b4a.concat([info, tracks, ...clusters, cues]))
  const merged = b4a.concat([ebml, segment])
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
}

function u32be(v) {
  return Uint8Array.from([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff])
}

function u16be(v) {
  return Uint8Array.from([(v >>> 8) & 0xff, v & 0xff])
}

function mp4Box(type, ...parts) {
  const body = b4a.concat(parts)
  return b4a.concat([u32be(8 + body.byteLength), b4a.from(type), body])
}

function mp4FullBox(type, ver, flags, ...parts) {
  return mp4Box(
    type,
    Uint8Array.from([ver, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]),
    ...parts
  )
}

// Valid ftyp + mdat + moov MP4 carrying 20 H.264 16x16 IDR frames (2.0s)
function buildMp4Fixture(h264) {
  const sampleCount = 20
  const samples = []
  for (let i = 0; i < sampleCount; i++) samples.push(h264.makeIdr(i))
  const ftyp = mp4Box('ftyp', b4a.from('isom'), u32be(0x200), b4a.from('isomiso2avc1mp41'))
  const mdat = mp4Box('mdat', b4a.concat(samples))
  const mdatDataOffset = ftyp.byteLength + 8

  const identityMatrix = b4a.concat([
    u32be(0x00010000),
    new Uint8Array(12),
    u32be(0x00010000),
    new Uint8Array(12),
    u32be(0x40000000)
  ])
  const mvhd = mp4FullBox(
    'mvhd',
    0,
    0,
    u32be(0),
    u32be(0),
    u32be(1000),
    u32be(2000),
    u32be(0x00010000),
    u16be(0x0100),
    new Uint8Array(10),
    identityMatrix,
    new Uint8Array(24),
    u32be(2)
  )
  const tkhd = mp4FullBox(
    'tkhd',
    0,
    3,
    u32be(0),
    u32be(0),
    u32be(1),
    u32be(0),
    u32be(2000),
    new Uint8Array(8),
    u16be(0),
    u16be(0),
    u16be(0),
    u16be(0),
    identityMatrix,
    u32be(16 << 16),
    u32be(16 << 16)
  )
  const mdhd = mp4FullBox(
    'mdhd',
    0,
    0,
    u32be(0),
    u32be(0),
    u32be(1000),
    u32be(2000),
    u16be(0x55c4),
    u16be(0)
  )
  const hdlr = mp4FullBox(
    'hdlr',
    0,
    0,
    u32be(0),
    b4a.from('vide'),
    new Uint8Array(12),
    b4a.from('VideoHandler\0')
  )
  const vmhd = mp4FullBox('vmhd', 0, 1, new Uint8Array(8))
  const dinf = mp4Box('dinf', mp4FullBox('dref', 0, 0, u32be(1), mp4FullBox('url ', 0, 1)))
  const avc1 = mp4Box(
    'avc1',
    new Uint8Array(6),
    u16be(1),
    new Uint8Array(16),
    u16be(16),
    u16be(16),
    u32be(0x00480000),
    u32be(0x00480000),
    u32be(0),
    u16be(1),
    new Uint8Array(32),
    u16be(0x0018),
    u16be(0xffff),
    mp4Box('avcC', h264.avcC)
  )
  const stsd = mp4FullBox('stsd', 0, 0, u32be(1), avc1)
  const stts = mp4FullBox('stts', 0, 0, u32be(1), u32be(sampleCount), u32be(100))
  const stsc = mp4FullBox('stsc', 0, 0, u32be(1), u32be(1), u32be(sampleCount), u32be(1))
  const stsz = mp4FullBox(
    'stsz',
    0,
    0,
    u32be(0),
    u32be(sampleCount),
    ...samples.map((s) => u32be(s.byteLength))
  )
  const stco = mp4FullBox('stco', 0, 0, u32be(1), u32be(mdatDataOffset))
  const stss = mp4FullBox('stss', 0, 0, u32be(sampleCount), ...samples.map((_, i) => u32be(i + 1)))
  const stbl = mp4Box('stbl', stsd, stts, stss, stsc, stsz, stco)
  const moov = mp4Box(
    'moov',
    mvhd,
    mp4Box('trak', tkhd, mp4Box('mdia', mdhd, hdlr, mp4Box('minf', vmhd, dinf, stbl)))
  )
  const merged = b4a.concat([ftyp, mdat, moov])
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
}

// Valid 16 kHz stereo 16-bit PCM RIFF WAVE (triggers STEP_NEEDS_FULL in lite pt_open)
function buildWavFixture() {
  const sampleRate = 16000
  const channels = 2
  const pcm = buildPcmFrame(sampleRate, channels, 1000, 440)
  const out = new Uint8Array(44 + pcm.byteLength)
  const dv = new DataView(out.buffer)
  out.set(b4a.from('RIFF'), 0)
  dv.setUint32(4, 36 + pcm.byteLength, true)
  out.set(b4a.from('WAVEfmt '), 8)
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, channels, true)
  dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * channels * 2, true)
  dv.setUint16(32, channels * 2, true)
  dv.setUint16(34, 16, true)
  out.set(b4a.from('data'), 36)
  dv.setUint32(40, pcm.byteLength, true)
  out.set(pcm, 44)
  return out
}

function generateFixtures() {
  const dir = makeTempDir('peartube-bare-wasm-fixtures')
  const h264 = createH264Codec()
  const mkvBytes = buildMkvFixture(h264)
  const mp4Bytes = buildMp4Fixture(h264)
  const wavBytes = buildWavFixture()
  const mkvPath = pathMod.join(dir, 'sample.mkv')
  fsMod.writeFileSync(mkvPath, mkvBytes)
  return {
    dir,
    mkvPath,
    mkvBytes,
    mp4Bytes,
    wavBytes,
    cleanup() {
      removeDir(dir)
    }
  }
}

function hasFourCC(u8, fourcc) {
  if (!u8 || u8.byteLength < 8) return false
  const needle = utf8Encode(fourcc)
  for (let i = 0; i <= u8.byteLength - 4; i++) {
    if (
      u8[i] === needle[0] &&
      u8[i + 1] === needle[1] &&
      u8[i + 2] === needle[2] &&
      u8[i + 3] === needle[3]
    ) {
      return true
    }
  }
  return false
}

async function startRangeServer(bytes) {
  let rangeRequests = 0
  let headRequests = 0
  const srv = httpMod.createServer((req, res) => {
    if (req.method === 'HEAD') {
      headRequests++
      res.writeHead(200, {
        'Content-Length': String(bytes.byteLength),
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/x-matroska'
      })
      res.end()
      return
    }
    const rangeHeader = req.headers.range || req.headers.Range
    if (rangeHeader) {
      rangeRequests++
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader))
      if (!m) {
        res.writeHead(416)
        res.end()
        return
      }
      const start = Number(m[1])
      const end = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1
      const slice = bytes.subarray(start, end + 1)
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
        'Content-Length': String(slice.byteLength),
        'Accept-Ranges': 'bytes'
      })
      res.end(b4a.from(slice.buffer, slice.byteOffset, slice.byteLength))
      return
    }
    res.writeHead(200, { 'Content-Length': String(bytes.byteLength) })
    res.end(b4a.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address()
  return {
    url: `http://127.0.0.1:${addr.port}/sample.mkv`,
    stats: () => ({ rangeRequests, headRequests }),
    close: () => new Promise((resolve) => srv.close(() => resolve()))
  }
}

// Minimal mock WASM exports exercising STEP_NEED_BYTES (-3) + pt_cache_miss_offset/len
function createNeedBytesMockInstance(streamBytes, imports) {
  const mem = new WebAssembly.Memory({ initial: 16 })
  let allocCursor = 4096
  const slotPtr = 1024
  let jsonPtr = 0
  let jsonLen = 0
  let missOff = 0
  let missLen = 0
  let openCalls = 0
  let seekCalls = 0
  let stepCalls = 0
  let emitted = false
  let curPts = 0
  const cachedBlocks = new Map()
  const staged = new Map()

  const writeJson = (obj) => {
    const enc = utf8Encode(JSON.stringify(obj))
    const p = allocCursor
    allocCursor += (enc.byteLength + 15) & ~15
    new Uint8Array(mem.buffer, p, enc.byteLength).set(enc)
    jsonPtr = p
    jsonLen = enc.byteLength
    return enc.byteLength
  }

  const hasRange = (off, len) => {
    const firstBlk = Math.floor(off / STREAM_BLOCK_BYTES)
    const lastBlk = Math.floor((off + len - 1) / STREAM_BLOCK_BYTES)
    for (let b = firstBlk; b <= lastBlk; b++) {
      if (!cachedBlocks.has(b)) return false
    }
    return true
  }

  const exports = {
    memory: mem,
    pt_alloc(len) {
      const p = allocCursor
      const next = p + ((len + 15) & ~15)
      if (next > mem.buffer.byteLength) {
        const needPages = Math.ceil((next - mem.buffer.byteLength) / 65536)
        mem.grow(needPages)
      }
      allocCursor = next
      return p
    },
    pt_free() {},
    pt_json_ptr: () => jsonPtr,
    pt_json_len: () => jsonLen,
    pt_step_slot_ptr: () => slotPtr,
    pt_abi_json() {
      return writeJson({ tier: 'lite', step: { needBytes: STEP.NEED_BYTES } })
    },
    pt_cache_clear_all() {
      cachedBlocks.clear()
      staged.clear()
    },
    pt_cache_set_stream_len() {},
    pt_cache_put_head(ptr, len) {
      cachedBlocks.set(0, new Uint8Array(mem.buffer, ptr, len).slice())
    },
    pt_cache_put_tail() {},
    pt_cache_set_partial() {},
    pt_cache_set_inflight() {},
    pt_cache_alloc_block(idx, len) {
      const p = exports.pt_alloc(len)
      staged.set(idx, { ptr: p, len })
      return p
    },
    pt_cache_commit_block(idx, len) {
      const s = staged.get(idx)
      if (s) {
        cachedBlocks.set(idx, new Uint8Array(mem.buffer, s.ptr, len).slice())
        staged.delete(idx)
      }
      return -1
    },
    pt_cache_block_state(idx) {
      const b = cachedBlocks.get(idx)
      return b ? 0x8000_0000 | b.byteLength : 0
    },
    pt_cache_block_count: () => cachedBlocks.size,
    pt_cache_seek_offset: () => -1n,
    pt_cache_last_posted_block: () => 0,
    pt_cache_take_read_req: () => 0,
    pt_cache_miss_offset: () => BigInt(missOff),
    pt_cache_miss_len: () => missLen,
    pt_open() {
      openCalls++
      const wantOff = STREAM_BLOCK_BYTES
      const wantLen = 1024
      if (!hasRange(wantOff, wantLen)) {
        const hostRc = imports.env.host_read_at(BigInt(wantOff), 2048, wantLen)
        if (hostRc === HOST_WOULD_BLOCK) {
          missOff = wantOff
          missLen = wantLen
          return STEP.NEED_BYTES
        }
      }
      writeJson({
        tier: 'lite',
        container: 'matroska',
        duration: 10,
        width: 16,
        height: 16,
        mseType: 'video/mp4; codecs="avc1.42c00a"',
        tracks: [{ stream: 0, kind: 'video', codec: 'h264' }],
        defaultVideo: 0,
        defaultAudio: null,
        defaultSubtitle: null
      })
      return 0
    },
    pt_set_audio_mse() {},
    pt_configure: () => 0,
    pt_seek_hint: () => 0,
    pt_seek_ex(target) {
      seekCalls++
      const wantOff = 2 * STREAM_BLOCK_BYTES
      const wantLen = 512
      if (!hasRange(wantOff, wantLen)) {
        const hostRc = imports.env.host_read_at(BigInt(wantOff), 2048, wantLen)
        if (hostRc === HOST_WOULD_BLOCK) {
          missOff = wantOff
          missLen = wantLen
          return STEP.NEED_BYTES
        }
      }
      curPts = target
      emitted = false
      return 0
    },
    pt_out_pts: () => curPts,
    pt_step_fast() {
      stepCalls++
      const wantOff = 3 * STREAM_BLOCK_BYTES
      const wantLen = 256
      if (!hasRange(wantOff, wantLen)) {
        const hostRc = imports.env.host_read_at(BigInt(wantOff), 2048, wantLen)
        if (hostRc === HOST_WOULD_BLOCK) {
          missOff = wantOff
          missLen = wantLen
          return STEP.NEED_BYTES
        }
      }
      if (emitted) return STEP.EOF
      emitted = true
      const payload = streamBytes.subarray(wantOff, wantOff + 16)
      const dataPtr = exports.pt_alloc(payload.byteLength)
      new Uint8Array(mem.buffer, dataPtr, payload.byteLength).set(payload)
      const dv = new DataView(mem.buffer, slotPtr, 88)
      dv.setFloat64(0, curPts, true)
      dv.setFloat64(8, curPts + 1.0, true)
      dv.setFloat64(16, 0, true)
      dv.setUint32(32, dataPtr, true)
      dv.setUint32(36, payload.byteLength, true)
      dv.setUint32(40, Math.round(curPts * 1000), true)
      dv.setUint32(72, 0, true)
      dv.setUint32(76, 0, true)
      return STEP.MSE_SEGMENT
    },
    pt_close() {}
  }

  return {
    exports,
    counts: () => ({ openCalls, seekCalls, stepCalls })
  }
}

const fixtures = generateFixtures()

defineTest(
  'MemorySource: MKV + MP4 fMP4 MSE remuxing, stream(), seek(), selectAudio(), selectSubtitle(), memoryStats(), destroy()',
  async () => {
    // 1. MKV with video + 2 audio tracks + SRT subtitle
    const mkvSource = new MemorySource(fixtures.mkvBytes, { ext: 'mkv' })
    const player = createPlayer(mkvSource)
    try {
      const manifest = await player.open()
      assert.equal(manifest.tier, 'lite')
      assert.equal(manifest.container, 'matroska')
      assert.ok(manifest.duration >= 2.5, `expected duration >= 2.5s, got ${manifest.duration}`)
      assert.ok(
        manifest.mseType && manifest.mseType.includes('avc1'),
        `expected H.264 mseType, got ${manifest.mseType}`
      )

      const audioTracks = manifest.tracks.filter((t) => t.kind === 'audio')
      const subTracks = manifest.tracks.filter((t) => t.kind === 'subtitle')
      assert.equal(audioTracks.length, 2, 'expected 2 audio tracks')
      assert.equal(subTracks.length, 1, 'expected 1 subtitle track')

      const cfg = await player.configure({
        mode: 'mse',
        audioMse: true,
        subtitle: subTracks[0].stream
      })
      assert.equal(cfg.tier, 'lite')

      const seen = {
        mseInit: 0,
        mseSeg: 0,
        mseAudioInit: 0,
        mseAudioSeg: 0,
        subText: []
      }
      for await (const seg of player.stream()) {
        assert.ok(seg.data instanceof Uint8Array && seg.data.byteLength > 0)
        if (seg.kind === 'mse-init') {
          seen.mseInit++
          assert.ok(
            hasFourCC(seg.data, 'ftyp') && hasFourCC(seg.data, 'moov'),
            'MSE init must contain ftyp+moov'
          )
        } else if (seg.kind === 'mse-segment') {
          seen.mseSeg++
          assert.ok(
            hasFourCC(seg.data, 'moof') && hasFourCC(seg.data, 'mdat'),
            'MSE segment must contain moof+mdat'
          )
        } else if (seg.kind === 'mse-audio-init') {
          seen.mseAudioInit++
          assert.ok(hasFourCC(seg.data, 'ftyp'), 'Audio MSE init must contain ftyp')
        } else if (seg.kind === 'mse-audio-segment') {
          seen.mseAudioSeg++
          assert.ok(hasFourCC(seg.data, 'moof'), 'Audio MSE segment must contain moof')
        } else if (seg.kind === 'sub-text') {
          seen.subText.push(seg.text)
        }
      }

      assert.equal(seen.mseInit, 1, 'expected 1 MSE video init segment')
      assert.ok(seen.mseSeg >= 2, `expected >= 2 MSE video segments, got ${seen.mseSeg}`)
      assert.equal(seen.mseAudioInit, 1, 'expected 1 MSE audio init segment')
      assert.ok(seen.mseAudioSeg >= 1, `expected >= 1 MSE audio segments, got ${seen.mseAudioSeg}`)
      assert.ok(
        seen.subText.some((t) => t.includes('Hello PearTube')),
        `expected SRT subtitle cue, got ${JSON.stringify(seen.subText)}`
      )

      // Seek to 1.0s and pull post-seek segments
      const landed = await player.seek(1.0)
      assert.ok(landed >= 0 && landed <= 1.5, `expected landed seek near 1.0s, got ${landed}`)
      const postSeekInit = await player.nextSegment()
      assert.ok(postSeekInit !== null)
      assert.equal(postSeekInit.kind, 'mse-init')

      // Subtitle switch in-place without tearing down A/V
      const disabledRes = player.selectSubtitle(-1, landed)
      assert.ok(disabledRes >= 0)
      const enabledRes = player.selectSubtitle(subTracks[0].stream, landed)
      assert.ok(enabledRes >= 0)

      // Audio track switch
      const audioRes = await player.selectAudio(audioTracks[1].stream, { timeSec: 1.0 })
      assert.equal(audioRes.audio, audioTracks[1].stream)

      // Memory stats before destroy
      const stats = player.memoryStats()
      assert.equal(stats.tier, 'lite')
      assert.ok(stats.wasmLinearBytes > 0)
      assert.ok(stats.cachedBlocks >= 1)
      assert.ok(stats.cachedBytes > 0)
      assert.ok(stats.bytesRead >= fixtures.mkvBytes.byteLength)

      // Destroy reclaims WASM reference cleanly
      await player.destroy()
      const afterStats = player.memoryStats()
      assert.equal(afterStats.wasmLinearBytes, 0)
      assert.equal(afterStats.cachedBlocks, 0)
      assert.equal(player.destroyed, true)
    } finally {
      await player.destroy()
    }

    // 2. MP4 fixture via MemorySource + AbortController cancellation on stream()
    const mp4Source = new MemorySource(fixtures.mp4Bytes, { ext: 'mp4' })
    const mp4Player = createPlayer(mp4Source)
    try {
      const mp4Manifest = await mp4Player.open()
      assert.equal(mp4Manifest.container, 'mp4')
      assert.equal(mp4Manifest.tier, 'lite')
      await mp4Player.configure({ mode: 'mse' })

      const ctl = createAbortController()
      let pulled = 0
      await assert.rejects(async () => {
        for await (const seg of mp4Player.stream({ signal: ctl.signal })) {
          assert.ok(seg.data.byteLength > 0)
          pulled++
          if (pulled === 2) ctl.abort('stop-early')
        }
      }, /stop-early/)
      assert.equal(pulled, 2)
    } finally {
      await mp4Player.destroy()
    }
  }
)

defineTest(
  'FileSource: reads MKV from local file via bare-fs / node:fs with sync random access',
  async () => {
    const fileSource = new FileSource(fixtures.mkvPath)
    const player = createPlayer(fileSource, { ownSource: true })
    try {
      const manifest = await player.open()
      assert.equal(manifest.container, 'matroska')
      assert.equal(manifest.tier, 'lite')
      await player.configure({ mode: 'mse' })

      let mseSegs = 0
      let audioChunks = 0
      for await (const seg of player.stream()) {
        if (seg.kind === 'mse-segment') mseSegs++
        else if (seg.kind === 'audio-planar-f32') {
          audioChunks++
          assert.equal(seg.channels, 2)
          assert.ok(seg.rate > 0 && seg.samples > 0)
        }
      }
      assert.ok(mseSegs >= 2, `expected >= 2 MSE video segments, got ${mseSegs}`)
      assert.ok(audioChunks >= 1, `expected >= 1 planar f32 audio chunks, got ${audioChunks}`)

      // Direct FileSource stream API check
      let streamedBytes = 0
      for await (const chunk of fileSource.createReadStream(0, 4096)) {
        streamedBytes += chunk.byteLength
      }
      assert.equal(streamedBytes, 4096)
    } finally {
      await player.destroy()
    }
  }
)

defineTest(
  'HyperblobSource: stores MKV in Corestore + Hyperblobs and remuxes fMP4 segments (async-only, no readSync)',
  async () => {
    const storeDir = makeTempDir('peartube-hyperblob-test')
    const store = new Corestore(storeDir)
    try {
      const core = store.get({ name: 'mkv-blobs' })
      const blobs = new Hyperblobs(core, { blockSize: 16 * 1024 })
      await blobs.ready()
      const blobId = await blobs.put(b4a.from(fixtures.mkvBytes))

      // Test both Hypercore + blobId (hypercore-byte-stream path) AND Hyperblobs instance directly
      const coreSource = new HyperblobSource(core, blobId, { ext: 'mkv' })
      assert.equal(typeof coreSource.readSync, 'undefined', 'HyperblobSource must be async-only')
      const player = createPlayer(coreSource, {
        headProbeBytes: 64 * 1024,
        tailProbeBytes: 0
      })
      try {
        const manifest = await player.open()
        assert.equal(manifest.container, 'matroska')
        assert.equal(manifest.tier, 'lite')
        await player.configure({ mode: 'mse' })

        let initCount = 0
        let segCount = 0
        for await (const seg of player.stream()) {
          if (seg.kind === 'mse-init') initCount++
          if (seg.kind === 'mse-segment') {
            segCount++
            assert.ok(hasFourCC(seg.data, 'moof'))
          }
        }
        assert.equal(initCount, 1)
        assert.ok(segCount >= 2, `expected >= 2 fMP4 segments from Hyperblob, got ${segCount}`)

        // Seeking on async-only HyperblobSource
        const landed = await player.seek(1.5)
        assert.ok(landed >= 0 && landed <= 2.5)
        const firstAfterSeek = await player.nextSegment()
        assert.ok(firstAfterSeek !== null)

        const stats = player.memoryStats()
        assert.equal(stats.syncReads, 0, 'HyperblobSource must use zero sync reads')
        assert.ok(stats.asyncReads >= 1)
      } finally {
        await player.destroy()
      }

      // Verify caller's core is still open and readable via Hyperblobs wrapper too
      const blobsSource = new HyperblobSource(blobs, blobId, { ext: 'mkv' })
      const sz = await blobsSource.size()
      assert.equal(sz, fixtures.mkvBytes.byteLength)
      const head = await blobsSource.read(0, 4)
      assert.deepEqual([...head], [0x1a, 0x45, 0xdf, 0xa3])
      await blobsSource.close()
    } finally {
      await store.close()
      removeDir(storeDir)
    }
  }
)

defineTest(
  'HttpRangeSource: streams MKV over local HTTP Range server via bare-http1 / fetch',
  async () => {
    const srv = await startRangeServer(fixtures.mkvBytes)
    const source = new HttpRangeSource(srv.url)
    const player = createPlayer(source, { ownSource: true })
    try {
      const manifest = await player.open()
      assert.equal(manifest.container, 'matroska')
      assert.equal(manifest.tier, 'lite')
      await player.configure({ mode: 'mse' })

      let mseInit = 0
      let mseSeg = 0
      for await (const seg of player.stream()) {
        if (seg.kind === 'mse-init') mseInit++
        if (seg.kind === 'mse-segment') mseSeg++
      }
      assert.equal(mseInit, 1)
      assert.ok(mseSeg >= 2)
      assert.ok(srv.stats().rangeRequests >= 1, 'expected HTTP Range requests')
    } finally {
      await player.destroy()
      await srv.close()
    }
  }
)

defineTest(
  'Automatic lite -> full WASM upgrade on STEP_NEEDS_FULL (WAV container + software H.264 decode)',
  async () => {
    // 1. RIFF WAV triggers STEP_NEEDS_FULL inside pt_open()
    const wavSource = new MemorySource(fixtures.wavBytes, { ext: 'wav' })
    const wavPlayer = createPlayer(wavSource)
    try {
      assert.equal(wavPlayer.tier, 'lite')
      const manifest = await wavPlayer.open()
      assert.equal(wavPlayer.tier, 'full', 'WAV must auto-upgrade from lite to full on open()')
      assert.equal(manifest.tier, 'full')
      assert.equal(manifest.container, 'wav')

      await wavPlayer.configure({ mode: 'software' })
      let audioChunks = 0
      for await (const seg of wavPlayer.stream()) {
        if (seg.kind === 'audio-planar-f32') {
          audioChunks++
          assert.equal(seg.channels, 2)
          assert.equal(seg.rate, 16000)
          assert.ok(seg.samples > 0)
        }
      }
      assert.ok(audioChunks >= 2, `expected >= 2 decoded WAV audio chunks, got ${audioChunks}`)
    } finally {
      await wavPlayer.destroy()
    }

    // 2. H.264 MKV opens in lite, then auto-upgrades to full on configure({ mode: 'software' })
    const mkvSource = new MemorySource(fixtures.mkvBytes, { ext: 'mkv' })
    const swPlayer = createPlayer(mkvSource)
    try {
      const manifest = await swPlayer.open()
      assert.equal(manifest.tier, 'lite')
      const cfg = await swPlayer.configure({ mode: 'software' })
      assert.equal(
        cfg.tier,
        'full',
        'software video decode must auto-upgrade to full on configure()'
      )
      let frames = 0
      for await (const seg of swPlayer.stream()) {
        if (seg.kind === 'video-yuv420' || seg.kind === 'video-rgba') {
          frames++
          assert.equal(seg.width, 16)
          assert.equal(seg.height, 16)
          if (frames >= 3) break
        }
      }
      assert.ok(frames >= 3, `expected >= 3 decoded H.264 YUV/RGBA frames, got ${frames}`)
    } finally {
      await swPlayer.destroy()
    }

    // 3. With autoUpgrade: false, full-only RIFF AVI/WAV throws coded NEEDS_FULL error
    const fakeAvi = b4a.from(
      'RIFF\x24\x00\x00\x00AVI LIST\x10\x00\x00\x00hdrlavih\x00\x00\x00\x00',
      'binary'
    )
    const strictPlayer = createPlayer(new MemorySource(fakeAvi, { ext: 'avi' }), {
      autoUpgrade: false
    })
    try {
      let caught = null
      try {
        await strictPlayer.open()
      } catch (err) {
        caught = err
      }
      assert.ok(
        caught !== null && caught.code === 'NEEDS_FULL',
        'expected NEEDS_FULL error when autoUpgrade=false'
      )
    } finally {
      await strictPlayer.destroy()
    }
  }
)

defineTest(
  'HOST_WOULD_BLOCK / STEP_NEED_BYTES async fetch-and-retry state machine (open, seek, step)',
  async () => {
    const totalBytes = 4 * STREAM_BLOCK_BYTES
    const fakeBytes = new Uint8Array(totalBytes)
    for (let i = 0; i < 16; i++) {
      fakeBytes[3 * STREAM_BLOCK_BYTES + i] = 0xa0 + i
    }

    // Async-only source (no readSync!) so host_read_at returns HOST_WOULD_BLOCK (-2)
    const fetchedRanges = []
    const asyncOnlySource = {
      ext: 'mkv',
      async size() {
        return totalBytes
      },
      async read(offset, length) {
        fetchedRanges.push([offset, length])
        return fakeBytes.subarray(offset, Math.min(totalBytes, offset + length))
      }
    }

    let mockRef = null
    const player = new WasmMediaPlayer(asyncOnlySource, {
      headProbeBytes: 64 * 1024,
      tailProbeBytes: 0,
      instantiate: async (_tier, imports) => {
        mockRef = createNeedBytesMockInstance(fakeBytes, imports)
        return { exports: mockRef.exports }
      }
    })

    try {
      const manifest = await player.open()
      assert.equal(manifest.container, 'matroska')
      await player.configure({ mode: 'mse' })

      const landed = await player.seek(4.25)
      assert.equal(landed, 4.25)

      const seg = await player.nextSegment()
      assert.ok(seg !== null)
      assert.equal(seg.kind, 'mse-segment')
      assert.equal(seg.pts, 4.25)
      assert.equal(seg.data.byteLength, 16)
      assert.equal(seg.data[0], 0xa0)
      assert.equal(seg.data[15], 0xaf)

      const eof = await player.nextSegment()
      assert.equal(eof, null)

      const counts = mockRef.counts()
      assert.equal(counts.openCalls, 2, 'open must retry once after STEP_NEED_BYTES')
      assert.equal(counts.seekCalls, 2, 'seek must retry once after STEP_NEED_BYTES')
      assert.equal(
        counts.stepCalls,
        3,
        'step must retry after STEP_NEED_BYTES, emit segment, then EOF'
      )

      const stats = player.memoryStats()
      assert.equal(
        stats.wouldBlockRetries,
        3,
        'expected exactly 3 wouldBlockRetries (open + seek + step)'
      )
      assert.equal(stats.syncReads, 0)
      assert.ok(fetchedRanges.length >= 4)
    } finally {
      await player.destroy()
    }
  }
)

if (isBare) {
  let passed = 0
  let failed = 0
  try {
    for (const t of bareTests) {
      try {
        await t.fn()
        passed++
        console.log(`PASS [bare] ${t.name}`)
      } catch (err) {
        failed++
        console.error(`FAIL [bare] ${t.name}:`, err && err.stack ? err.stack : err)
      }
    }
  } finally {
    fixtures.cleanup()
  }
  console.log(`\nBare test summary: ${passed} passed, ${failed} failed`)
  if (failed > 0) Bare.exit(1)
} else {
  const proc = await import('node:process')
  proc.default.on('exit', () => fixtures.cleanup())
}
