import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import Hypercore from 'hypercore'
import { Transform } from 'streamx'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function loadMediaSession() {
  const modPath = join(ROOT, 'src/media-session.js')
  assert.ok(existsSync(modPath), 'expected src/media-session.js to exist')
  return import(pathToFileURL(modPath).href)
}

function makeMkvPayload(size) {
  const buf = b4a.alloc(size)
  // EBML header magic bytes (Matroska)
  buf[0] = 0x1a
  buf[1] = 0x45
  buf[2] = 0xdf
  buf[3] = 0xa3
  for (let i = 4; i < size; i++) buf[i] = (i * 31 + 17) & 0xff
  return buf
}

async function createSeededBlob(
  t,
  blobSpecEncoding,
  size = 1_400_000,
  blockSize = BLOB_BLOCK_SIZE
) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-media-session-'))
  const store = new Corestore(dir)
  t.after(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const core = store.get({ name: 'test-video' })
  await core.ready()
  const blobs = new Hyperblobs(core, { blockSize })
  const payload = makeMkvPayload(size)
  const blob = await blobs.put(payload)
  const hex = b4a.toString(core.key, 'hex')
  const blobSpec = c.encode(blobSpecEncoding, blob)
  return { store, core, hex, blob, blobSpec, payload }
}

// One replication stream between two stores whose writer-to-reader half can be cut: the reader keeps the peer, as the
// Pi kept a silent LAN UDX stream to the relay open, but no block arrives over it. With `trickle`, the half forwards
// sliceBytes every everyMs, and counts them on the reader's raw stream as UDX counts the bytes of each packet.
function joinStores(writer, reader, { trickle = null } = {}) {
  let cut = false
  const a = writer.replicate(true)
  const b = reader.replicate(false)
  const slices = []
  let timer = null
  const gate = new Transform({
    transform(data, cb) {
      if (cut) return cb()
      if (!trickle) {
        this.push(data)
        return cb()
      }
      for (let i = 0; i < data.byteLength; i += trickle.sliceBytes)
        slices.push(data.subarray(i, i + trickle.sliceBytes))
      timer ??= setInterval(() => {
        const slice = slices.shift()
        if (!slice) {
          clearInterval(timer)
          timer = null
          return
        }
        // b is the raw stream under the reader's NoiseSecretStream (peer.stream.rawStream).
        b.bytesReceived = (b.bytesReceived || 0) + slice.byteLength
        gate.push(slice)
      }, trickle.everyMs)
      cb()
    },
    destroy(cb) {
      clearInterval(timer)
      cb()
    }
  })
  // Closing one side tears the others down; the writes still in flight then fail with "Writable stream closed".
  for (const s of [a, gate, b]) s.on('error', () => {})
  a.pipe(gate).pipe(b).pipe(a)
  b.once('close', () => {
    gate.destroy()
    a.destroy()
  })
  return { readerSide: b, cut: () => (cut = true) }
}

async function createReaderOf(t, writer, hex, linkOpts) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-media-reader-'))
  const reader = new Corestore(dir)
  t.after(async () => {
    await reader.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const link = joinStores(writer, reader, linkOpts)
  const core = reader.get({ key: b4a.from(hex, 'hex') })
  await core.ready()
  await core.update({ wait: true })
  t.after(() => core.close())
  return { reader, link }
}

test('sniffMediaFormat detects Matroska and builds clean suggested filenames', async () => {
  const { sniffMediaFormat } = await loadMediaSession()
  const mkv = makeMkvPayload(256)
  const res = sniffMediaFormat(mkv, 'Movie: Part 1 / Cut')
  assert.equal(res.ext, 'mkv')
  assert.equal(res.mime, 'video/x-matroska')
  assert.equal(res.suggestedFilename, 'Movie Part 1 Cut.mkv')
})

test('media session opens P2P blob, tracks streamingHexes, streams 60 KiB chunks, and cleans up on close', async (t) => {
  const { MEDIA_CHUNK_BYTES, blobSpecEncoding, createMediaSessionManager } =
    await loadMediaSession()
  const { store, hex, blobSpec, payload } = await createSeededBlob(t, blobSpecEncoding, 1_200_000)

  const mgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false })
  })
  t.after(async () => {
    await mgr.abortAll()
  })

  const opened = await mgr.open({
    kind: 'p2p',
    key: 'Sample Film',
    blobs: hex,
    blobSpec,
    purpose: 'play'
  })

  assert.equal(opened.handle, 1)
  assert.equal(opened.size, payload.byteLength)
  assert.equal(opened.seekable, true)
  assert.equal(opened.ext, 'mkv')
  assert.equal(opened.mime, 'video/x-matroska')
  assert.equal(opened.suggestedFilename, 'Sample Film.mkv')
  assert.equal(mgr.activeCount, 1)
  assert.ok(mgr.streamingHexes().has(hex), 'open session must keep core hex protected from GC')

  const offset = 17
  const length = 200_000
  const chunks = []
  await mgr.readStream({ handle: opened.handle, offset, length }, async (chunk) => {
    chunks.push(b4a.from(chunk))
  })

  assert.ok(chunks.length >= 4, '200 KiB range should split into multiple <= 60 KiB chunks')
  for (const ch of chunks) {
    assert.ok(
      ch.byteLength <= MEDIA_CHUNK_BYTES,
      `chunk ${ch.byteLength} exceeded ${MEDIA_CHUNK_BYTES}`
    )
  }
  const got = b4a.concat(chunks)
  assert.equal(got.byteLength, length)
  assert.ok(b4a.equals(got, payload.subarray(offset, offset + length)))
  assert.ok((mgr.streamProgress().get(hex) || 0) >= offset + length)

  const closed = await mgr.close(opened.handle)
  assert.deepEqual(closed, { ok: true })
  assert.equal(mgr.activeCount, 0)
  assert.ok(!mgr.streamingHexes().has(hex), 'closed session must release core hex')
  assert.deepEqual(await mgr.close(opened.handle), { ok: false })
})

test('media session honors AbortSignal mid-stream and supports findEntry + probe + abortAll filters', async (t) => {
  const { MEDIA_CHUNK_BYTES, blobSpecEncoding, createMediaSessionManager } =
    await loadMediaSession()
  const { store, hex, blob, payload } = await createSeededBlob(t, blobSpecEncoding, 1_500_000)

  const mgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false }),
    findEntry: async (key) =>
      key === 'imdb:tt0133093' ? { title: 'The Matrix', blobs: hex, blob } : null
  })
  t.after(async () => {
    await mgr.abortAll()
  })

  // Probe via findEntry fallback skips 256-byte header sniff.
  const probed = await mgr.open({
    kind: 'p2p',
    key: 'imdb:tt0133093',
    blobs: '',
    blobSpec: b4a.alloc(0),
    purpose: 'probe'
  })
  assert.equal(probed.size, payload.byteLength)
  assert.equal(probed.ext, '')

  // Mid-stream abort stops emission immediately after first chunk.
  const ac = new AbortController()
  let received = 0
  await mgr.readStream(
    { handle: probed.handle, offset: 0, length: payload.byteLength },
    async (chunk) => {
      received += chunk.byteLength
      ac.abort()
    },
    ac.signal
  )
  assert.ok(
    received > 0 && received <= MEDIA_CHUNK_BYTES,
    `expected early abort, got ${received} bytes`
  )

  // External adapter session works through the same interface and survives filtered abortAll.
  const extMgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false }),
    openExternal: async (req) => ({
      size: 1024,
      seekable: true,
      mime: 'audio/flac',
      ext: 'flac',
      suggestedFilename: `${req.key}.flac`,
      readRange: async (off, len, emit) => {
        const data = b4a.alloc(len, 0x5a)
        await emit(data)
      },
      close: async () => {}
    })
  })
  t.after(async () => {
    await extMgr.abortAll()
  })

  const p2pSess = await extMgr.open({
    kind: 'p2p',
    key: 'film',
    blobs: hex,
    blobSpec: c.encode(blobSpecEncoding, blob),
    purpose: 'play'
  })
  const extSess = await extMgr.open({
    kind: 'external',
    key: 'track-1',
    blobs: '',
    blobSpec: b4a.alloc(0),
    purpose: 'play'
  })
  assert.equal(extMgr.activeCount, 2)

  const extChunks = []
  await extMgr.readStream({ handle: extSess.handle, offset: 0, length: 64 }, async (ch) => {
    extChunks.push(ch)
  })
  assert.equal(b4a.concat(extChunks).byteLength, 64)

  // Filtered abortAll for the P2P hex keeps the external session alive.
  await extMgr.abortAll(hex)
  assert.equal(extMgr.activeCount, 1)
  assert.deepEqual(await extMgr.close(p2pSess.handle), { ok: false })
  assert.deepEqual(await extMgr.close(extSess.handle), { ok: true })
  assert.equal(extMgr.activeCount, 0)
})

test('media session skips download prefetch when a non-writable blob is already stored locally', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const dir = mkdtempSync(join(tmpdir(), 'pt-media-local-'))
  const store = new Corestore(dir)
  t.after(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const payload = makeMkvPayload(128 * 1024)
  const core = store.get({ name: 'local-cached-blob' })
  await core.ready()
  const blobs = new Hyperblobs(core)
  const blob = await blobs.put(payload)
  const hex = b4a.toString(core.key, 'hex')

  let downloadCalls = 0
  const mgr = createMediaSessionManager({
    getStore: () => ({
      get(opts) {
        const s = store.get(opts)
        Object.defineProperty(s, 'writable', { value: false, configurable: true })
        s.download = () => {
          downloadCalls++
          return { destroy() {} }
        }
        return s
      },
      async close() {}
    }),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true })
  })
  t.after(async () => {
    await mgr.abortAll()
  })

  const opened = await mgr.open({
    kind: 'p2p',
    key: 'cached-track',
    blobs: hex,
    blobSpec: c.encode(blobSpecEncoding, blob),
    purpose: 'play'
  })
  const received = []
  await mgr.readStream(
    { handle: opened.handle, offset: 0, length: payload.byteLength },
    async (ch) => {
      received.push(ch)
    }
  )
  assert.ok(b4a.equals(b4a.concat(received), payload))
  assert.equal(downloadCalls, 0, 'fully local non-writable blob must skip core.download prefetch')
})

test('media session closes a connection that stops delivering blocks, so the read finishes over a fresh one', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const { store: writer, hex, blobSpec, payload } = await createSeededBlob(t, blobSpecEncoding)
  const { reader, link } = await createReaderOf(t, writer, hex)
  let joins = 1
  link.readerSide.once('close', () => {
    joins++
    joinStores(writer, reader)
  })
  link.cut()

  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true }),
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({
    kind: 'p2p',
    key: 'wedged',
    blobs: hex,
    blobSpec,
    purpose: 'play'
  })
  const received = []
  const read = mgr.readStream(
    { handle: opened.handle, offset: 0, length: payload.byteLength },
    async (ch) => {
      received.push(ch)
    }
  )
  // The in-memory link holds no handle and the watchdog timer is unref'd: this deadline keeps the event loop alive.
  const deadline = new AbortController()
  const outcome = await Promise.race([
    read.then(() => 'done'),
    sleep(5000, 'still waiting', { signal: deadline.signal }).catch(() => 'cancelled')
  ])
  deadline.abort()
  assert.equal(outcome, 'done', 'a read on a silent connection must finish over a fresh one')
  assert.equal(joins, 2)
  assert.ok(b4a.equals(b4a.concat(received), payload))
})

test('media session guards the seek of a non-uniform blob, so a read past its start finishes over a fresh connection', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  // 64 KiB blocks: a read that starts past byte 0 first seeks the Merkle tree over the network for its block.
  const {
    store: writer,
    hex,
    blobSpec,
    payload
  } = await createSeededBlob(t, blobSpecEncoding, 1_400_000, 64 * 1024)
  const { reader, link } = await createReaderOf(t, writer, hex)
  let joins = 1
  link.readerSide.once('close', () => {
    joins++
    joinStores(writer, reader)
  })
  link.cut()

  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true }),
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({ kind: 'p2p', key: 'seek', blobs: hex, blobSpec, purpose: 'play' })
  const offset = 700_000
  const received = []
  const read = mgr.readStream({ handle: opened.handle, offset, length: 100_000 }, async (ch) => {
    received.push(ch)
  })
  // The in-memory link holds no handle and the watchdog timer is unref'd: this deadline keeps the event loop alive.
  const deadline = new AbortController()
  const outcome = await Promise.race([
    read.then(() => 'done'),
    sleep(5000, 'still waiting', { signal: deadline.signal }).catch(() => 'cancelled')
  ])
  deadline.abort()
  assert.equal(outcome, 'done', 'a seek on a silent connection must finish over a fresh one')
  assert.equal(joins, 2)
  assert.ok(b4a.equals(b4a.concat(received), payload.subarray(offset, offset + 100_000)))
})

// A read whose seek waits on a silent connection, with no connection to replace it. `stop(mgr, signal)` ends the read
// 100 ms in, before the 300 ms stall wait. Returns how the read ended and whether the guard closed the connection.
async function stopDuringSeek(t, stop) {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const {
    store: writer,
    hex,
    blobSpec
  } = await createSeededBlob(t, blobSpecEncoding, 1_400_000, 64 * 1024)
  const { reader, link } = await createReaderOf(t, writer, hex)
  let closed = false
  link.readerSide.once('close', () => (closed = true))
  link.cut()
  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true }),
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({ kind: 'p2p', key: 'stop', blobs: hex, blobSpec, purpose: 'play' })
  const ac = new AbortController()
  const read = mgr.readStream(
    { handle: opened.handle, offset: 700_000, length: 100_000 },
    async () => {},
    ac.signal
  )
  await sleep(100)
  stop(mgr, ac)
  // The in-memory link holds no handle and the watchdog timer is unref'd: this deadline keeps the event loop alive.
  const deadline = new AbortController()
  const outcome = await Promise.race([
    read.then(
      () => 'done',
      (err) => `failed: ${err.message}`
    ),
    sleep(2000, 'still waiting', { signal: deadline.signal }).catch(() => 'cancelled')
  ])
  deadline.abort()
  // Well past the stall wait: a watch left running would have closed the connection by now.
  await sleep(1000)
  return { outcome, closed }
}

test('media session ends a read aborted during its seek, and stops its stall watch', async (t) => {
  const { outcome, closed } = await stopDuringSeek(t, (mgr, ac) => ac.abort())
  assert.equal(outcome, 'done', 'an aborted read ends at once')
  assert.equal(closed, false, 'no reset after the read ended')
})

test('media session fails a read suspended during its seek, and stops its stall watch', async (t) => {
  const { outcome, closed } = await stopDuringSeek(t, (mgr) => mgr.suspend())
  assert.match(outcome, /^failed: /, 'a suspended read fails at once')
  assert.equal(closed, false, 'no reset after the read ended')
})

test('media session keeps a slow connection that still delivers a block packet by packet', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const { store: writer, hex, blobSpec, payload } = await createSeededBlob(t, blobSpecEncoding)
  // About 400 KiB/s: one 512 KiB block takes over a second, far past stallMs, yet bytes arrive all the time.
  const { reader, link } = await createReaderOf(t, writer, hex, {
    trickle: { sliceBytes: 16 * 1024, everyMs: 40 }
  })
  let closed = false
  link.readerSide.once('close', () => (closed = true))

  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true }),
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({ kind: 'p2p', key: 'slow', blobs: hex, blobSpec, purpose: 'play' })
  const received = []
  const read = mgr.readStream(
    { handle: opened.handle, offset: 0, length: payload.byteLength },
    async (ch) => {
      received.push(ch)
    }
  )
  const deadline = new AbortController()
  const outcome = await Promise.race([
    read.then(() => 'done'),
    sleep(20_000, 'still waiting', { signal: deadline.signal }).catch(() => 'cancelled')
  ])
  deadline.abort()
  assert.equal(closed, false, 'a slow link that still delivers must not be closed')
  assert.equal(outcome, 'done')
  assert.ok(b4a.equals(b4a.concat(received), payload))
})

test('media session keeps the connection while the player holds back a read', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const { store: writer, hex, blobSpec, payload } = await createSeededBlob(t, blobSpecEncoding)
  const { reader, link } = await createReaderOf(t, writer, hex)
  let closed = false
  link.readerSide.once('close', () => (closed = true))

  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: true }),
    stallMs: 300
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({
    kind: 'p2p',
    key: 'paused',
    blobs: hex,
    blobSpec,
    purpose: 'play'
  })
  const stalls = []
  const original = console.error
  console.error = (line, ...rest) => {
    if (String(line).startsWith('Media read stalled')) stalls.push(String(line))
    else original(line, ...rest)
  }
  t.after(() => (console.error = original))
  const received = []
  await mgr.readStream(
    { handle: opened.handle, offset: 0, length: payload.byteLength },
    async (ch) => {
      received.push(ch)
      if (received.length === 1) await sleep(1000)
    }
  )
  assert.ok(b4a.equals(b4a.concat(received), payload))
  assert.equal(closed, false, 'a paused player must not cost the connection')
  assert.deepEqual(stalls, [], 'a paused player is no stall to log')
})

test('media session ignores MKV trailing Cues tail probe in streamProgress and tracks backward seeks', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const totalBytes = 5 * 1024 * 1024
  const { store, hex, blobSpec } = await createSeededBlob(t, blobSpecEncoding, totalBytes)

  let seenSourceKey = null
  const chHex = 'a'.repeat(64)
  const mgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf, info) => {
      seenSourceKey = info?.sourceKey || null
      return { key: keyBuf, active: false }
    }
  })
  t.after(async () => {
    await mgr.abortAll()
  })

  const opened = await mgr.open({
    kind: 'p2p',
    key: `channel:${chHex}/imdb:tt15239678`,
    blobs: hex,
    blobSpec,
    purpose: 'play'
  })
  assert.equal(seenSourceKey, chHex, 'openP2p forwards channel sourceKey to resolveBlob')

  // 1. Initial header read at offset 0 sets playhead progress to 64 KiB.
  await mgr.readStream({ handle: opened.handle, offset: 0, length: 65_536 }, async () => {})
  assert.equal(mgr.streamProgress().get(hex), 65_536)

  // 2. Trailing MKV Cues seek near EOF must NOT latch playhead progress to EOF.
  await mgr.readStream(
    { handle: opened.handle, offset: totalBytes - 262_144, length: 262_144 },
    async () => {}
  )
  assert.equal(
    mgr.streamProgress().get(hex),
    65_536,
    'tail Cues probe must not latch playhead to EOF'
  )

  // 3. Forward playback at 2 MiB advances playhead normally.
  await mgr.readStream(
    { handle: opened.handle, offset: 2 * 1024 * 1024, length: 262_144 },
    async () => {}
  )
  assert.equal(mgr.streamProgress().get(hex), 2 * 1024 * 1024 + 262_144)

  // 4. Backward seek to 512 KiB moves playhead backward so evictBehind never evicts ahead of playhead.
  await mgr.readStream(
    { handle: opened.handle, offset: 512 * 1024, length: 131_072 },
    async () => {}
  )
  assert.equal(mgr.streamProgress().get(hex), 512 * 1024 + 131_072)
})

test('media session suspend() fails an in-flight P2P read instead of ending it cleanly', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const { store, hex, blob, payload } = await createSeededBlob(t, blobSpecEncoding, 1_500_000)
  const mgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false })
  })
  t.after(async () => {
    await mgr.abortAll()
  })
  const sess = await mgr.open({
    kind: 'p2p',
    key: 'film',
    blobs: hex,
    blobSpec: c.encode(blobSpecEncoding, blob),
    purpose: 'play'
  })

  // A clean return would let HRPC send a successful end of stream for a truncated file.
  let received = 0
  await assert.rejects(
    mgr.readStream({ handle: sess.handle, offset: 0, length: payload.byteLength }, async (ch) => {
      received += ch.byteLength
      mgr.suspend()
    }),
    { code: 'MEDIA_SUSPENDED' }
  )
  assert.ok(received < payload.byteLength, 'the read stopped early')
  await assert.rejects(
    mgr.readStream({ handle: sess.handle, offset: 0, length: 1024 }, async () => {}),
    { code: 'MEDIA_SUSPENDED' },
    'a read started while suspended fails too'
  )
  mgr.resume()
})

test('media session reads ahead again in a film that was whole when it opened and trimmed since', async (t) => {
  const { blobSpecEncoding, createMediaSessionManager } = await loadMediaSession()
  const { store: writer, hex, blobSpec, payload } = await createSeededBlob(t, blobSpecEncoding)
  const { reader } = await createReaderOf(t, writer, hex)
  const core = reader.get({ key: b4a.from(hex, 'hex') })
  await core.ready()
  await core.download({ start: 0, end: core.length }).done()
  const mgr = createMediaSessionManager({
    getStore: () => reader.session(),
    resolveBlob: async (keyBuf) => ({ key: keyBuf, active: false }),
    windowBytes: 4 * 1024 * 1024
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({ kind: 'p2p', key: 'film', blobs: hex, blobSpec, purpose: 'play' })
  await core.clear(1, core.length)
  const download = t.mock.method(Hypercore.prototype, 'download')
  const received = []
  await mgr.readStream(
    { handle: opened.handle, offset: 0, length: payload.byteLength },
    async (ch) => {
      received.push(ch)
    }
  )
  assert.ok(b4a.equals(b4a.concat(received), payload))
  assert.ok(download.mock.callCount() > 0, 'the missing part is read ahead')
  await core.close()
})
