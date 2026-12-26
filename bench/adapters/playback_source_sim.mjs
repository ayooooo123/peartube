// Deterministic offline source transport for the multi-source playback benchmark.
//
// Simulates the four source families without any network access:
//   - youtube: DASH manifest + HTTP Range, signed URL expiry -> HTTP 403 + refresh
//   - rumble: HLS master/media playlists + byte-range segments, and progressive
//     MP4 with 302 redirects
//   - soundcloud: range-based audio source
//   - p2p: loopback Hyperblob-style block source (128 KiB verifiable blocks)
//
// Network delay/jitter/rate come from `bench/netlab/profiles.json`. Virtual time
// advances only for simulated network work; decode/JS time is measured separately
// by the wasm driver. Every random choice is seeded so two runs make identical
// request decisions and simulated latencies.

export const HLS_SEGMENT_BYTES = 256 * 1024
export const P2P_BLOCK_BYTES = 128 * 1024
export const SOURCE_CACHE_BYTES = 1024 * 1024

export class DeterministicRng {
  constructor(seed) {
    this.state = Number(seed) >>> 0 || 0x9e3779b9
  }

  nextU32() {
    let x = this.state
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    this.state = x >>> 0
    return this.state
  }

  nextUnit() {
    return this.nextU32() / 0x100000000
  }

  range(min, max) {
    return min + (max - min) * this.nextUnit()
  }

  int(minInclusive, maxExclusive) {
    return minInclusive + Math.floor(this.nextUnit() * (maxExclusive - minInclusive))
  }
}

export function resolveProfile(profileName, profiles, vcMs) {
  const raw = profiles?.profiles?.[profileName]
  if (!raw) throw new Error(`unknown netlab profile: ${profileName}`)
  if (raw.initial_profile && raw.handoff_profile) {
    const afterMs = Number(raw.handoff_after_s || 0) * 1000
    return vcMs >= afterMs
      ? profiles.profiles[raw.handoff_profile]
      : profiles.profiles[raw.initial_profile]
  }
  return raw
}

export class SourceModel {
  constructor({
    kind,
    variant,
    profileName,
    profiles,
    seed,
    videoBytes,
    audioBytes,
    config,
    faults = []
  }) {
    this.kind = kind
    this.variant = variant
    this.profileName = profileName
    this.profiles = profiles
    this.seed = Number(seed)
    this.rng = new DeterministicRng(this.seed ^ hashString(`${kind}:${variant}`))
    this.videoBytes = videoBytes
    this.audioBytes = audioBytes
    this.bytes = kind === 'soundcloud' ? audioBytes : videoBytes
    this.config = config || {}
    this.faults = new Set(faults)
    this.cache = new ByteRangeCache(SOURCE_CACHE_BYTES)
    this.resolverCache = null
    this.headersCache = null
    this.counterReset()
  }

  counterReset() {
    this.counters = {
      resolve_requests: 0,
      header_requests: 0,
      manifest_requests: 0,
      playlist_requests: 0,
      range_requests: 0,
      byterange_requests: 0,
      block_requests: 0,
      redirect_events: 0,
      http_403_count: 0,
      refresh_events: 0,
      stall_events: 0
    }
    this.urlGeneration = 1
    this.armedRefresh = false
    this.armedRefreshPersistent = false
    this.refreshFailPermanent = this.faults.has('refresh-fail')
    this.armedStall = false
    this.stallMs = Number(this.config.stall_ms ?? 700)
    this.refreshMs = Number(this.config.refresh_ms ?? 280)
    this.throttleUntilVc = 0
    this.throttleMbit = Number(this.config.throttle_mbit ?? 0)
  }

  resetColdCaches() {
    this.cache.clear()
    this.resolverCache = null
    this.headersCache = null
  }

  profileAt(vcMs) {
    return resolveProfile(this.profileName, this.profiles, vcMs)
  }

  latencyFor(bytes, vcMs, { rtts = 1, extraMs = 0 } = {}) {
    const prof = this.profileAt(vcMs)
    const base = 2 * Number(prof.delay_ms || 0) + Number(prof.tbf_latency_ms || 0)
    const jitter = Number(prof.jitter_ms || 0)
    let rtt = 0
    for (let i = 0; i < rtts; i++) rtt += Math.max(0, base + this.rng.range(-jitter, jitter))
    let mbit = Number(prof.downlink_mbit || 1)
    if (this.throttleMbit > 0 && vcMs < this.throttleUntilVc)
      mbit = Math.min(mbit, this.throttleMbit)
    const transfer = bytes > 0 ? (bytes * 8 * 1000) / (mbit * 1e6) : 0
    let lossPenalty = 0
    const loss = prof.loss_model
    if (loss && this.rng.nextUnit() < Number(loss.p_loss_in_good_pct || 0) / 100) {
      lossPenalty = this.rng.range(0.5, 1.5) * Math.max(1, base)
    }
    return {
      latency_ms: rtt + transfer + extraMs + lossPenalty,
      rtt_ms: rtt,
      transfer_ms: transfer
    }
  }

  cacheMissing(start, end) {
    return this.cache.missing(start, end)
  }

  deliver(start, end, bytes) {
    this.cache.put(start, end, bytes)
  }

  readCached(start, end) {
    return this.cache.read(start, end)
  }

  segmentsFor(start, end) {
    if (this.kind === 'rumble' && this.variant === 'hls') {
      return segmentsOverlapping(start, end, HLS_SEGMENT_BYTES, this.bytes.length)
    }
    if (this.kind === 'p2p') {
      return segmentsOverlapping(start, end, P2P_BLOCK_BYTES, this.bytes.length)
    }
    return [{ start, end: Math.min(end, this.bytes.length) }]
  }

  buildDescriptor(_vcMs) {
    if (this.resolverCache) return this.resolverCache
    const durationSec = Number(this.config.duration_s ?? 12)
    let desc
    if (this.kind === 'youtube') {
      desc = {
        kind: this.kind,
        variant: 'dash',
        duration_s: durationSec,
        stream_len: this.bytes.length,
        manifest_type: 'dash',
        manifest_text: dashManifest(durationSec, this.urlGeneration),
        stream_token: this.urlGeneration,
        media: 'video+audio'
      }
    } else if (this.kind === 'rumble' && this.variant === 'hls') {
      desc = {
        kind: this.kind,
        variant: 'hls',
        duration_s: durationSec,
        stream_len: this.bytes.length,
        manifest_type: 'hls',
        master_text: hlsMasterPlaylist(),
        media_text: hlsMediaPlaylist(this.bytes.length, HLS_SEGMENT_BYTES),
        segments: fullPartitions(this.bytes.length, HLS_SEGMENT_BYTES),
        media: 'video+audio'
      }
    } else if (this.kind === 'rumble' && this.variant === 'progressive_redirect') {
      desc = {
        kind: this.kind,
        variant: 'progressive_redirect',
        duration_s: durationSec,
        stream_len: this.bytes.length,
        manifest_type: 'progressive_mp4',
        edge_url: 'local-fixture://rumble/edge/stream',
        origin_url: 'local-fixture://rumble/origin/stream',
        redirect_hops: 1,
        media: 'video+audio'
      }
    } else if (this.kind === 'soundcloud') {
      desc = {
        kind: this.kind,
        variant: 'range_audio',
        duration_s: durationSec,
        stream_len: this.bytes.length,
        manifest_type: 'audio_range',
        stream_url: 'local-fixture://soundcloud/stream',
        media: 'audio'
      }
    } else if (this.kind === 'p2p') {
      desc = {
        kind: this.kind,
        variant: 'hyperblob_loopback',
        duration_s: durationSec,
        stream_len: this.bytes.length,
        manifest_type: 'loopback_blocks',
        block_bytes: P2P_BLOCK_BYTES,
        key: 'local-fixture://p2p/hyperblob/synthetic-av',
        media: 'video+audio'
      }
    } else {
      throw new Error(`unsupported source kind/variant: ${this.kind}/${this.variant}`)
    }
    this.resolverCache = desc
    return desc
  }

  ensureHeaders(desc) {
    if (this.headersCache) return this.headersCache
    this.headersCache = desc
    return desc
  }
}

export class ByteRangeCache {
  constructor(capacityBytes) {
    this.capacity = capacityBytes
    this.entries = []
    this.total = 0
    this.hits = 0
    this.misses = 0
  }

  clear() {
    this.entries = []
    this.total = 0
  }

  copyRange(start, end) {
    const out = new Uint8Array(end - start)
    let pos = start
    while (pos < end) {
      let found = null
      for (const e of this.entries) {
        if (pos >= e.start && pos < e.end) {
          found = e
          break
        }
      }
      if (!found) return null
      const n = Math.min(end, found.end) - pos
      out.set(found.bytes.subarray(pos - found.start, pos - found.start + n), pos - start)
      found.lastUse = ++this.tick
      pos += n
    }
    return out
  }

  read(start, end) {
    this.tick = (this.tick || 0) + 1
    const out = this.copyRange(start, end)
    if (out) this.hits++
    else this.misses++
    return out
  }

  missing(start, end) {
    const ranges = []
    let pos = start
    while (pos < end) {
      let covered = null
      for (const e of this.entries) {
        if (pos >= e.start && pos < e.end) {
          covered = e
          break
        }
      }
      if (covered) {
        pos = Math.min(end, covered.end)
        continue
      }
      let next = null
      for (const e of this.entries) {
        if (e.start > pos && e.start < end && (next === null || e.start < next)) next = e.start
      }
      const stop = next === null ? end : next
      ranges.push({ start: pos, end: stop })
      pos = stop
    }
    return ranges
  }

  put(start, end, bytes) {
    if (end <= start) return
    if (bytes.length < end - start) throw new Error('cache put shorter than range')
    this.tick = (this.tick || 0) + 1
    const entry = { start, end, bytes, lastUse: this.tick }
    const kept = []
    for (const e of this.entries) {
      if (e.end <= start || e.start >= end) {
        kept.push(e)
        continue
      }
      // Keep non-overlapping prefixes/suffixes of a partially overlapping entry.
      if (e.start < start) {
        const prefixEnd = start
        kept.push({
          ...e,
          end: prefixEnd,
          bytes: e.bytes.subarray(0, prefixEnd - e.start),
          lastUse: this.tick
        })
      }
      if (e.end > end) {
        const suffixStart = end
        kept.push({
          ...e,
          start: suffixStart,
          end: e.end,
          bytes: e.bytes.subarray(suffixStart - e.start),
          lastUse: this.tick
        })
      }
    }
    this.entries = kept
    this.entries.push(entry)
    this.recount()
    while (this.total > this.capacity && this.entries.length > 1) {
      let oldestIdx = 0
      for (let i = 1; i < this.entries.length; i++) {
        if (this.entries[i].lastUse < this.entries[oldestIdx].lastUse) oldestIdx = i
      }
      this.entries.splice(oldestIdx, 1)
      this.recount()
    }
  }

  recount() {
    this.total = this.entries.reduce((sum, e) => sum + (e.end - e.start), 0)
  }
}

export function segmentsOverlapping(start, end, chunk, limit) {
  const out = []
  const cappedEnd = Math.min(end, limit)
  if (cappedEnd <= start) return out
  let pos = Math.floor(start / chunk) * chunk
  while (pos < cappedEnd) {
    const s = pos
    const e = Math.min(limit, pos + chunk)
    if (e > s) out.push({ start: s, end: e })
    pos += chunk
  }
  return out
}

export function fullPartitions(limit, chunk) {
  return segmentsOverlapping(0, limit, chunk, limit)
}

function dashManifest(durationSec, gen) {
  const seconds = Math.max(1, Math.ceil(durationSec))
  const rows = []
  for (let i = 1; i <= seconds; i++) {
    rows.push(`      <SegmentURL media="local-fixture://youtube/seg/${i}.m4s?token=gen${gen}"/>`)
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<MPD type="static" mediaPresentationDuration="PT${seconds}S">`,
    '  <Period>',
    '    <AdaptationSet mimeType="video/mp4">',
    '      <Representation id="v0" bandwidth="1000000">',
    `        <BaseURL>local-fixture://youtube/stream?sig=gen${gen}</BaseURL>`,
    '        <SegmentList duration="1">',
    ...rows,
    '        </SegmentList>',
    '      </Representation>',
    '    </AdaptationSet>',
    '  </Period>',
    '</MPD>'
  ].join('\n')
}

function hlsMasterPlaylist() {
  return [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=160x90,CODECS="avc1.42c01e,mp4a.40.2"',
    'local-fixture://rumble/media.m3u8'
  ].join('\n')
}

function hlsMediaPlaylist(length, chunk) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-TARGETDURATION:2'
  ]
  const parts = fullPartitions(length, chunk)
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    lines.push('#EXTINF:2.000,')
    lines.push(`#EXT-X-BYTERANGE:${p.end - p.start}@${p.start}`)
    lines.push(`local-fixture://rumble/stream.mp4?segment=${i}`)
  }
  lines.push('#EXT-X-ENDLIST')
  return lines.join('\n')
}

function hashString(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}
