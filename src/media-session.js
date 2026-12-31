// Transport-agnostic media session manager for direct `bare-rpc` / HRPC playback,
// downloads, and probing. Owns P2P Hyperblob sessions (streamingHexes GC protection,
// sliding core.download window, active: false on owned cores, pickCopy failover,
// XSalsa20 decryption, and 256-byte header sniffing) plus pluggable external/Discover
// stream adapters.
import b4a from 'b4a'
import c from 'compact-encoding'
import ByteStream from 'hypercore-byte-stream'
import { BLOB_BLOCK_SIZE, HEX64, MEDIA_FILE, isUniform512, mediaFormat } from './protocol.js'
import { createStallGuard } from './media-stall.js'

// Verified in PR-0 benchmark: 60 KiB fits inside one 64 KiB bare-kit ipcRead buffer,
// yielding 788 MiB/s throughput, 0.18 ms control p50, and 1.0x copy amplification.
export const MEDIA_CHUNK_BYTES = 60 * 1024

export const blobSpecEncoding = {
  preencode(state, b) {
    c.uint.preencode(state, b.blockOffset)
    c.uint.preencode(state, b.blockLength)
    c.uint.preencode(state, b.byteOffset)
    c.uint.preencode(state, b.byteLength)
  },
  encode(state, b) {
    c.uint.encode(state, b.blockOffset)
    c.uint.encode(state, b.blockLength)
    c.uint.encode(state, b.byteOffset)
    c.uint.encode(state, b.byteLength)
  },
  decode(state) {
    return {
      blockOffset: c.uint.decode(state),
      blockLength: c.uint.decode(state),
      byteOffset: c.uint.decode(state),
      byteLength: c.uint.decode(state)
    }
  }
}

const FORMAT_TABLE = {
  mkv: { ext: 'mkv', mime: 'video/x-matroska' },
  webm: { ext: 'webm', mime: 'video/webm' },
  mp4: { ext: 'mp4', mime: 'video/mp4' },
  mov: { ext: 'mov', mime: 'video/quicktime' },
  avi: { ext: 'avi', mime: 'video/x-msvideo' },
  wav: { ext: 'wav', mime: 'audio/wav' },
  ogg: { ext: 'ogv', mime: 'video/ogg' },
  flac: { ext: 'flac', mime: 'audio/flac' },
  mp3: { ext: 'mp3', mime: 'audio/mpeg' },
  aac: { ext: 'aac', mime: 'audio/aac' },
  flv: { ext: 'flv', mime: 'video/x-flv' },
  wmv: { ext: 'wmv', mime: 'video/x-ms-wmv' },
  mpg: { ext: 'mpg', mime: 'video/mpeg' },
  ts: { ext: 'ts', mime: 'video/mp2t' },
  m2ts: { ext: 'm2ts', mime: 'video/mp2t' }
}

export function suggestFilename(rawTitle, ext) {
  const base =
    String(rawTitle || 'media')
      .replace(/[/\\:*?"<>|\x00-\x1f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180) || 'media'
  if (MEDIA_FILE.test(base) || !ext) return base
  return `${base}.${ext}`
}

export function sniffMediaFormat(head, rawTitle = '') {
  const kind = head && head.byteLength > 0 ? mediaFormat(head) : null
  const fmt = kind ? FORMAT_TABLE[kind] : null
  const ext = fmt ? fmt.ext : ''
  const mime = fmt ? fmt.mime : 'application/octet-stream'
  return { ext, mime, suggestedFilename: suggestFilename(rawTitle, ext || 'mkv') }
}

function decodeBlobSpec(raw) {
  if (!raw || raw.byteLength === 0) return null
  return c.decode(blobSpecEncoding, raw)
}

function computeBlockSpan(core, blob, start, length) {
  const total = blob.byteLength
  const uniform512 = blob.byteOffset === 0 && blob.blockLength > 0 && isUniform512(blob)
  let bs = BLOB_BLOCK_SIZE
  if (!uniform512 && blob.blockLength > 0) {
    bs = Math.max(4096, Math.ceil(total / blob.blockLength))
  }
  const startBlock = uniform512
    ? blob.blockOffset + Math.floor(start / BLOB_BLOCK_SIZE)
    : blob.blockOffset
  const maxEnd = blob.blockOffset + blob.blockLength
  const endBlock = uniform512
    ? Math.min(maxEnd, blob.blockOffset + Math.ceil((start + length) / BLOB_BLOCK_SIZE))
    : maxEnd
  return { bs, uniform512, startBlock, endBlock, maxEnd }
}

async function resolveNonUniformSpan(core, blob, start, length, span) {
  let { startBlock, endBlock } = span
  const total = blob.byteLength
  if (start > 0) {
    const s0 = await core.seek(blob.byteOffset + start).catch(() => null)
    if (s0) startBlock = s0[0]
  }
  if (start + length < total) {
    const s1 = await core.seek(blob.byteOffset + start + length - 1).catch(() => null)
    if (s1) endBlock = Math.min(span.maxEnd, s1[0] + 1)
  }
  return { startBlock, endBlock }
}

async function sniffHeadBytes(core, blob, timeoutMs = 1500) {
  const want = Math.min(256, blob.byteLength)
  if (want <= 0) return b4a.alloc(0)
  // ByteStream takes ownership of its core session and closes it on teardown.
  const sniffCore = core.session()
  const rs = new ByteStream(sniffCore, blob, { start: 0, length: want, prefetch: false })
  const chunks = []
  let got = 0
  let timer = null
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        rs.on('data', (chunk) => {
          chunks.push(chunk)
          got += chunk.byteLength
          if (got >= want) {
            rs.destroy()
            resolve()
          }
        })
        rs.once('end', resolve)
        rs.once('close', resolve)
        rs.once('error', reject)
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          rs.destroy()
          resolve()
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } catch (err) {
    void err
    rs.destroy()
  } finally {
    if (timer) clearTimeout(timer)
  }
  return chunks.length ? b4a.concat(chunks).subarray(0, want) : b4a.alloc(0)
}

async function emitChunked(chunk, chunkBytes, emit, isAborted) {
  if (chunk.byteLength <= chunkBytes) {
    if (!isAborted()) await emit(chunk)
    return
  }
  for (let off = 0; off < chunk.byteLength; off += chunkBytes) {
    if (isAborted()) return
    const end = Math.min(off + chunkBytes, chunk.byteLength)
    await emit(chunk.subarray(off, end))
  }
}

export function createMediaSessionManager(opts = {}) {
  const {
    getStore,
    resolveBlob,
    findEntry = null,
    openExternal = null,
    openDiscover = null,
    windowBytes = 96 * 1024 * 1024,
    sniffTimeoutMs = 1500,
    stallMs = 6000
  } = opts

  let nextHandle = 1
  let suspended = false
  const stallGuard = createStallGuard({ stallMs })
  const sessions = new Map() // handle -> session record
  let closed = new Set() // hexes whose player closed since the last takeClosed()

  function streamingHexes() {
    const out = new Set()
    for (const s of sessions.values()) {
      if (s.hex) out.add(s.hex)
    }
    return out
  }

  // The open P2P players: each one's blob, when it opened or resumed, and the byte it last read.
  function films() {
    return [...sessions.values()].filter((s) => s.hex)
  }

  function streamProgress() {
    const out = new Map()
    for (const { hex, position } of films()) {
      if (position !== undefined) out.set(hex, Math.max(out.get(hex) || 0, position))
    }
    return out
  }

  function takeClosed() {
    const out = closed
    closed = new Set()
    return out
  }

  async function openP2p(req) {
    let hex = HEX64.test(req.blobs || '') ? req.blobs.toLowerCase() : ''
    let blob = decodeBlobSpec(req.blobSpec)
    let title = req.key || ''

    if ((!hex || !blob) && findEntry && req.key) {
      const entry = await findEntry(req.key)
      if (!entry) throw new Error('Media entry not found')
      hex = (entry.blobs || '').toLowerCase()
      blob = entry.blob || blob
      title = entry.title || title
    }
    if (!HEX64.test(hex) || !blob) throw new Error('Invalid P2P media reference')

    const chMatch = /^channel:([0-9a-f]{64})\//i.exec(req.key || '')
    const sourceKey = chMatch ? chMatch[1].toLowerCase() : null
    const keyBuf = b4a.from(hex, 'hex')
    const probe = req.purpose === 'probe'
    const resolved = await resolveBlob(keyBuf, { head: probe, probe, blob, sourceKey })
    if (!resolved) throw new Error('Media blob unavailable or locked')

    const { blob: copyBlob, ...openOpts } = resolved
    const activeBlob = copyBlob || blob
    const activeKey = openOpts.key || keyBuf
    const activeHex = b4a.toString(activeKey, 'hex')
    const store = getStore()
    const core = store.get(openOpts)
    await core.ready()

    let head = b4a.alloc(0)
    if (req.purpose === 'download') {
      head = await sniffHeadBytes(core, activeBlob, sniffTimeoutMs)
    } else if (!probe && core.length > activeBlob.blockOffset) {
      const hasFirst = await core.has(activeBlob.blockOffset).catch(() => false)
      if (hasFirst) head = await sniffHeadBytes(core, activeBlob, sniffTimeoutMs)
    }
    const meta = sniffMediaFormat(head, title)
    const handle = nextHandle++
    const activeReads = new Set()
    sessions.set(handle, {
      handle,
      kind: 'p2p',
      hex: activeHex,
      store,
      core,
      blob: activeBlob,
      since: Date.now(),
      lastByte: undefined,
      // The first byte the player still needs: a seek can overlap the read before it.
      get position() {
        if (this.lastByte === undefined) return undefined
        return Math.min(this.lastByte, ...[...activeReads].map((read) => read.at))
      },
      probe,
      activeReads
    })

    return {
      handle,
      size: activeBlob.byteLength,
      seekable: true,
      mime: meta.mime,
      ext: meta.ext,
      suggestedFilename: meta.suggestedFilename
    }
  }

  async function openAdapter(kind, fn, req) {
    if (!fn) throw new Error(`${kind} media adapter unavailable`)
    const opened = await fn(req)
    if (!opened) throw new Error(`${kind} media stream not found`)
    const handle = nextHandle++
    sessions.set(handle, {
      handle,
      kind,
      hex: null,
      adapter: opened,
      activeReads: new Set()
    })
    return {
      handle,
      size: Number.isSafeInteger(opened.size) && opened.size >= 0 ? opened.size : -1,
      seekable: Boolean(opened.seekable),
      mime: opened.mime || 'application/octet-stream',
      ext: opened.ext || '',
      suggestedFilename: opened.suggestedFilename || ''
    }
  }

  async function open(req) {
    const kind = req?.kind || 'p2p'
    if (kind === 'p2p') return openP2p(req)
    if (kind === 'external') return openAdapter('external', openExternal, req)
    if (kind === 'discover') return openAdapter('discover', openDiscover, req)
    throw new Error(`Unsupported media kind '${kind}'`)
  }

  async function readP2p(session, range, emit, signal) {
    const { core, blob, hex, probe, activeReads } = session
    const total = blob.byteLength
    const start = Math.max(0, Number(range.offset) || 0)
    if (start >= total) return
    const reqLen = Number(range.length) || 0
    const length = reqLen > 0 ? Math.min(reqLen, total - start) : total - start
    if (length <= 0) return

    const prevPos = session.lastByte || 0
    const tailZone = Math.min(16 * 1024 * 1024, Math.floor(total * 0.1))
    const isTailProbe =
      total >= 4 * 1024 * 1024 &&
      start > 0 &&
      start >= total - tailZone &&
      length <= tailZone &&
      prevPos < total * 0.25
    const trackPlayhead = !probe && !isTailProbe

    const chunkBytes = Math.max(4096, Number(range.chunkBytes) || MEDIA_CHUNK_BYTES)
    const blobEnd = blob.blockOffset + blob.blockLength
    // Asked on every read: a film that was whole when it opened may have been trimmed since.
    const localBlob =
      core.writable ||
      (blob.blockLength > 0 &&
        core.length >= blobEnd &&
        (await core.has(blob.blockOffset, blobEnd).catch(() => false)))
    const needPrefetch = windowBytes > 0 && !localBlob && blob.blockLength > 0
    const span = computeBlockSpan(core, blob, start, length)
    let { startBlock, endBlock } = span
    let served = 0
    let rs = null
    const winBlocks = needPrefetch ? Math.max(16, Math.ceil(windowBytes / span.bs)) : 0
    const lowWater = Math.max(8, winBlocks - Math.max(8, winBlocks >> 2))
    let dlRange = null
    let dlEnd = startBlock
    let chunksRead = 0
    let stopped = false
    let onStopped = null
    const whenStopped = new Promise((resolve) => (onStopped = resolve))
    // A read that waits on the network gets a stall watch (src/media-stall.js) from its first network wait, the seeks
    // of a non-uniform blob included; a fully local blob needs none.
    const stallWatch = localBlob
      ? null
      : stallGuard.watch(core, { hex, position: () => start + served })

    const advanceWindow = () => {
      if (!needPrefetch || stopped) return
      const curBlock = Math.min(endBlock, startBlock + chunksRead)
      if (dlRange && (dlEnd >= endBlock || dlEnd - curBlock > lowWater)) return
      const nextEnd = Math.min(endBlock, Math.max(curBlock + 1, curBlock + winBlocks))
      if (nextEnd <= curBlock) return
      const prev = dlRange
      dlEnd = nextEnd
      dlRange = core.download({ start: curBlock, end: nextEnd, linear: true })
      if (prev) prev.destroy()
    }

    // `err` is set only by suspend(): the reader must see a failure, not a clean end of a truncated read.
    let abortError = null
    const abortRead = (err = null) => {
      if (stopped) return
      stopped = true
      abortError = err
      stallWatch?.stop()
      if (dlRange) {
        dlRange.destroy()
        dlRange = null
      }
      rs?.destroy()
      onStopped()
    }

    // Registered before the first network wait: an abort or suspend during a seek ends the read and its stall watch at
    // once, and the seek may finish later on its own.
    const onSignalAbort = () => abortRead()
    abortRead.at = start
    activeReads.add(abortRead)
    if (signal) signal.addEventListener('abort', onSignalAbort, { once: true })
    if (suspended) abortRead(suspendedError())
    if (signal?.aborted) abortRead()

    try {
      if (needPrefetch && !span.uniform512 && !stopped) {
        const resolvedSpan = await Promise.race([
          resolveNonUniformSpan(core, blob, start, length, span),
          whenStopped
        ])
        if (resolvedSpan) {
          startBlock = resolvedSpan.startBlock
          endBlock = resolvedSpan.endBlock
          dlEnd = startBlock
        }
      }
      if (!stopped) {
        // ByteStream closes its passed core session on teardown; hand it a child session
        // so the media handle's core remains open across sequential and concurrent reads.
        rs = new ByteStream(core.session(), blob, {
          start,
          length,
          prefetch: false,
          highWaterMark: 2 * 1024 * 1024
        })
        advanceWindow()
        const pump = async () => {
          for await (const rawChunk of rs) {
            if (stopped || signal?.aborted) break
            chunksRead++
            served += rawChunk.byteLength
            abortRead.at = start + served
            if (trackPlayhead) session.lastByte = abortRead.at
            advanceWindow()
            // A player that holds the read back is no network stall (src/media-stall.js).
            stallWatch?.pause()
            await emitChunked(rawChunk, chunkBytes, emit, () => stopped || Boolean(signal?.aborted))
            stallWatch?.resume()
          }
        }
        // A held-back write waits for a drain that a suspended player never gives, so the read ends with its stop
        // instead; the write that finishes later sees `stopped` and the loop goes no further.
        await Promise.race([pump(), whenStopped])
      }
    } catch (err) {
      if (!stopped && !signal?.aborted) throw err
    } finally {
      activeReads.delete(abortRead)
      if (signal) signal.removeEventListener('abort', onSignalAbort)
      abortRead()
    }
    if (abortError) throw abortError
  }

  async function readStream(req, emit, signal = null) {
    const session = sessions.get(Number(req?.handle))
    if (!session) throw new Error('Unknown media handle')
    if (session.kind === 'p2p') {
      await readP2p(session, req, emit, signal)
      return
    }
    const chunkBytes = Math.max(4096, Number(req.chunkBytes) || MEDIA_CHUNK_BYTES)
    await session.adapter.readRange(
      Number(req.offset) || 0,
      Number(req.length) || 0,
      (chunk) => emitChunked(chunk, chunkBytes, emit, () => Boolean(signal?.aborted)),
      signal
    )
  }

  async function close(handle) {
    const session = sessions.get(Number(handle))
    if (!session) return { ok: false }
    sessions.delete(session.handle)
    if (session.hex && !session.probe) closed.add(session.hex)
    for (const abortRead of [...session.activeReads]) abortRead()
    session.activeReads.clear()
    if (session.core)
      await session.core.close().catch((err) => {
        void err
      })
    if (session.store)
      await session.store.close().catch((err) => {
        void err
      })
    if (session.adapter?.close)
      await session.adapter.close().catch((err) => {
        void err
      })
    return { ok: true }
  }

  async function abortAll(filterHex = null, { exceptHex = null } = {}) {
    const targets = []
    for (const session of [...sessions.values()]) {
      if (exceptHex && session.hex === exceptHex) continue
      if (filterHex && session.hex !== filterHex) continue
      targets.push(session.handle)
    }
    await Promise.allSettled(targets.map(async (h) => close(h)))
  }

  const suspendedError = () =>
    Object.assign(new Error('Media read stopped: the node is suspending'), {
      code: 'MEDIA_SUSPENDED'
    })

  function suspend() {
    suspended = true
    for (const session of [...sessions.values()]) {
      for (const abortRead of [...session.activeReads]) abortRead(suspendedError())
      session.activeReads.clear()
    }
  }

  function resume() {
    suspended = false
    for (const session of sessions.values()) session.since = Date.now()
  }

  return {
    get activeCount() {
      return sessions.size
    },
    get suspended() {
      return suspended
    },
    open,
    readStream,
    close,
    abortAll,
    suspend,
    resume,
    streamingHexes,
    films,
    streamProgress,
    takeClosed
  }
}
