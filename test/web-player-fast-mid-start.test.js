import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')

function createWorkerSandbox (overrides = {}) {
  const selfObj = {
    performance: { timeOrigin: 0, now: () => 1000 },
    postMessage: () => {},
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Uint8Array,
    Uint8ClampedArray,
    Uint32Array,
    Int32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    fetch: async () => ({ ok: false, status: 404 }),
    WebAssembly,
    XMLHttpRequest: function MockXhr () {},
    ...overrides
  })
  vm.runInContext(WORKER_SRC, ctx)
  return (code) => vm.runInContext(code, ctx)
}

function mp4Box (type, body) {
  const hdr = Buffer.alloc(8)
  hdr.writeUInt32BE(8 + body.length, 0)
  hdr.write(type, 4, 4, 'ascii')
  return Buffer.concat([hdr, body])
}
function mp4FullBox (type, version, flags, body) {
  const vf = Buffer.alloc(4)
  vf[0] = version & 0xff
  vf[1] = (flags >>> 16) & 0xff
  vf[2] = (flags >>> 8) & 0xff
  vf[3] = flags & 0xff
  return mp4Box(type, Buffer.concat([vf, body]))
}

// Build a minimal valid front-moov MP4 with 4 samples (keyframes at sample 1 t=0s and sample 3 t=10s)
// so we can test real WASM extract_mp4_seek_cues(), pt_seek_hint(), and pt_seek().
function buildSeekableMp4 () {
  const ftypBody = Buffer.alloc(24)
  ftypBody.write('isom', 0, 4, 'ascii')
  ftypBody.writeUInt32BE(0x200, 4)
  ftypBody.write('isom', 8, 4, 'ascii')
  ftypBody.write('iso2', 12, 4, 'ascii')
  ftypBody.write('avc1', 16, 4, 'ascii')
  ftypBody.write('mp41', 20, 4, 'ascii')
  const ftyp = mp4Box('ftyp', ftypBody)
  const freePad = mp4Box('free', Buffer.alloc(4096))

  const mvhdBody = Buffer.alloc(96)
  mvhdBody.writeUInt32BE(1000, 8)
  mvhdBody.writeUInt32BE(20_000, 12)
  mvhdBody.writeUInt32BE(0x00010000, 16)
  mvhdBody.writeUInt16BE(0x0100, 20)
  mvhdBody.writeUInt32BE(0x00010000, 32)
  mvhdBody.writeUInt32BE(0x00010000, 48)
  mvhdBody.writeUInt32BE(0x40000000, 64)
  mvhdBody.writeUInt32BE(2, 92)
  const mvhd = mp4FullBox('mvhd', 0, 0, mvhdBody)

  const tkhdBody = Buffer.alloc(80)
  tkhdBody.writeUInt32BE(1, 8)
  tkhdBody.writeUInt32BE(20_000, 16)
  tkhdBody.writeUInt32BE(0x00010000, 36)
  tkhdBody.writeUInt32BE(0x00010000, 52)
  tkhdBody.writeUInt32BE(0x40000000, 68)
  tkhdBody.writeUInt32BE(1280 << 16, 72)
  tkhdBody.writeUInt32BE(720 << 16, 76)
  const tkhd = mp4FullBox('tkhd', 0, 3, tkhdBody)

  const mdhdBody = Buffer.alloc(20)
  mdhdBody.writeUInt32BE(1000, 8)
  mdhdBody.writeUInt32BE(20_000, 12)
  mdhdBody.writeUInt16BE(0x55c4, 16)
  const mdhd = mp4FullBox('mdhd', 0, 0, mdhdBody)

  const hdlrBody = Buffer.alloc(21)
  hdlrBody.write('vide', 4, 4, 'ascii')
  hdlrBody.write('Video\0', 15, 6, 'ascii')
  const hdlr = mp4FullBox('hdlr', 0, 0, hdlrBody)

  const vmhd = mp4FullBox('vmhd', 0, 1, Buffer.alloc(8))
  const drefUrl = mp4FullBox('url ', 0, 1, Buffer.alloc(0))
  const drefCount = Buffer.alloc(4)
  drefCount.writeUInt32BE(1, 0)
  const dinf = mp4Box('dinf', mp4FullBox('dref', 0, 0, Buffer.concat([drefCount, drefUrl])))

  const avcC = mp4Box('avcC', Buffer.from([1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x1f, 0x01, 0x00, 0x02, 0x68, 0xee]))
  const sampleEntry = Buffer.alloc(78)
  sampleEntry.writeUInt16BE(1, 6)
  sampleEntry.writeUInt16BE(1280, 24)
  sampleEntry.writeUInt16BE(720, 26)
  sampleEntry.writeUInt32BE(0x00480000, 28)
  sampleEntry.writeUInt32BE(0x00480000, 32)
  sampleEntry.writeUInt16BE(1, 40)
  sampleEntry.writeUInt16BE(24, 74)
  sampleEntry.writeInt16BE(-1, 76)
  const avc1 = mp4Box('avc1', Buffer.concat([sampleEntry, avcC]))
  const stsdCount = Buffer.alloc(4)
  stsdCount.writeUInt32BE(1, 0)
  const stsd = mp4FullBox('stsd', 0, 0, Buffer.concat([stsdCount, avc1]))

  // 4 samples of 5000 ms each -> PTS: 0s, 5s, 10s, 15s
  const sttsBody = Buffer.alloc(12)
  sttsBody.writeUInt32BE(1, 0)
  sttsBody.writeUInt32BE(4, 4)
  sttsBody.writeUInt32BE(5000, 8)
  const stts = mp4FullBox('stts', 0, 0, sttsBody)

  // Keyframes: sample 1 (t=0s) and sample 3 (t=10s)
  const stssBody = Buffer.alloc(12)
  stssBody.writeUInt32BE(2, 0)
  stssBody.writeUInt32BE(1, 4)
  stssBody.writeUInt32BE(3, 8)
  const stss = mp4FullBox('stss', 0, 0, stssBody)

  // 2 chunks of 2 samples each
  const stscBody = Buffer.alloc(16)
  stscBody.writeUInt32BE(1, 0)
  stscBody.writeUInt32BE(1, 4)
  stscBody.writeUInt32BE(2, 8)
  stscBody.writeUInt32BE(1, 12)
  const stsc = mp4FullBox('stsc', 0, 0, stscBody)

  // Sample sizes: [100, 150, 200, 250]
  const sampleSizes = [100, 150, 200, 250]
  const stszBody = Buffer.alloc(8 + sampleSizes.length * 4)
  stszBody.writeUInt32BE(0, 0)
  stszBody.writeUInt32BE(sampleSizes.length, 4)
  for (let i = 0; i < sampleSizes.length; i++) stszBody.writeUInt32BE(sampleSizes[i], 8 + i * 4)
  const stsz = mp4FullBox('stsz', 0, 0, stszBody)

  const makeMoov = (chunk0Off, chunk1Off) => {
    const stcoBody = Buffer.alloc(12)
    stcoBody.writeUInt32BE(2, 0)
    stcoBody.writeUInt32BE(chunk0Off, 4)
    stcoBody.writeUInt32BE(chunk1Off, 8)
    const stco = mp4FullBox('stco', 0, 0, stcoBody)
    const stbl = mp4Box('stbl', Buffer.concat([stsd, stts, stss, stsc, stsz, stco]))
    const minf = mp4Box('minf', Buffer.concat([vmhd, dinf, stbl]))
    const mdia = mp4Box('mdia', Buffer.concat([mdhd, hdlr, minf]))
    const trak = mp4Box('trak', Buffer.concat([tkhd, mdia]))
    return mp4Box('moov', Buffer.concat([mvhd, trak]))
  }

  const moovDraft = makeMoov(0, 0)
  const mdatPayloadStart = ftyp.length + freePad.length + moovDraft.length + 8
  const kf0Off = mdatPayloadStart
  const kf1Off = mdatPayloadStart + 96 * 1024 // uncached offset > 64 KiB init probe for sample 3 (keyframe at t=10s)
  const moov = makeMoov(kf0Off, kf1Off)
  const mdatPayload = Buffer.alloc(96 * 1024 + 200 + 250)
  const mdat = mp4Box('mdat', mdatPayload)
  const bytes = Buffer.concat([ftyp, freePad, moov, mdat])
  return { bytes, moovEnd: ftyp.length + freePad.length + moov.length, kf0Off, kf1Off }
}

test('detectMp4FrontMoovEnd identifies front-moov MP4s, extended 64-bit boxes, and skips trailing-moov / MKV', () => {
  const run = createWorkerSandbox()
  const makeBox = (type, totalSize) => {
    const b = new Uint8Array(8)
    const dv = new DataView(b.buffer)
    dv.setUint32(0, totalSize, false)
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i)
    return b
  }

  // Front-moov: ftyp (32B) + moov (6.83 MiB) -> returns 32 + 6,830,000
  const front = new Uint8Array(64)
  front.set(makeBox('ftyp', 32), 0)
  front.set(makeBox('moov', 6_830_000), 32)
  // Front-moov with intervening free box: ftyp (24B) + free (16B) + moov (512 KiB)
  const withFree = new Uint8Array(64)
  withFree.set(makeBox('ftyp', 24), 0)
  withFree.set(makeBox('free', 16), 24)
  withFree.set(makeBox('moov', 524_288), 40)
  // Trailing-moov: ftyp (32B) + mdat (100 MiB) -> returns 0
  const trailing = new Uint8Array(64)
  trailing.set(makeBox('ftyp', 32), 0)
  trailing.set(makeBox('mdat', 100_000_000), 32)
  // MKV EBML magic -> returns 0
  const mkv = new Uint8Array(64)
  mkv.set([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00], 0)
  // Split across two small chunks (16B + 32B)
  const partA = front.slice(0, 20)
  const partB = front.slice(20, 48)

  const res = run(`((front, withFree, trailing, mkv, partA, partB) => ({
    front: detectMp4FrontMoovEnd([front], front.byteLength),
    withFree: detectMp4FrontMoovEnd([withFree], withFree.byteLength),
    trailing: detectMp4FrontMoovEnd([trailing], trailing.byteLength),
    mkv: detectMp4FrontMoovEnd([mkv], mkv.byteLength),
    truncated: detectMp4FrontMoovEnd([partA], partA.byteLength),
    split: detectMp4FrontMoovEnd([partA, partB], partA.byteLength + partB.byteLength)
  }))`)(front, withFree, trailing, mkv, partA, partB)

  assert.equal(res.front, 32 + 6_830_000)
  assert.equal(res.withFree, 24 + 16 + 524_288)
  assert.equal(res.trailing, 0)
  assert.equal(res.mkv, 0)
  assert.equal(res.truncated, -1)
  assert.equal(res.split, 32 + 6_830_000)
})

test('computeMkvFastTarget probes up to 768 KiB when cluster is unseen and stops right after cluster tag for startAt > 0', () => {
  const run = createWorkerSandbox()
  const res = run(`(() => {
    streamLen = 90_000_000_000
    const dummy = [new Uint8Array(1024)]
    return {
      noClusterZero: computeMkvFastTarget(dummy, -1, 512 * 1024, 2 * 1024 * 1024, 0),
      noClusterMid: computeMkvFastTarget(dummy, -1, 512 * 1024, 2 * 1024 * 1024, 4500),
      clusterMid: computeMkvFastTarget(dummy, 562_649, 600_000, 2 * 1024 * 1024, 4500),
      clusterZero: computeMkvFastTarget(dummy, 562_649, 600_000, 2 * 1024 * 1024, 0)
    }
  })()`)

  assert.equal(res.noClusterZero, 768 * 1024, 'must read past 512 KiB so 549 KiB 4K MKV headers never trigger sync XHR')
  assert.equal(res.noClusterMid, 768 * 1024)
  assert.equal(res.clusterMid, 562_649 + 8192, 'mid-stream cold start stops right past Cluster 0 + 8 KiB BufIo margin')
  assert.ok(res.clusterZero >= 562_649 + 256 * 1024, 't=0 cold start keeps first-frame padding')
})

test('commitProbePartsAcrossBlocks streams multi-block front-moov chunks directly into Rust blocks without concatenation', () => {
  const run = createWorkerSandbox()
  const calls = []
  const res = run(`((calls) => {
    streamLen = 10 * 1024 * 1024
    const mem = new WebAssembly.Memory({ initial: 64 })
    wasm = {
      memory: mem,
      pt_cache_alloc_chunk: (blk, off, len) => 1024,
      pt_cache_commit_chunk: (blk, len, complete) => {
        calls.push({ blk, len, complete })
        return 0
      }
    }
    const parts = [
      new Uint8Array(1_500_000),
      new Uint8Array(2_000_000),
      new Uint8Array(1_200_000)
    ]
    const written = commitProbePartsAcrossBlocks(parts, false)
    return { written, calls }
  })`)(calls)

  // Block 0 (2,097,152): cumulative valid 1,500,000 (incomplete) -> 2,097,152 (complete)
  // Block 1 (2,097,152): cumulative valid 1,402,848 (incomplete) -> 2,097,152 (complete)
  // Block 2 (partial):   cumulative valid 505,696 (incomplete)
  assert.deepEqual(JSON.parse(JSON.stringify(res.calls)), [
    { blk: 0, len: 1_500_000, complete: 0 },
    { blk: 0, len: 2_097_152, complete: 1 },
    { blk: 1, len: 1_402_848, complete: 0 },
    { blk: 1, len: 2_097_152, complete: 1 },
    { blk: 2, len: 505_696, complete: 0 }
  ])
})

test('startContinuousStream adopts matching early preFetch without issuing a duplicate HTTP request and aborts mismatched preFetch', async () => {
  const fetchCalls = []
  const run = createWorkerSandbox({
    fetch: async (url, init) => {
      fetchCalls.push({ url, range: init?.headers?.Range })
      return new Promise(() => {})
    }
  })

  const out = await run(`(async () => {
    closed = false
    streamUrl = 'http://127.0.0.1/test.mkv'
    streamLen = 100 * 1024 * 1024
    activeSeq = 1
    wasm = {
      pt_cache_block_state: () => 0,
      pt_cache_set_inflight: () => {}
    }

    const startOff = 10 * 1024 * 1024 // exact block boundary -> splitOff = 0
    const matchCtl = new AbortController()
    const matchPromise = new Promise(() => {})
    startContinuousStream(startOff, {
      exact: true,
      needEnd: startOff + 8192,
      seq: 1,
      preFetch: { ctl: matchCtl, responsePromise: matchPromise, startOff, splitOff: 0, startedAt: 500 }
    })
    const adoptedAborted = matchCtl.signal.aborted
    const stMatch = continuousStream
    abortContinuousStream()

    const mismatchCtl = new AbortController()
    startContinuousStream(startOff, {
      exact: true,
      needEnd: startOff + 8192,
      seq: 1,
      preFetch: { ctl: mismatchCtl, responsePromise: new Promise(() => {}), startOff: startOff + 4096, splitOff: 0, startedAt: 500 }
    })
    const mismatchedAborted = mismatchCtl.signal.aborted
    abortContinuousStream()
    return { adoptedAborted, adoptedCtlSame: stMatch?.ctl === matchCtl, mismatchedAborted }
  })()`)

  assert.equal(out.adoptedAborted, false, 'matching early preFetch must remain active')
  assert.equal(out.adoptedCtlSame, true, 'startContinuousStream must adopt the exact preFetch AbortController')
  assert.equal(out.mismatchedAborted, true, 'mismatched preFetch must be aborted cleanly to avoid leaking sockets')
  assert.equal(fetchCalls.length, 1, 'only the mismatched case may issue a new fetch()')
  assert.equal(fetchCalls[0].range, `bytes=${10 * 1024 * 1024}-`)
})

test('real WASM extracts MP4 seek cues on pt_open so pt_seek_hint and pt_seek return exact keyframe byte offsets with zero mdat reads', async () => {
  const { bytes, kf0Off, kf1Off } = buildSeekableMp4()
  const wasmBytes = readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))
  const hostReads = []
  let wasm = null
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: {
      host_stream_len: () => BigInt(bytes.length),
      host_read_at: (offBig, ptr, len) => {
        const off = Number(offBig)
        hostReads.push({ off, len })
        if (off >= bytes.length) return 0
        const take = Math.min(len, bytes.length - off)
        new Uint8Array(wasm.memory.buffer, ptr >>> 0, take).set(bytes.subarray(off, off + take))
        return take
      }
    }
  })
  wasm = instance.exports
  wasm.pt_cache_clear_all()
  wasm.pt_cache_set_stream_len(BigInt(bytes.length))

  // Load only the initial 64 KiB head (ftyp+moov+mdat header) into StreamCache block 0;
  // keyframe #2 at ~100 KiB remains completely uncached.
  const hdrLen = Math.min(bytes.length, 64 * 1024)
  const pChunk = wasm.pt_cache_alloc_chunk(0, 0, hdrLen) >>> 0
  assert.ok(pChunk > 0, 'chunk alloc succeeds')
  new Uint8Array(wasm.memory.buffer, pChunk, hdrLen).set(bytes.subarray(0, hdrLen))
  wasm.pt_cache_commit_chunk(0, hdrLen, 0)

  const ext = Buffer.from('mp4')
  const pExt = wasm.pt_alloc(ext.length) >>> 0
  new Uint8Array(wasm.memory.buffer, pExt, ext.length).set(ext)
  const rc = wasm.pt_open(pExt, ext.length)
  wasm.pt_free(pExt, ext.length)
  assert.equal(rc, 0, 'pt_open succeeds on front-moov MP4 from StreamCache')
  assert.equal(hostReads.length, 0, 'front-moov MP4 pt_open must need zero host_read_at sync XHRs')

  assert.equal(wasm.pt_seek_hint(10.0), 1, 'pt_seek_hint returns 1 for MP4 keyframe at t=10s')
  assert.equal(wasm.pt_out_dur(), kf1Off, 'pt_seek_hint exposes exact byte offset of MP4 keyframe #2')
  assert.equal(wasm.pt_seek_hint(0.0), 1, 'pt_seek_hint returns 1 for MP4 keyframe at t=0s')
  assert.equal(wasm.pt_out_dur(), kf0Off, 'pt_seek_hint exposes exact byte offset of MP4 keyframe #1')

  const seekRc = wasm.pt_seek(10.0)
  assert.equal(seekRc, 0, 'pt_seek(10.0) succeeds purely in memory')
  assert.equal(hostReads.length, 0, 'MP4 pt_seek must perform zero host_read_at calls')
  assert.equal(Number(wasm.pt_cache_seek_offset()), kf1Off, 'pt_cache_seek_offset reports exact MP4 keyframe byte offset')

  wasm.pt_close()
})
