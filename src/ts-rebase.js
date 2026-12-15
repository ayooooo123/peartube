// Rebase 33-bit 90 kHz MPEG-TS timestamps (PCR, OPCR, PTS, DTS) on live streams
// so playback starts at 0.000s instead of raw broadcast hours (e.g. 50,168s on Rumble DVR).
import b4a from 'b4a'

const TS_PACKET = 188
const TS_SYNC = 0x47
const TS_MOD = 1n << 33n
const TS_MASK = TS_MOD - 1n
const TS_HALF = 1n << 32n
const INITIAL_SCAN_BYTES = 256 * 1024
const SMALL_BACKWARD_TICKS = 900_000n // 10s
const DISCONTINUITY_STEP_TICKS = 3_000n // ~33ms

// PES stream_ids that carry no optional PES header / PTS / DTS (ISO/IEC 13818-1 Table 2-21).
const NO_PES_HEADER_IDS = new Set([0xbc, 0xbe, 0xbf, 0xf0, 0xf1, 0xf2, 0xf8, 0xff])

function tsDiff33(a, b) {
  let d = (a - b) & TS_MASK
  if (d >= TS_HALF) d -= TS_MOD
  return d
}

function readPts33(pkt, off) {
  return (
    (BigInt((pkt[off] >> 1) & 0x07) << 30n) |
    (BigInt(pkt[off + 1]) << 22n) |
    (BigInt((pkt[off + 2] >> 1) & 0x7f) << 15n) |
    (BigInt(pkt[off + 3]) << 7n) |
    BigInt((pkt[off + 4] >> 1) & 0x7f)
  )
}

function writePts33(pkt, off, val) {
  const v = val & TS_MASK
  const prefix = pkt[off] & 0xf0
  pkt[off] = prefix | (Number((v >> 30n) & 0x07n) << 1) | 0x01
  pkt[off + 1] = Number((v >> 22n) & 0xffn)
  pkt[off + 2] = (Number((v >> 15n) & 0x7fn) << 1) | 0x01
  pkt[off + 3] = Number((v >> 7n) & 0xffn)
  pkt[off + 4] = (Number(v & 0x7fn) << 1) | 0x01
}

function readPcr33(pkt, off) {
  return (
    (BigInt(pkt[off]) << 25n) |
    (BigInt(pkt[off + 1]) << 17n) |
    (BigInt(pkt[off + 2]) << 9n) |
    (BigInt(pkt[off + 3]) << 1n) |
    BigInt((pkt[off + 4] >> 7) & 0x01)
  )
}

function writePcr33(pkt, off, val) {
  const v = val & TS_MASK
  pkt[off] = Number((v >> 25n) & 0xffn)
  pkt[off + 1] = Number((v >> 17n) & 0xffn)
  pkt[off + 2] = Number((v >> 9n) & 0xffn)
  pkt[off + 3] = Number((v >> 1n) & 0xffn)
  pkt[off + 4] = (Number(v & 0x01n) << 7) | (pkt[off + 4] & 0x7f)
}

function forEachPacketTimestamp(pkt, off, fn) {
  const pusi = (pkt[off + 1] & 0x40) !== 0
  const pid = ((pkt[off + 1] & 0x1f) << 8) | pkt[off + 2]
  const afc = (pkt[off + 3] >> 4) & 0x03
  let payOff = off + 4
  if (afc === 2 || afc === 3) {
    const afl = pkt[payOff]
    const afEnd = off + 5 + afl
    if (afl >= 1 && afEnd <= off + TS_PACKET) {
      const flags = pkt[off + 5]
      let pos = off + 6
      if ((flags & 0x10) !== 0 && pos + 6 <= afEnd) {
        fn('pcr', pid, pos, readPcr33(pkt, pos))
        pos += 6
      }
      if ((flags & 0x08) !== 0 && pos + 6 <= afEnd) {
        fn('pcr', pid, pos, readPcr33(pkt, pos))
      }
    }
    payOff = afEnd
  }
  if (!pusi || (afc !== 1 && afc !== 3)) return
  if (payOff + 9 > off + TS_PACKET) return
  if (pkt[payOff] !== 0x00 || pkt[payOff + 1] !== 0x00 || pkt[payOff + 2] !== 0x01) return
  const streamId = pkt[payOff + 3]
  if (NO_PES_HEADER_IDS.has(streamId)) return
  if ((pkt[payOff + 6] & 0xc0) !== 0x80) return
  const ptsDtsFlags = (pkt[payOff + 7] >> 6) & 0x03
  const hdrLen = pkt[payOff + 8]
  if (ptsDtsFlags === 2 && hdrLen >= 5 && payOff + 14 <= off + TS_PACKET) {
    fn('pts', pid, payOff + 9, readPts33(pkt, payOff + 9))
  } else if (ptsDtsFlags === 3 && hdrLen >= 10 && payOff + 19 <= off + TS_PACKET) {
    fn('pts', pid, payOff + 9, readPts33(pkt, payOff + 9))
    fn('pts', pid, payOff + 14, readPts33(pkt, payOff + 14))
  }
}

export function createTsRebaser({ scanBytes = INITIAL_SCAN_BYTES } = {}) {
  let carry = b4a.alloc(0)
  let anchored = false
  let baseTs = 0n
  let outputOffset = 0n
  let lastOutputTs = 0n
  let pendingChunks = []
  let pendingBytes = 0
  let pendingPids = new Set()
  let pendingFirstTs = null
  let pendingMinTs = null
  let expectDiscontinuity = false

  function observeForAnchor(buf) {
    for (let off = 0; off + TS_PACKET <= buf.byteLength; off += TS_PACKET) {
      if (buf[off] !== TS_SYNC) continue
      forEachPacketTimestamp(buf, off, (_kind, pid, _pos, val) => {
        pendingPids.add(pid)
        if (pendingFirstTs === null) {
          pendingFirstTs = val
          pendingMinTs = val
        } else if (tsDiff33(val, pendingMinTs) < 0n) {
          pendingMinTs = val
        }
      })
    }
  }

  function rebaseBuffer(buf) {
    if (!anchored || !buf.byteLength) return buf
    const out = b4a.from(buf)
    for (let off = 0; off + TS_PACKET <= out.byteLength; off += TS_PACKET) {
      if (out[off] !== TS_SYNC) continue
      forEachPacketTimestamp(out, off, (kind, _pid, pos, raw) => {
        let delta = tsDiff33(raw, baseTs)
        if (delta < 0n && delta > -SMALL_BACKWARD_TICKS) delta = 0n
        const shifted = (outputOffset + delta) & TS_MASK
        if (tsDiff33(shifted, lastOutputTs) > 0n) lastOutputTs = shifted
        if (kind === 'pcr') writePcr33(out, pos, shifted)
        else writePts33(out, pos, shifted)
      })
    }
    return out
  }

  function finalizeAnchor() {
    if (pendingMinTs !== null) {
      baseTs = pendingMinTs
      anchored = true
    }
    const merged = pendingChunks.length === 1 ? pendingChunks[0] : b4a.concat(pendingChunks)
    pendingChunks = []
    pendingBytes = 0
    pendingPids = new Set()
    pendingFirstTs = null
    pendingMinTs = null
    return rebaseBuffer(merged)
  }

  function extractAlignedPackets(chunk) {
    const combined = carry.byteLength ? b4a.concat([carry, chunk]) : chunk
    let start = 0
    while (start < combined.byteLength) {
      if (
        combined[start] === TS_SYNC &&
        (start + TS_PACKET >= combined.byteLength || combined[start + TS_PACKET] === TS_SYNC)
      ) {
        break
      }
      start++
    }
    const avail = combined.byteLength - start
    const whole = avail - (avail % TS_PACKET)
    if (whole === 0) {
      carry = start < combined.byteLength ? combined.subarray(start) : b4a.alloc(0)
      return b4a.alloc(0)
    }
    const aligned = combined.subarray(start, start + whole)
    carry = start + whole < combined.byteLength ? combined.subarray(start + whole) : b4a.alloc(0)
    return aligned
  }

  function push(rawChunk) {
    if (!rawChunk || !rawChunk.byteLength) return b4a.alloc(0)
    const aligned = extractAlignedPackets(rawChunk)
    if (!aligned.byteLength) return b4a.alloc(0)
    if (!anchored) {
      pendingChunks.push(aligned)
      pendingBytes += aligned.byteLength
      observeForAnchor(aligned)
      if (pendingBytes >= scanBytes || pendingPids.size >= 2) {
        return finalizeAnchor()
      }
      return b4a.alloc(0)
    }
    if (expectDiscontinuity) {
      let minSegTs = null
      for (let off = 0; off + TS_PACKET <= aligned.byteLength; off += TS_PACKET) {
        if (aligned[off] !== TS_SYNC) continue
        forEachPacketTimestamp(aligned, off, (_kind, _pid, _pos, val) => {
          if (minSegTs === null || tsDiff33(val, minSegTs) < 0n) minSegTs = val
        })
      }
      if (minSegTs !== null) {
        outputOffset = (lastOutputTs + DISCONTINUITY_STEP_TICKS) & TS_MASK
        baseTs = minSegTs
        expectDiscontinuity = false
      }
    }
    return rebaseBuffer(aligned)
  }

  function markDiscontinuity() {
    if (anchored) expectDiscontinuity = true
  }

  function flushPending() {
    if (!anchored && pendingChunks.length) return finalizeAnchor()
    return b4a.alloc(0)
  }

  function flush() {
    const parts = []
    if (!anchored && pendingChunks.length) {
      parts.push(finalizeAnchor())
    }
    if (carry.byteLength) {
      parts.push(carry)
      carry = b4a.alloc(0)
    }
    if (parts.length === 0) return b4a.alloc(0)
    if (parts.length === 1) return parts[0]
    return b4a.concat(parts)
  }

  return { push, flushPending, flush, markDiscontinuity }
}

export { readPcr33, readPts33, writePcr33, writePts33 }
