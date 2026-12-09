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
const subMod = isBare ? await import('bare-subprocess') : await import('node:child_process')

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

function runFfmpeg(args) {
  const res = subMod.spawnSync('ffmpeg', args)
  if (res.status !== 0) {
    const stderr = res.stderr ? b4a.toString(res.stderr, 'utf8') : 'unknown error'
    throw new Error(`ffmpeg failed (${res.status}): ${stderr}`)
  }
}

function generateFixtures() {
  const dir = makeTempDir('peartube-bare-wasm-fixtures')
  const srtPath = pathMod.join(dir, 'sub.srt')
  const mkvPath = pathMod.join(dir, 'sample.mkv')
  const mp4Path = pathMod.join(dir, 'sample.mp4')
  const aviPath = pathMod.join(dir, 'sample.avi')

  fsMod.writeFileSync(
    srtPath,
    '1\n00:00:00,000 --> 00:00:01,400\nHello PearTube\n\n2\n00:00:01,500 --> 00:00:02,900\nSecond cue\n'
  )

  runFfmpeg([
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=24:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=880:duration=3',
    '-i',
    srtPath,
    '-map',
    '0:v',
    '-map',
    '1:a',
    '-map',
    '2:a',
    '-map',
    '3:s',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '24',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-c:s',
    'srt',
    mkvPath
  ])

  runFfmpeg([
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=24:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=520:duration=2',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '24',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    mp4Path
  ])

  runFfmpeg([
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=12:duration=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'mpeg4',
    '-c:a',
    'mp3',
    aviPath
  ])

  return {
    dir,
    mkvPath,
    mp4Path,
    aviPath,
    mkvBytes: new Uint8Array(fsMod.readFileSync(mkvPath)),
    mp4Bytes: new Uint8Array(fsMod.readFileSync(mp4Path)),
    aviBytes: new Uint8Array(fsMod.readFileSync(aviPath)),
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

// Build a minimal mock WASM exports object that exercises STEP_NEED_BYTES (-3)
// with explicit pt_cache_miss_offset() and pt_cache_miss_len() across open, seek, and step.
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
        width: 160,
        height: 120,
        mseType: 'video/mp4; codecs="avc1.42e01e"',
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
      assert.ok(manifest.duration > 2.5, `expected duration > 2.5s, got ${manifest.duration}`)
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
  'Automatic lite -> full WASM upgrade on STEP_NEEDS_FULL (AVI container + software video decode)',
  async () => {
    // 1. AVI triggers STEP_NEEDS_FULL inside pt_open()
    const aviSource = new MemorySource(fixtures.aviBytes, { ext: 'avi' })
    const aviPlayer = createPlayer(aviSource)
    try {
      assert.equal(aviPlayer.tier, 'lite')
      const manifest = await aviPlayer.open()
      assert.equal(aviPlayer.tier, 'full', 'AVI must auto-upgrade from lite to full on open()')
      assert.equal(manifest.tier, 'full')
      assert.equal(manifest.container, 'avi')

      await aviPlayer.configure({ mode: 'software' })
      let videoFrames = 0
      for await (const seg of aviPlayer.stream()) {
        if (seg.kind === 'video-yuv420' || seg.kind === 'video-rgba') {
          videoFrames++
          assert.equal(seg.width, 160)
          assert.equal(seg.height, 120)
          if (videoFrames >= 3) break
        }
      }
      assert.ok(
        videoFrames >= 3,
        `expected >= 3 decoded AVI software video frames, got ${videoFrames}`
      )
    } finally {
      await aviPlayer.destroy()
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
          if (frames >= 2) break
        }
      }
      assert.ok(frames >= 2, `expected >= 2 decoded H.264 YUV/RGBA frames, got ${frames}`)
    } finally {
      await swPlayer.destroy()
    }

    // 3. With autoUpgrade: false, AVI throws coded NEEDS_FULL error
    const strictPlayer = createPlayer(new MemorySource(fixtures.aviBytes, { ext: 'avi' }), {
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
