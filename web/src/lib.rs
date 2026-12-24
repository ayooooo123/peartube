//! PearTube Browser WebAssembly Media Engine.
//! Wraps peartube-media's safe-Rust container demuxers, video/audio/subtitle decoders,
//! SIMD128 surround-to-stereo planar downmixer, and zero-copy H.264/HEVC/AV1/VP9 fMP4 muxer
//! behind a flat C ABI for Dedicated Web Workers.
//!
//! Every module below the boundary is safe Rust: the crate root denies `unsafe_code`, and only
//! `ffi` (host bridge, allocator, raw-pointer marshalling, SIMD128 loads) and `abi` (the C exports)
//! are allowed any. The demuxers, decoders, mixer and muxer themselves never touch a raw pointer.
#![deny(unsafe_code)]

// The demux repair the native player already runs, so a movie stamped in
// decode order keeps all 24 of its pictures here too.
mod controller;
mod decode_order;
mod dovi_p5;
mod dovi_rpu;
mod ffi;
mod flac_fmp4;
mod abi;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};

use oxideav_core::{
    ChannelLayout, ChannelPosition, CodecId, CodecInfo, CodecParameters, CodecTag, ColorPrimaries,
    ColorRange, ColorSignal, Decoder, Demuxer, Error as AvError, Frame, MatrixCoefficients,
    MediaType, Packet, PixelFormat, ProbeData, RuntimeContext, SampleFormat, Segment, StreamInfo,
    SubtitleCue, TimeBase, TransferCharacteristics, VideoFrame, PROBE_SCORE_EXTENSION,
};
#[cfg(feature = "software")]
use oxideav_pixfmt::{ColorSpace, ConvertOptions, FrameInfo};

pub(crate) fn push_json_str(out: &mut String, s: &str) {
    use std::fmt::Write;
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

pub(crate) fn push_json_f64(out: &mut String, v: f64) {
    use std::fmt::Write;
    if v.is_finite() {
        let _ = write!(out, "{v}");
    } else {
        out.push_str("null");
    }
}

pub(crate) fn push_json_opt_u32(out: &mut String, v: Option<u32>) {
    use std::fmt::Write;
    match v {
        Some(n) => {
            let _ = write!(out, "{n}");
        }
        None => out.push_str("null"),
    }
}

pub(crate) fn push_json_opt_str(out: &mut String, v: Option<&str>) {
    match v {
        Some(s) => push_json_str(out, s),
        None => out.push_str("null"),
    }
}

pub const MAX_HIDDEN_GOPS: usize = 512;
pub const MAX_GOP_PKTS: usize = 1024;
pub(crate) const ENGINE_TIER: &str =
    if cfg!(any(feature = "full", feature = "software")) { "full" } else { "lite" };

/// The on-demand video codec pack that decodes `codec_id`, if one is built for it.
pub(crate) fn video_pack_for_codec(codec_id: &str) -> Option<&'static str> {
    match codec_id {
        "h264" => Some("h264"),
        "h265" | "hevc" => Some("h265"),
        "vp9" | "vp8" => Some("vp9"),
        "av1" => Some("av1"),
        _ => None,
    }
}

const PROBE_PAGE_SIZE: usize = 64 * 1024;
const STREAM_PAGE_SIZE: usize = 256 * 1024;
const MAX_PAGES: usize = 4;
const VIDEO_TIMESCALE: u32 = 90_000;

/// Instant-start core registry (~13 primary streaming containers, audio codecs, and subtitles).
/// Initializes in <0.3 ms vs ~25 ms for all 70+ codecs.
fn build_core_context() -> RuntimeContext {
    let mut ctx = RuntimeContext::new();
    subs_text::register(&mut ctx);
    for register in [
        codec_mlp::register_codecs,
        codec_dca::register_codecs,
        subs_text::register_codecs,
        subs_bitmap::register_codecs,
        codec_lpcm::register_codecs,
    ] {
        register(&mut ctx.codecs);
    }
    for register in [
        // Primary streaming containers
        oxideav_mkv::__oxideav_entry,
        oxideav_mp4::__oxideav_entry,
        oxideav_mpegts::__oxideav_entry,
        // Primary audio decoders
        oxideav_aac::__oxideav_entry,
        oxideav_ac3::__oxideav_entry,
        oxideav_flac::__oxideav_entry,
        oxideav_mp3::__oxideav_entry,
        oxideav_opus::__oxideav_entry,
    ] {
        register(&mut ctx);
    }
    for register in [
        codec_mlp::register_containers,
        codec_dca::register_containers,
        subs_text::register_containers,
        subs_bitmap::register_containers,
    ] {
        register(&mut ctx.containers);
    }
    // Lightweight tag-only video codec entries (no software decoder code pulled in) so container
    // demuxers resolve FourCC / MP4 / Matroska video tags identically in both `lite` and `full` tiers.
    ctx.codecs.register(CodecInfo::new(CodecId::new("h264")).tags([
        CodecTag::fourcc(b"H264"),
        CodecTag::fourcc(b"h264"),
        CodecTag::fourcc(b"AVC1"),
        CodecTag::fourcc(b"avc1"),
        CodecTag::fourcc(b"avc3"),
        CodecTag::fourcc(b"X264"),
        CodecTag::fourcc(b"x264"),
        CodecTag::matroska("V_MPEG4/ISO/AVC"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("h265")).tags([
        CodecTag::fourcc(b"hvc1"),
        CodecTag::fourcc(b"hev1"),
        CodecTag::fourcc(b"HEVC"),
        CodecTag::mp4_object_type(0x23),
        CodecTag::matroska("V_MPEGH/ISO/HEVC"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("av1")).tags([
        CodecTag::fourcc(b"AV01"),
        CodecTag::fourcc(b"av01"),
        CodecTag::matroska("V_AV1"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vp9")).tags([
        CodecTag::fourcc(b"VP90"),
        CodecTag::fourcc(b"VP09"),
        CodecTag::fourcc(b"vp09"),
        CodecTag::matroska("V_VP9"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vp8")).tags([
        CodecTag::fourcc(b"VP80"),
        CodecTag::fourcc(b"vp08"),
        CodecTag::matroska("V_VP8"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("mpeg4")).tags([
        CodecTag::fourcc(b"FMP4"),
        CodecTag::fourcc(b"XVID"),
        CodecTag::fourcc(b"xvid"),
        CodecTag::fourcc(b"DIVX"),
        CodecTag::fourcc(b"DX50"),
        CodecTag::fourcc(b"MP4V"),
        CodecTag::fourcc(b"mp4v"),
        CodecTag::fourcc(b"3IV2"),
        CodecTag::matroska("V_MPEG4/ISO/ASP"),
        CodecTag::matroska("V_MPEG4/ISO/SP"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("mpeg2video")).tags([
        CodecTag::fourcc(b"mpg2"),
        CodecTag::fourcc(b"MPG2"),
        CodecTag::matroska("V_MPEG2"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("vc1")).tags([
        CodecTag::fourcc(b"WVC1"),
        CodecTag::fourcc(b"WMVA"),
    ]));
    ctx.codecs.register(CodecInfo::new(CodecId::new("wmv3")).tags([
        CodecTag::fourcc(b"WMV3"),
    ]));
    // On-demand video codec packs register one decoder family into the lite core registry;
    // the full engine registers every codec through `codecs::context()`.
    #[cfg(feature = "video-h264")]
    oxideav_h264::__oxideav_entry(&mut ctx);
    #[cfg(feature = "video-h265")]
    oxideav_h265::__oxideav_entry(&mut ctx);
    #[cfg(feature = "video-vp9")]
    {
        oxideav_vp8::__oxideav_entry(&mut ctx);
        oxideav_vp9::__oxideav_entry(&mut ctx);
    }
    #[cfg(feature = "video-av1")]
    oxideav_av1::__oxideav_entry(&mut ctx);
    ctx
}

static CORE_REGISTRY: LazyLock<RuntimeContext> = LazyLock::new(build_core_context);

#[cfg(feature = "full")]
static FULL_REGISTRY: LazyLock<RuntimeContext> = LazyLock::new(codecs::context);

pub(crate) fn open_decoder(params: &CodecParameters) -> Option<Box<dyn Decoder>> {
    if let Ok(dec) = CORE_REGISTRY.codecs.first_decoder(params) {
        return Some(dec);
    }
    #[cfg(feature = "full")]
    {
        return FULL_REGISTRY.codecs.first_decoder(params).ok();
    }
    #[cfg(not(feature = "full"))]
    {
        None
    }
}

pub(crate) fn can_decode(params: &CodecParameters) -> bool {
    if CORE_REGISTRY.codecs.first_decoder(params).is_ok() {
        return true;
    }
    #[cfg(feature = "full")]
    {
        return FULL_REGISTRY.codecs.first_decoder(params).is_ok();
    }
    #[cfg(not(feature = "full"))]
    {
        false
    }
}

/// O(1) magic-byte fast-path for common containers, avoiding 40 sequential 256 KiB container probers.
pub(crate) fn fast_probe_container(buf: &[u8]) -> Option<&'static str> {
    if buf.len() >= 4 && buf[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        let head = &buf[..buf.len().min(64)];
        if head.windows(4).any(|w| w == b"webm") {
            return Some("webm");
        }
        return Some("matroska");
    }
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        if &buf[8..12] == b"qt  " {
            return Some("mov");
        }
        return Some("mp4");
    }
    if buf.len() >= 12 && &buf[0..4] == b"RIFF" {
        if &buf[8..12] == b"AVI " {
            return Some("avi");
        }
        if &buf[8..12] == b"WAVE" {
            return Some("wav");
        }
    }
    if buf.len() >= 4 && &buf[0..4] == b"OggS" {
        return Some("ogg");
    }
    if buf.len() >= 4 && &buf[0..3] == b"FLV" && buf[3] == 1 {
        return Some("flv");
    }
    if buf.len() >= 4 && &buf[0..4] == b"fLaC" {
        return Some("flac");
    }
    if buf.len() >= 564 && buf[0] == 0x47 && buf[188] == 0x47 && buf[376] == 0x47 {
        return Some("mpegts");
    }
    if buf.len() >= 576 && buf[4] == 0x47 && buf[196] == 0x47 && buf[388] == 0x47 {
        return Some("mpegts");
    }
    None
}

struct CachePage {
    start: u64,
    valid: usize,
    stamp: u64,
    data: Vec<u8>,
}

// Lean 1 MiB (4 x 256 KiB) in-place page ring over the Worker's async-prefetched 2 MiB block cache:
// zero per-page heap allocations and 19 MiB less WASM linear memory footprint.
pub(crate) const DEFER_TAIL_MAX_SPAN: u64 = 16 * 1024 * 1024;
pub(crate) const DEFER_TAIL_CUTOFF: u64 = 4 * 1024 * 1024;

pub(crate) struct DeferTailState {
    pub(crate) active: AtomicBool,
    pub(crate) cutoff: AtomicU64,
    pub(crate) min_offset: AtomicU64,
    pub(crate) void_base: AtomicU64,
}

impl DeferTailState {
    pub(crate) fn new(cutoff: u64) -> Self {
        Self {
            active: AtomicBool::new(true),
            cutoff: AtomicU64::new(cutoff),
            min_offset: AtomicU64::new(u64::MAX),
            void_base: AtomicU64::new(u64::MAX),
        }
    }

    pub(crate) fn recorded_offset(&self) -> Option<u64> {
        let v = self.min_offset.load(Ordering::Relaxed);
        (v < u64::MAX).then_some(v)
    }
}

pub(crate) struct SyntheticOverlay {
    pub(crate) active: AtomicBool,
    pub(crate) start: u64,
    pub(crate) data: Vec<u8>,
}

impl SyntheticOverlay {
    pub(crate) fn new(start: u64, data: Vec<u8>) -> Self {
        Self {
            active: AtomicBool::new(true),
            start,
            data,
        }
    }
}

#[derive(Clone)]
pub(crate) enum ExtraSlice {
    /// Small copied WASM slice (<= 512 KiB) passed via `pt_alloc` by legacy/small callers.
    Owned { base: u64, data: Arc<[u8]> },
    /// Host-backed JS slice `[base..base+len)` served via `ffi::read_at` without growing WASM memory.
    HostRange { base: u64, len: usize },
}

impl ExtraSlice {
    fn base(&self) -> u64 {
        match self {
            Self::Owned { base, .. } | Self::HostRange { base, .. } => *base,
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Owned { data, .. } => data.len(),
            Self::HostRange { len, .. } => *len,
        }
    }
}

struct HttpRangeSource {
    len: u64,
    pos: u64,
    clock: u64,
    streaming: Arc<AtomicBool>,
    cache_only: bool,
    defer_tail: Option<Arc<DeferTailState>>,
    overlay: Option<Arc<SyntheticOverlay>>,
    extra_slice: Option<ExtraSlice>,
    miss_offset: Option<Arc<AtomicU64>>,
    pages: Vec<CachePage>,
}

impl HttpRangeSource {
    fn new(streaming: Arc<AtomicBool>) -> Self {
        let len = ffi::stream_len();
        Self {
            len,
            pos: 0,
            clock: 0,
            streaming,
            cache_only: false,
            defer_tail: None,
            overlay: None,
            extra_slice: None,
            miss_offset: None,
            pages: Vec::with_capacity(MAX_PAGES),
        }
    }

    fn new_cache_only(streaming: Arc<AtomicBool>) -> Self {
        let mut s = Self::new(streaming);
        s.cache_only = true;
        s
    }

    fn fetch_at(&mut self, pos: u64) -> io::Result<usize> {
        self.clock = self.clock.wrapping_add(1);
        if let Some(idx) = self
            .pages
            .iter()
            .position(|p| p.valid > 0 && pos >= p.start && pos < p.start + p.valid as u64)
        {
            self.pages[idx].stamp = self.clock;
            return Ok(idx);
        }
        let chunk_size = if self.streaming.load(Ordering::Relaxed) {
            STREAM_PAGE_SIZE
        } else {
            PROBE_PAGE_SIZE
        };
        let aligned_start = (pos / chunk_size as u64) * chunk_size as u64;
        let page_start = controller::CACHE.with(|c| c.borrow().page_start_for(pos, aligned_start));
        if page_start >= self.len {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "past stream end"));
        }
        let want = (self.len - page_start).min(chunk_size as u64) as usize;
        let slot = if self.pages.len() < MAX_PAGES {
            let idx = self.pages.len();
            self.pages.push(CachePage {
                start: 0,
                valid: 0,
                stamp: 0,
                data: Vec::with_capacity(STREAM_PAGE_SIZE),
            });
            idx
        } else {
            self.pages
                .iter()
                .enumerate()
                .min_by_key(|(_, p)| p.stamp)
                .map(|(i, _)| i)
                .unwrap_or(0)
        };
        let page = &mut self.pages[slot];
        if page.data.len() < want {
            page.data.resize(want, 0);
        }
        let streaming = self.streaming.load(Ordering::Relaxed);
        let mut filled = 0usize;
        let need_past_pos = (pos - page_start) as usize;
        while filled < want {
            let cur_off = page_start + filled as u64;
            let cached_got = controller::CACHE.with(|c| {
                c.borrow_mut().read_cached(cur_off, &mut page.data[filled..want], streaming)
            });
            if cached_got > 0 {
                filled += cached_got;
                continue;
            }
            // If RAM cache already covered `pos`, return the cached slice immediately instead of
            // firing a blocking `read_at` sync XHR for trailing bytes still arriving asynchronously.
            if self.cache_only || filled > need_past_pos {
                break;
            }
            let req_len = want - filled;
            let got = ffi::read_at(cur_off, &mut page.data[filled..want]);
            if got == ffi::HOST_WOULD_BLOCK {
                page.valid = 0;
                controller::CACHE.with(|c| c.borrow_mut().record_miss(cur_off, req_len));
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "would block"));
            }
            if got < 0 {
                page.valid = 0;
                return Err(io::Error::other("HTTP Range read failed"));
            }
            if got == 0 {
                break;
            }
            filled += got as usize;
        }
        if filled == 0 {
            page.valid = 0;
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "empty Range response"));
        }
        page.start = page_start;
        page.valid = filled;
        page.stamp = self.clock;
        Ok(slot)
    }
}

impl Read for HttpRangeSource {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() || self.pos >= self.len {
            return Ok(0);
        }
        let avail = (self.len - self.pos).min(out.len() as u64) as usize;
        // Synthetic EBML overlay used only during sub-ms RAM MKV re-open to inject a target
        // CuePoint without downloading multi-megabyte EOF Cues. Deactivated immediately on open.
        if let Some(ov) = self.overlay.as_ref()
            && ov.active.load(Ordering::Relaxed)
            && self.pos >= ov.start
            && self.pos < ov.start.saturating_add(ov.data.len() as u64)
        {
            let rel = (self.pos - ov.start) as usize;
            let n = avail.min(ov.data.len() - rel);
            out[..n].copy_from_slice(&ov.data[rel..rel + n]);
            self.pos += n as u64;
            return Ok(n);
        }
        // Out-of-band fetched range slice for non-disruptive subtitle backfill (never mutates StreamCache).
        if let Some(extra) = &self.extra_slice {
            match extra {
                ExtraSlice::Owned { base, data }
                    if self.pos >= *base && self.pos < base.saturating_add(data.len() as u64) =>
                {
                    let rel = (self.pos - *base) as usize;
                    let n = avail.min(data.len() - rel);
                    out[..n].copy_from_slice(&data[rel..rel + n]);
                    self.pos += n as u64;
                    return Ok(n);
                }
                ExtraSlice::HostRange { base, len }
                    if self.pos >= *base && self.pos < base.saturating_add(*len as u64) =>
                {
                    let rem = (base.saturating_add(*len as u64) - self.pos) as usize;
                    let n = avail.min(rem);
                    let got = ffi::read_at(self.pos, &mut out[..n]);
                    if got > 0 {
                        let got = (got as usize).min(n);
                        self.pos += got as u64;
                        return Ok(got);
                    }
                }
                _ => {}
            }
        }
        // Zero-intermediate-copy fast path: read directly from StreamCache's 2 MiB blocks into `out`,
        // completely bypassing the 4x256 KiB page ring on the 99.9% cache-hit hot path.
        let streaming = self.streaming.load(Ordering::Relaxed);
        let direct = controller::CACHE.with(|c| {
            c.borrow_mut().read_cached(self.pos, &mut out[..avail], streaming)
        });
        if direct > 0 {
            self.pos += direct as u64;
            return Ok(direct);
        }
        // During initial MKV/WebM open, defer far-EOF SeekHead jumps (e.g. multi-megabyte Cues
        // at the end of a 95 GB UHD remux) so frame 0 plays immediately; the Worker prefetches
        // the exact recorded offset asynchronously after startup for 1-shot Cues seeks.
        if let Some(dt) = self.defer_tail.as_ref()
            && dt.active.load(Ordering::Relaxed)
            && self.pos >= dt.cutoff.load(Ordering::Relaxed)
        {
            if self.len.saturating_sub(self.pos) <= DEFER_TAIL_MAX_SPAN {
                dt.min_offset.fetch_min(self.pos, Ordering::Relaxed);
            }
            const VOID_HDR: [u8; 2] = [0xEC, 0x80];
            let base = dt.void_base.load(Ordering::Relaxed);
            let rel = if base != u64::MAX && self.pos == base + 1 {
                1usize
            } else {
                dt.void_base.store(self.pos, Ordering::Relaxed);
                0usize
            };
            let n = avail.min(VOID_HDR.len() - rel);
            out[..n].copy_from_slice(&VOID_HDR[rel..rel + n]);
            self.pos += n as u64;
            return Ok(n);
        }
        if self.cache_only {
            if let Some(m) = self.miss_offset.as_ref() {
                if m.load(Ordering::Relaxed) == u64::MAX {
                    m.store(self.pos, Ordering::Relaxed);
                }
            }
            return Ok(0);
        }
        let slot = match self.fetch_at(self.pos) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(0),
            Err(e) => return Err(e),
        };
        let page = &self.pages[slot];
        let page_off = (self.pos - page.start) as usize;
        if page_off >= page.valid {
            return Ok(0);
        }
        let n = avail.min(page.valid - page_off);
        out[..n].copy_from_slice(&page.data[page_off..page_off + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for HttpRangeSource {
    fn seek(&mut self, style: SeekFrom) -> io::Result<u64> {
        let next: i128 = match style {
            SeekFrom::Start(off) => i128::from(off),
            SeekFrom::Current(rel) => i128::from(self.pos) + i128::from(rel),
            SeekFrom::End(rel) => i128::from(self.len) + i128::from(rel),
        };
        if next < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "negative seek"));
        }
        self.pos = (next as u64).min(self.len);
        controller::CACHE.with(|c| {
            c.borrow_mut().last_seek_offset = self.pos as i64;
        });
        Ok(self.pos)
    }
}

// Folds 5.1 / 7.1 surround channels straight into reusable planar [L..][R..] f32 buffers with SIMD128 and zero per-packet allocations.
struct StereoMix {
    channels: usize,
    gains: [[f32; 2]; 64],
}

impl StereoMix {
    fn new(layout: ChannelLayout) -> Self {
        let channels = usize::from(layout.channel_count()).clamp(1, 64);
        let mut gains = [[0.0f32; 2]; 64];
        let surround = std::f32::consts::FRAC_1_SQRT_2;
        for (idx, gain) in gains[..channels].iter_mut().enumerate() {
            use ChannelPosition::*;
            *gain = match layout.position(idx) {
                Some(FrontLeft) => [1.0, 0.0],
                Some(FrontRight) => [0.0, 1.0],
                Some(FrontCenter) if channels == 1 => [1.0, 1.0],
                Some(FrontCenter) => [surround, surround],
                Some(SideLeft | BackLeft | FrontLeftOfCenter) => [surround, 0.0],
                Some(SideRight | BackRight | FrontRightOfCenter) => [0.0, surround],
                Some(BackCenter) => [0.5, 0.5],
                Some(LowFrequency) => [0.0, 0.0],
                _ => [1.0 / channels as f32; 2],
            };
        }
        let mut sums = [0.0f32; 2];
        for g in &gains[..channels] {
            sums[0] += g[0];
            sums[1] += g[1];
        }
        let scale = 1.0 / sums[0].max(sums[1]).max(1.0);
        for g in &mut gains[..channels] {
            g[0] *= scale;
            g[1] *= scale;
        }
        Self { channels, gains }
    }

    fn append_frame_planar(
        &self,
        af: &oxideav_core::AudioFrame,
        format: SampleFormat,
        out_l: &mut Vec<f32>,
        out_r: &mut Vec<f32>,
    ) -> usize {
        let n = af.samples as usize;
        if n == 0 || af.data.is_empty() {
            return 0;
        }
        let ch = self.channels.clamp(1, 64);
        let base_idx = out_l.len();
        out_l.resize(base_idx + n, 0.0);
        out_r.resize(base_idx + n, 0.0);
        let dst_l = &mut out_l[base_idx..base_idx + n];
        let dst_r = &mut out_r[base_idx..base_idx + n];

        match format {
            SampleFormat::F32P => {
                if ch == 2 && af.data.len() >= 2 && af.data[0].len() >= n * 4 && af.data[1].len() >= n * 4 {
                    decode_f32le_clamped(&af.data[0][..n * 4], dst_l);
                    decode_f32le_clamped(&af.data[1][..n * 4], dst_r);
                    return n;
                }
                if ch == 1 && af.data[0].len() >= n * 4 {
                    decode_f32le_clamped(&af.data[0][..n * 4], dst_l);
                    dst_r.copy_from_slice(dst_l);
                    return n;
                }
                for (c, &[gl, gr]) in self.gains[..ch].iter().enumerate() {
                    if gl == 0.0 && gr == 0.0 {
                        continue;
                    }
                    let Some(plane) = af.data.get(c).filter(|p| p.len() >= n * 4) else {
                        continue;
                    };
                    accum_f32le_plane(&plane[..n * 4], gl, gr, dst_l, dst_r);
                }
                clamp_stereo_inplace(dst_l, dst_r);
                n
            }
            SampleFormat::F32 => {
                let plane = &af.data[0];
                let avail = (plane.len() / (ch * 4)).min(n);
                if avail == 0 {
                    out_l.truncate(base_idx);
                    out_r.truncate(base_idx);
                    return 0;
                }
                out_l.truncate(base_idx + avail);
                out_r.truncate(base_idx + avail);
                let dl = &mut out_l[base_idx..base_idx + avail];
                let dr = &mut out_r[base_idx..base_idx + avail];
                if ch == 2 {
                    #[cfg(target_arch = "wasm32")]
                    {
                        ffi::deinterleave_f32le_stereo_simd(plane, avail, dl, dr);
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    for (i, frame) in plane[..avail * 8].chunks_exact(8).enumerate() {
                        let l = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
                        let r = f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
                        dl[i] = ffi::soft_limit_f32(l);
                        dr[i] = ffi::soft_limit_f32(r);
                    }
                } else {
                    for (i, frame) in plane[..avail * ch * 4].chunks_exact(ch * 4).enumerate() {
                        let mut l = 0.0f32;
                        let mut r = 0.0f32;
                        for (s_bytes, &[gl, gr]) in frame.chunks_exact(4).zip(&self.gains[..ch]) {
                            let s = f32::from_le_bytes([s_bytes[0], s_bytes[1], s_bytes[2], s_bytes[3]]);
                            if s.is_finite() {
                                l += s * gl;
                                r += s * gr;
                            }
                        }
                        dl[i] = ffi::soft_limit_f32(l);
                        dr[i] = ffi::soft_limit_f32(r);
                    }
                }
                avail
            }
            SampleFormat::S16P => {
                const SCALE: f32 = 1.0 / 32768.0;
                for (c, &[gl, gr]) in self.gains[..ch].iter().enumerate() {
                    if gl == 0.0 && gr == 0.0 {
                        continue;
                    }
                    let Some(plane) = af.data.get(c).filter(|p| p.len() >= n * 2) else {
                        continue;
                    };
                    let sl = gl * SCALE;
                    let sr = gr * SCALE;
                    #[cfg(target_arch = "wasm32")]
                    {
                        ffi::accum_s16le_plane_simd(&plane[..n * 2], sl, sr, dst_l, dst_r);
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    for (i, b) in plane[..n * 2].chunks_exact(2).enumerate() {
                        let s = i16::from_le_bytes([b[0], b[1]]) as f32;
                        dst_l[i] += s * sl;
                        dst_r[i] += s * sr;
                    }
                }
                clamp_stereo_inplace(dst_l, dst_r);
                n
            }
            SampleFormat::S16 => {
                const SCALE: f32 = 1.0 / 32768.0;
                let plane = &af.data[0];
                let avail = (plane.len() / (ch * 2)).min(n);
                out_l.truncate(base_idx + avail);
                out_r.truncate(base_idx + avail);
                let dl = &mut out_l[base_idx..base_idx + avail];
                let dr = &mut out_r[base_idx..base_idx + avail];
                if ch == 2 {
                    #[cfg(target_arch = "wasm32")]
                    {
                        ffi::deinterleave_s16le_stereo_simd(plane, avail, dl, dr);
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    for (i, frame) in plane[..avail * 4].chunks_exact(4).enumerate() {
                        dl[i] = i16::from_le_bytes([frame[0], frame[1]]) as f32 * SCALE;
                        dr[i] = i16::from_le_bytes([frame[2], frame[3]]) as f32 * SCALE;
                    }
                } else {
                    for (i, frame) in plane[..avail * ch * 2].chunks_exact(ch * 2).enumerate() {
                        let mut l = 0.0f32;
                        let mut r = 0.0f32;
                        for (b, &[gl, gr]) in frame.chunks_exact(2).zip(&self.gains[..ch]) {
                            let s = i16::from_le_bytes([b[0], b[1]]) as f32 * SCALE;
                            l += s * gl;
                            r += s * gr;
                        }
                        dl[i] = ffi::soft_limit_f32(l);
                        dr[i] = ffi::soft_limit_f32(r);
                    }
                }
                avail
            }
            SampleFormat::S32P => {
                const SCALE: f32 = 1.0 / 2_147_483_648.0;
                for (c, &[gl, gr]) in self.gains[..ch].iter().enumerate() {
                    if gl == 0.0 && gr == 0.0 {
                        continue;
                    }
                    let Some(plane) = af.data.get(c).filter(|p| p.len() >= n * 4) else {
                        continue;
                    };
                    let sl = gl * SCALE;
                    let sr = gr * SCALE;
                    #[cfg(target_arch = "wasm32")]
                    {
                        ffi::accum_s32le_plane_simd(&plane[..n * 4], sl, sr, dst_l, dst_r);
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    for (i, b) in plane[..n * 4].chunks_exact(4).enumerate() {
                        let s = i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32;
                        dst_l[i] += s * sl;
                        dst_r[i] += s * sr;
                    }
                }
                clamp_stereo_inplace(dst_l, dst_r);
                n
            }
            SampleFormat::S32 => {
                let plane = &af.data[0];
                let avail = (plane.len() / (ch * 4)).min(n);
                out_l.truncate(base_idx + avail);
                out_r.truncate(base_idx + avail);
                let dl = &mut out_l[base_idx..base_idx + avail];
                let dr = &mut out_r[base_idx..base_idx + avail];
                #[cfg(target_arch = "wasm32")]
                {
                    ffi::downmix_s32le_simd(plane, ch, avail, &self.gains[..ch], dl, dr);
                }
                #[cfg(not(target_arch = "wasm32"))]
                {
                    const SCALE: f32 = 1.0 / 2_147_483_648.0;
                    for (i, frame) in plane[..avail * ch * 4].chunks_exact(ch * 4).enumerate() {
                        let mut l = 0.0f32;
                        let mut r = 0.0f32;
                        for (b, &[gl, gr]) in frame.chunks_exact(4).zip(&self.gains[..ch]) {
                            let s = i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 * SCALE;
                            l += s * gl;
                            r += s * gr;
                        }
                        dl[i] = ffi::soft_limit_f32(l);
                        dr[i] = ffi::soft_limit_f32(r);
                    }
                }
                avail
            }
            _ => {
                for i in 0..n {
                    let mut l = 0.0f32;
                    let mut r = 0.0f32;
                    for (c, &[gl, gr]) in self.gains[..ch].iter().enumerate() {
                        if gl == 0.0 && gr == 0.0 {
                            continue;
                        }
                        let s = sample_f32_fallback(format, &af.data, ch, c, i);
                        if s.is_finite() {
                            l += s * gl;
                            r += s * gr;
                        }
                    }
                    dst_l[i] = ffi::soft_limit_f32(l);
                    dst_r[i] = ffi::soft_limit_f32(r);
                }
                n
            }
        }
    }
}

#[inline]
fn decode_f32le_clamped(src_bytes: &[u8], dst: &mut [f32]) {
    #[cfg(target_arch = "wasm32")]
    {
        ffi::decode_f32le_clamped_simd(src_bytes, dst);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for (d, b) in dst.iter_mut().zip(src_bytes.chunks_exact(4)) {
            let s = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            *d = ffi::soft_limit_f32(s);
        }
    }
}

#[inline]
fn accum_f32le_plane(src_bytes: &[u8], gl: f32, gr: f32, dst_l: &mut [f32], dst_r: &mut [f32]) {
    #[cfg(target_arch = "wasm32")]
    {
        ffi::accum_f32le_plane_simd(src_bytes, gl, gr, dst_l, dst_r);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for ((dl, dr), b) in dst_l.iter_mut().zip(dst_r.iter_mut()).zip(src_bytes.chunks_exact(4)) {
            let s = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            if s.is_finite() {
                *dl += s * gl;
                *dr += s * gr;
            }
        }
    }
}

#[inline]
fn clamp_stereo_inplace(dst_l: &mut [f32], dst_r: &mut [f32]) {
    #[cfg(target_arch = "wasm32")]
    {
        ffi::clamp_stereo_simd(dst_l, dst_r);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        for x in dst_l {
            *x = ffi::soft_limit_f32(*x);
        }
        for x in dst_r {
            *x = ffi::soft_limit_f32(*x);
        }
    }
}

/// Applies a smooth 4 ms raised-cosine fade-in at the head of stereo planar PCM to eliminate
/// seek, discontinuity, and layout-switch splice clicks.
pub(crate) fn apply_audio_fade_in(left: &mut [f32], right: &mut [f32], rate: u32) {
    let frames = left.len().min(right.len());
    if frames == 0 {
        return;
    }
    let ramp_len = ((rate as usize) * 4 / 1000).clamp(64, 384).min(frames);
    let denom = ramp_len as f32;
    for i in 0..ramp_len {
        let t = (i as f32) / denom;
        let gain = 0.5 - 0.5 * (std::f32::consts::PI * t).cos();
        left[i] *= gain;
        right[i] *= gain;
    }
}

fn sample_f32_fallback(format: SampleFormat, data: &[Vec<u8>], channels: usize, c: usize, i: usize) -> f32 {
    let (plane, index) = if format.is_planar() {
        (data.get(c).or_else(|| data.first()).map(Vec::as_slice).unwrap_or(&[]), i)
    } else {
        (data.first().map(Vec::as_slice).unwrap_or(&[]), i * channels + c)
    };
    let w = format.bytes_per_sample();
    let start = index * w;
    if w == 0 || start + w > plane.len() {
        return 0.0;
    }
    let b = &plane[start..start + w];
    match format {
        SampleFormat::U8 | SampleFormat::U8P => (b[0] as f32 - 128.0) / 128.0,
        SampleFormat::S8 => (b[0] as i8 as f32) / 128.0,
        SampleFormat::S24 => (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0,
        SampleFormat::F64 | SampleFormat::F64P => f64::from_le_bytes(b.try_into().unwrap_or([0; 8])) as f32,
        _ => 0.0,
    }
}

// SIMD128 10-bit YUV420P10LE -> 8-bit YUV420P narrowing kernel with 4x4 Bayer ordered dithering.
fn pack_plane_10_to_8(plane: &oxideav_core::VideoPlane, cols: usize, rows: usize, dst: &mut Vec<u8>) {
    #[cfg(not(target_arch = "wasm32"))]
    const BAYER_4X4: [[u16; 4]; 4] = [
        [0, 2, 1, 3],
        [3, 1, 2, 0],
        [1, 3, 0, 2],
        [2, 0, 3, 1],
    ];
    let row_bytes = cols * 2;
    let base = dst.len();
    dst.resize(base + cols * rows, 0);
    let out = &mut dst[base..base + cols * rows];
    for r in 0..rows {
        let s = r * plane.stride;
        if s + row_bytes > plane.data.len() {
            break;
        }
        let src_row = &plane.data[s..s + row_bytes];
        let dst_row = &mut out[r * cols..(r + 1) * cols];
        #[cfg(target_arch = "wasm32")]
        {
            ffi::pack_u16_to_u8(src_row, dst_row, r);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let d4 = BAYER_4X4[r & 3];
            for (c, (d, px)) in dst_row.iter_mut().zip(src_row.chunks_exact(2)).enumerate() {
                *d = ((u16::from_le_bytes([px[0], px[1]]) + d4[c & 3]) >> 2).min(255) as u8;
            }
        }
    }
}

fn pack_plane_8(plane: &oxideav_core::VideoPlane, cols: usize, rows: usize, dst: &mut Vec<u8>) -> bool {
    if plane.stride == cols && plane.data.len() >= cols * rows {
        dst.extend_from_slice(&plane.data[..cols * rows]);
        return true;
    }
    let start_len = dst.len();
    dst.reserve(cols * rows);
    for r in 0..rows {
        let s = r * plane.stride;
        if s + cols > plane.data.len() {
            dst.truncate(start_len);
            return false;
        }
        dst.extend_from_slice(&plane.data[s..s + cols]);
    }
    true
}

// Vertically averages 4:2:2 chroma rows using hardware u8x16_avgr_u so YUV422P stays on the GPU YUV shader.
fn subsample_422_chroma(plane: &oxideav_core::VideoPlane, cwu: usize, hu: usize, chu: usize, dst: &mut Vec<u8>) -> bool {
    let base = dst.len();
    dst.resize(base + cwu * chu, 128);
    let out = &mut dst[base..base + cwu * chu];
    for cr in 0..chu {
        let r0 = (cr * 2).min(hu.saturating_sub(1));
        let r1 = (cr * 2 + 1).min(hu.saturating_sub(1));
        let s0 = r0 * plane.stride;
        let s1 = r1 * plane.stride;
        if s0 + cwu > plane.data.len() || s1 + cwu > plane.data.len() {
            dst.truncate(base);
            return false;
        }
        let row0 = &plane.data[s0..s0 + cwu];
        let row1 = &plane.data[s1..s1 + cwu];
        let drow = &mut out[cr * cwu..(cr + 1) * cwu];
        #[cfg(target_arch = "wasm32")]
        {
            ffi::average_rows(row0, row1, drow);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            for i in 0..cwu {
                drow[i] = ((u16::from(row0[i]) + u16::from(row1[i]) + 1) >> 1) as u8;
            }
        }
    }
    true
}

fn subsample_444_chroma(plane: &oxideav_core::VideoPlane, wu: usize, hu: usize, cwu: usize, chu: usize, dst: &mut Vec<u8>) -> bool {
    let base = dst.len();
    dst.resize(base + cwu * chu, 128);
    let out = &mut dst[base..base + cwu * chu];
    for cr in 0..chu {
        let r0 = (cr * 2).min(hu.saturating_sub(1));
        let r1 = (cr * 2 + 1).min(hu.saturating_sub(1));
        let s0 = r0 * plane.stride;
        let s1 = r1 * plane.stride;
        if s0 + wu > plane.data.len() || s1 + wu > plane.data.len() {
            dst.truncate(base);
            return false;
        }
        let row0 = &plane.data[s0..s0 + wu];
        let row1 = &plane.data[s1..s1 + wu];
        let drow = &mut out[cr * cwu..(cr + 1) * cwu];
        #[cfg(target_arch = "wasm32")]
        {
            ffi::subsample_444_row_simd(row0, row1, drow);
        }
        #[cfg(not(target_arch = "wasm32"))]
        for cx in 0..cwu {
            let x0 = (cx * 2).min(wu.saturating_sub(1));
            let x1 = (cx * 2 + 1).min(wu.saturating_sub(1));
            let sum = u16::from(row0[x0]) + u16::from(row0[x1]) + u16::from(row1[x0]) + u16::from(row1[x1]) + 2;
            drow[cx] = (sum >> 2) as u8;
        }
    }
    true
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum VideoCodecKind {
    H264,
    Hevc,
    Av1,
    Vp9,
    Vp8,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum NalFraming {
    AnnexB,
    LengthPrefixed(u8),
    RawPassthrough,
}

/// The byte stream MSE gets: fragmented MP4, or WebM for VP8, which browsers accept only in WebM.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MseContainer {
    Fmp4,
    /// The Matroska codec ID of the one video track.
    WebM(&'static str),
}

#[derive(Clone)]
struct MseVideoConfig {
    kind: VideoCodecKind,
    width: u32,
    height: u32,
    framing: NalFraming,
    container: MseContainer,
    // The fMP4 sample entry; unused for WebM.
    config_box_fourcc: [u8; 4],
    sample_entry_fourcc: [u8; 4],
    config_payload: Vec<u8>,
    codec_string: String,
    frame_ticks_90k: i64,
    colr_nclx: Option<(u8, u8, u8, bool)>,
    mdcv: Option<[u8; 24]>,
    clli: Option<[u8; 4]>,
    dovi_config: Option<DoviSignal>,
    pasp: Option<(u32, u32)>,
}

/// How the MSE init segment signals Dolby Vision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DoviSignal {
    /// A `dvcC`/`dvvC` box and its configuration record.
    Record([u8; 4], [u8; 24]),
    /// Profile 5 goes to MSE as plain HEVC. Browsers have no profile 5 decoder, and Chromium rejects a
    /// `dvcC` stream in an `hvc1` SourceBuffer. The page reverses the IPT-PQ-c2 reshaping from per-frame RPUs.
    P5Shader,
}

/// `colr` for profile 5 samples: BT.601 full range is a known matrix the page inverts to recover the raw
/// IPT codes. Chromium ignores matrix 0 (GBR), and BT.601 clips the fewest IPT codes of the YCbCr matrices.
const P5_CARRIER_NCLX: (u8, u8, u8, bool) = (1, 13, 6, true);

impl MseVideoConfig {
    fn is_dovi_p5(&self) -> bool {
        self.dovi_config == Some(DoviSignal::P5Shader)
    }
    /// The type the page hands `MediaSource.isTypeSupported` and `addSourceBuffer`.
    fn mime_type(&self) -> String {
        let base = match self.container {
            MseContainer::Fmp4 => "video/mp4",
            MseContainer::WebM(_) => "video/webm",
        };
        format!("{base}; codecs=\"{}\"", self.codec_string)
    }

    fn init_segment(&self) -> Vec<u8> {
        match self.container {
            MseContainer::Fmp4 => build_fmp4_init(self),
            MseContainer::WebM(codec_id) => build_webm_init(self, codec_id),
        }
    }

    fn media_segment_into(
        &self,
        seq: u32,
        gop: &[GopPacket],
        lookahead: &[GopPacket],
        clock: &mut MseClock,
        out: Vec<u8>,
    ) -> Option<(Vec<u8>, f64, f64)> {
        match self.container {
            MseContainer::Fmp4 => build_fmp4_segment_into(seq, gop, lookahead, self.frame_ticks_90k, clock, out),
            MseContainer::WebM(_) => build_webm_clusters(gop, lookahead, self.frame_ticks_90k),
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct ResolvedVideoColor {
    pub(crate) primaries: ColorPrimaries,
    pub(crate) transfer: TransferCharacteristics,
    pub(crate) matrix: MatrixCoefficients,
    pub(crate) full_range: bool,
    pub(crate) explicit_range: bool,
    pub(crate) matrix_id: u8,
    pub(crate) wide_gamut: bool,
}

impl ResolvedVideoColor {
    pub(crate) fn write_manifest_json(self, out: &mut String) {
        use std::fmt::Write;
        let primaries = match self.primaries {
            ColorPrimaries::BT2020 => "bt2020",
            ColorPrimaries::SMPTE_EG432 => "smpte432",
            ColorPrimaries::BT470_SYSTEM_BG => "bt470bg",
            ColorPrimaries::BT601_525 => "smpte170m",
            ColorPrimaries::BT709 => "bt709",
            _ if self.primaries.is_unspecified() => {
                if self.matrix_id == 1 { "smpte170m" } else { "bt709" }
            }
            _ => "other",
        };
        let _ = write!(
            out,
            r#"{{"matrix":{},"fullRange":{},"primaries":"{primaries}","wideGamut":{}}}"#,
            self.matrix_id, self.full_range, self.wide_gamut
        );
    }

    pub(crate) fn to_webcodecs_color_space(self) -> Option<String> {
        let primaries = if self.primaries.is_unspecified() {
            None
        } else {
            match self.primaries {
                ColorPrimaries::BT709 => Some("bt709"),
                ColorPrimaries::BT470_SYSTEM_BG => Some("bt470bg"),
                ColorPrimaries::BT601_525 => Some("smpte170m"),
                ColorPrimaries::BT2020 => Some("bt2020"),
                ColorPrimaries::SMPTE_EG432 => Some("smpte432"),
                _ => return None,
            }
        };
        let transfer = if self.transfer.is_unspecified() {
            None
        } else {
            match self.transfer {
                TransferCharacteristics::BT709 => Some("bt709"),
                TransferCharacteristics::BT601 => Some("smpte170m"),
                TransferCharacteristics::IEC61966_2_1 => Some("iec61966-2-1"),
                TransferCharacteristics::LINEAR => Some("linear"),
                TransferCharacteristics::SMPTE_ST2084 => Some("pq"),
                TransferCharacteristics::ARIB_STD_B67 => Some("hlg"),
                _ => return None,
            }
        };
        let matrix = if self.matrix.is_unspecified() {
            None
        } else {
            match self.matrix {
                MatrixCoefficients::IDENTITY => Some("rgb"),
                MatrixCoefficients::BT709 => Some("bt709"),
                MatrixCoefficients::BT470_SYSTEM_BG => Some("bt470bg"),
                MatrixCoefficients::BT601_525 => Some("smpte170m"),
                MatrixCoefficients::BT2020_NCL => Some("bt2020-ncl"),
                _ => return None,
            }
        };
        if primaries.is_none() && transfer.is_none() && matrix.is_none() && !self.explicit_range {
            return None;
        }
        let mut s = String::with_capacity(96);
        s.push('{');
        let mut sep = false;
        if let Some(p) = primaries {
            s.push_str(r#""primaries":""#);
            s.push_str(p);
            s.push('"');
            sep = true;
        }
        if let Some(t) = transfer {
            if sep { s.push(','); }
            s.push_str(r#""transfer":""#);
            s.push_str(t);
            s.push('"');
            sep = true;
        }
        if let Some(m) = matrix {
            if sep { s.push(','); }
            s.push_str(r#""matrix":""#);
            s.push_str(m);
            s.push('"');
            sep = true;
        }
        if self.explicit_range {
            if sep { s.push(','); }
            s.push_str(r#""fullRange":"#);
            s.push_str(if self.full_range { "true" } else { "false" });
        }
        s.push('}');
        Some(s)
    }

    #[cfg(feature = "software")]
    fn pixfmt_color_space(self) -> ColorSpace {
        match (self.matrix_id, self.full_range) {
            (2, true) => ColorSpace::Bt2020Full,
            (2, false) => ColorSpace::Bt2020Limited,
            (1, true) => ColorSpace::Bt601Full,
            (1, false) => ColorSpace::Bt601Limited,
            (_, true) => ColorSpace::Bt709Full,
            (_, false) => ColorSpace::Bt709Limited,
        }
    }

    pub(crate) fn exact_nclx(self) -> Option<(u8, u8, u8, bool)> {
        if self.primaries.is_unspecified()
            && self.transfer.is_unspecified()
            && self.matrix.is_unspecified()
            && !self.explicit_range
        {
            return None;
        }
        let p = if self.primaries.is_unspecified() { 2 } else { self.primaries.0 };
        let t = if self.transfer.is_unspecified() { 2 } else { self.transfer.0 };
        let m = if self.matrix.is_unspecified() { 2 } else { self.matrix.0 };
        Some((p, t, m, self.full_range))
    }
}

#[derive(Clone, Copy)]
struct ActiveVideoMeta {
    time_base: TimeBase,
    width: u32,
    height: u32,
    pixel_format: PixelFormat,
    frame_dur: f64,
    codec_kind: VideoCodecKind,
    h264_framing: NalFraming,
    color: ResolvedVideoColor,
}
#[derive(Clone)]
struct ActiveAudioMeta {
    time_base: TimeBase,
    params: CodecParameters,
    is_mlp_family: bool,
}

// Stride-3 startcode scanner skips non-0/1 bytes 3x faster than naive byte-by-byte Annex-B loops.
fn split_annexb_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let len = data.len();
    let mut i = 0usize;
    while i + 2 < len {
        let b2 = data[i + 2];
        if b2 > 1 {
            i += 3;
        } else if b2 == 1 && data[i] == 0 && data[i + 1] == 0 {
            starts.push(i);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::with_capacity(starts.len());
    for (idx, &s) in starts.iter().enumerate() {
        let nal_start = s + 3;
        let mut nal_end = starts.get(idx + 1).copied().unwrap_or(len);
        while nal_end > nal_start && data[nal_end - 1] == 0 {
            nal_end -= 1;
        }
        if nal_end > nal_start {
            out.push(&data[nal_start..nal_end]);
        }
    }
    out
}

fn unescape_rbsp_prefix(nal: &[u8], max_out: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(max_out.min(nal.len()));
    let mut zeros = 0usize;
    for &b in nal {
        if out.len() >= max_out {
            break;
        }
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        out.push(b);
        if b == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
    out
}

fn keep_hevc_nal(nal: &[u8]) -> bool {
    if nal.len() < 2 {
        return false;
    }
    let nal_type = (nal[0] >> 1) & 0x3F;
    let layer_id = ((nal[0] & 1) << 5) | (nal[1] >> 3);
    nal_type != 63 && (layer_id == 0 || nal_type == 62)
}

fn push_hevc_fmp4_nal(out: &mut Vec<u8>, nal: &[u8]) {
    if !keep_hevc_nal(nal) {
        return;
    }
    if ((nal[0] >> 1) & 0x3F) == 62
        && let Some(rewritten) = dovi_rpu::rewrite_p7_rpu_nal_to_p81(nal)
    {
        out.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
        out.extend_from_slice(&rewritten);
        return;
    }
    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
    out.extend_from_slice(nal);
}

// Moves 4-byte H.264, HEVC, AV1, and VP9 packet buffers straight through with zero allocations.
fn to_fmp4_sample_bytes(mut data: Vec<u8>, framing: NalFraming, kind: VideoCodecKind) -> Vec<u8> {
    match framing {
        NalFraming::RawPassthrough => data,
        NalFraming::LengthPrefixed(4) if kind == VideoCodecKind::H264 => data,
        NalFraming::LengthPrefixed(4) if kind == VideoCodecKind::Hevc => {
            // Fast zero-alloc scan: 99.9% of 4K HEVC packets (including Profile 5 / Profile 8 DoVi) keep every NAL untouched.
            let mut pos = 0usize;
            let mut all_valid = true;
            while pos + 4 <= data.len() {
                let len = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
                if len == 0 || pos + 4 + len > data.len() {
                    all_valid = pos == data.len();
                    break;
                }
                let nal = &data[pos + 4..pos + 4 + len];
                if !keep_hevc_nal(nal) || dovi_rpu::is_p7_rpu_nal_header_fast(nal) {
                    all_valid = false;
                    break;
                }
                pos += 4 + len;
            }
            if all_valid && pos == data.len() {
                return data;
            }
            // In-place compaction from `pos` onward: BL slices in `data[..pos]` (~300 KiB on 4K DoVi P7
            // STDL frames) are never reallocated or copied, and P7 RPUs are parsed/rewritten only once.
            let mut write_pos = pos;
            let mut read_pos = pos;
            while read_pos + 4 <= data.len() {
                let len = u32::from_be_bytes([
                    data[read_pos],
                    data[read_pos + 1],
                    data[read_pos + 2],
                    data[read_pos + 3],
                ]) as usize;
                if len == 0 || read_pos + 4 + len > data.len() {
                    break;
                }
                let next_read = read_pos + 4 + len;
                let nal = &data[read_pos + 4..next_read];
                if !keep_hevc_nal(nal) {
                    read_pos = next_read;
                    continue;
                }
                if ((nal[0] >> 1) & 0x3F) == 62
                    && let Some(rewritten) = dovi_rpu::rewrite_p7_rpu_nal_to_p81(nal)
                {
                    let new_total = 4 + rewritten.len();
                    if write_pos + new_total <= next_read {
                        data[write_pos..write_pos + 4]
                            .copy_from_slice(&(rewritten.len() as u32).to_be_bytes());
                        data[write_pos + 4..write_pos + new_total].copy_from_slice(&rewritten);
                        write_pos += new_total;
                        read_pos = next_read;
                        continue;
                    }
                    if next_read == data.len() {
                        data.truncate(write_pos);
                        data.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
                        data.extend_from_slice(&rewritten);
                        return data;
                    }
                    // Rare fallback: rewritten RPU grew larger than freed space and more NALs follow.
                    let mut out = Vec::with_capacity(data.len() + rewritten.len());
                    out.extend_from_slice(&data[..write_pos]);
                    out.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
                    out.extend_from_slice(&rewritten);
                    let mut rpos = next_read;
                    while rpos + 4 <= data.len() {
                        let rlen = u32::from_be_bytes([
                            data[rpos],
                            data[rpos + 1],
                            data[rpos + 2],
                            data[rpos + 3],
                        ]) as usize;
                        if rlen == 0 || rpos + 4 + rlen > data.len() {
                            break;
                        }
                        push_hevc_fmp4_nal(&mut out, &data[rpos + 4..rpos + 4 + rlen]);
                        rpos += 4 + rlen;
                    }
                    return out;
                }
                if write_pos != read_pos {
                    data.copy_within(read_pos..next_read, write_pos);
                }
                write_pos += 4 + len;
                read_pos = next_read;
            }
            data.truncate(write_pos);
            data
        }
        NalFraming::LengthPrefixed(w) => {
            let width = w as usize;
            let mut out = Vec::with_capacity(data.len() + 16);
            let mut pos = 0usize;
            while pos + width <= data.len() {
                let mut len = 0usize;
                for &b in &data[pos..pos + width] {
                    len = (len << 8) | (b as usize);
                }
                pos += width;
                if len == 0 || pos + len > data.len() {
                    break;
                }
                let nal = &data[pos..pos + len];
                pos += len;
                if kind == VideoCodecKind::Hevc {
                    push_hevc_fmp4_nal(&mut out, nal);
                } else {
                    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    out.extend_from_slice(nal);
                }
            }
            out
        }
        NalFraming::AnnexB => {
            let mut out = Vec::with_capacity(data.len() + 16);
            for nal in split_annexb_nals(&data) {
                if kind == VideoCodecKind::Hevc {
                    push_hevc_fmp4_nal(&mut out, nal);
                } else {
                    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    out.extend_from_slice(nal);
                }
            }
            out
        }
    }
}

/// What software decode does with one compressed video packet (see `sw_video_pace`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SwVideoPace {
    Decode,
    /// Skip this packet alone: no other picture references it.
    DropDisposable,
    /// Too far behind the clock: skip everything up to the next keyframe.
    SkipToKeyframe,
}

/// Degradation order for a software decoder slower than real time. Disposable
/// non-reference pictures go first, as soon as a picture is 90 ms late, so reference
/// pictures keep their decode budget. Only past 1.5 s of lag (`gop_skip_ok`) does the
/// rest of the GOP go, resuming clean at the next keyframe. A reference picture is never
/// dropped alone: every later picture of its GOP would decode against a missing frame.
/// Disposable pictures before the seek target or before `resume_floor` (open-GOP leading
/// pictures after a skip, whose references are gone) are dropped too.
/// `disposable` parses the packet only when a drop is on the table.
fn sw_video_pace(
    clock: f64,
    pts: f64,
    keyframe: bool,
    gop_skip_ok: bool,
    seek_target: Option<f64>,
    resume_floor: Option<f64>,
    disposable: impl FnOnce() -> bool,
) -> SwVideoPace {
    if keyframe {
        return SwVideoPace::Decode;
    }
    if gop_skip_ok && clock > 0.5 && pts + 1.50 < clock {
        return SwVideoPace::SkipToKeyframe;
    }
    let droppable_window = (clock > 0.25 && pts + 0.090 < clock)
        || seek_target.is_some_and(|t| pts + 0.040 < t)
        || resume_floor.is_some_and(|f| pts + 0.001 < f);
    if droppable_window && disposable() {
        SwVideoPace::DropDisposable
    } else {
        SwVideoPace::Decode
    }
}

/// Output gate after a skip resumed at the keyframe shown at `floor`: a decoded picture
/// shown before it is a leading picture that may reference frames the skip discarded,
/// so it is never shown. The first picture at or after the floor clears it (output is
/// in presentation order).
fn shown_after_resume(floor: &mut Option<f64>, pts: f64) -> bool {
    match *floor {
        Some(f) if pts + 0.001 < f => false,
        Some(_) => {
            *floor = None;
            true
        }
        None => true,
    }
}

// True when every VCL NAL in an H.264 packet has nal_ref_idc == 0 (disposable non-reference B-frame).
fn is_droppable_h264_nonref(data: &[u8], framing: NalFraming) -> bool {
    let mut saw_vcl = false;
    match framing {
        NalFraming::LengthPrefixed(w) if w >= 1 && w <= 4 => {
            let width = w as usize;
            let mut pos = 0usize;
            while pos + width < data.len() {
                let mut len = 0usize;
                for &b in &data[pos..pos + width] {
                    len = (len << 8) | (b as usize);
                }
                pos += width;
                if len == 0 || pos + len > data.len() {
                    return false;
                }
                let b0 = data[pos];
                pos += len;
                let nal_type = b0 & 0x1F;
                if (1..=5).contains(&nal_type) {
                    saw_vcl = true;
                    if nal_type == 5 || ((b0 >> 5) & 3) != 0 {
                        return false;
                    }
                }
            }
        }
        NalFraming::AnnexB => {
            for nal in split_annexb_nals(data) {
                let b0 = nal[0];
                let nal_type = b0 & 0x1F;
                if (1..=5).contains(&nal_type) {
                    saw_vcl = true;
                    if nal_type == 5 || ((b0 >> 5) & 3) != 0 {
                        return false;
                    }
                }
            }
        }
        _ => return false,
    }
    saw_vcl
}

// True when every VCL NAL in an HEVC packet is a spec-defined non-reference picture
// (even-numbered VCL NAL types 0..=14: TRAIL_N, TSA_N, STSA_N, RADL_N, RASL_N, RSV_VCL_N10..14).
fn is_droppable_hevc_nonref(data: &[u8], framing: NalFraming) -> bool {
    let mut saw_vcl = false;
    match framing {
        NalFraming::LengthPrefixed(w) if w >= 1 && w <= 4 => {
            let width = w as usize;
            let mut pos = 0usize;
            while pos + width < data.len() {
                let mut len = 0usize;
                for &b in &data[pos..pos + width] {
                    len = (len << 8) | (b as usize);
                }
                pos += width;
                if len < 2 || pos + len > data.len() {
                    return false;
                }
                let nal_type = (data[pos] >> 1) & 0x3F;
                pos += len;
                if nal_type < 32 {
                    saw_vcl = true;
                    if nal_type > 14 || (nal_type & 1) != 0 {
                        return false;
                    }
                }
            }
        }
        NalFraming::AnnexB => {
            for nal in split_annexb_nals(data) {
                if nal.len() < 2 {
                    continue;
                }
                let nal_type = (nal[0] >> 1) & 0x3F;
                if nal_type < 32 {
                    saw_vcl = true;
                    if nal_type > 14 || (nal_type & 1) != 0 {
                        return false;
                    }
                }
            }
        }
        _ => return false,
    }
    saw_vcl
}

fn read_leb128(buf: &[u8]) -> Option<(usize, usize)> {
    let mut val = 0usize;
    for (i, &b) in buf.iter().take(8).enumerate() {
        val |= ((b & 0x7F) as usize) << (i * 7);
        if (b & 0x80) == 0 {
            return Some((val, i + 1));
        }
    }
    None
}

// Extracts an AV1CodecConfigurationRecord from MP4/MKV extradata or raw in-band OBUs for hardware av01 MSE.
fn build_av1_config(stream: &StreamInfo, first_keyframe: Option<&[u8]>) -> Option<(Vec<u8>, String)> {
    let extra = &stream.params.extradata;
    let is_10bit = matches!(stream.params.pixel_format, Some(PixelFormat::Yuv420P10Le));
    if extra.len() >= 4 && (extra[0] & 0x80) != 0 && (extra[0] & 0x7F) == 1 {
        let profile = (extra[1] >> 5) & 0x07;
        let level = extra[1] & 0x1F;
        let tier = if (extra[2] & 0x80) != 0 { 'H' } else { 'M' };
        let high_bd = (extra[2] & 0x40) != 0;
        let twelve_bd = (extra[2] & 0x20) != 0;
        let bit_depth = if profile == 2 && high_bd && twelve_bd {
            12
        } else if high_bd || is_10bit {
            10
        } else {
            8
        };
        let codec_string = format!("av01.{profile}.{level:02}{tier}.{bit_depth:02}");
        return Some((extra.clone(), codec_string));
    }

    for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
        let mut pos = 0usize;
        while pos < src.len() {
            let hdr = src[pos];
            let obu_type = (hdr >> 3) & 0x0F;
            let has_ext = (hdr & 0x04) != 0;
            let has_size = (hdr & 0x02) != 0;
            let hdr_len = 1 + usize::from(has_ext);
            if pos + hdr_len > src.len() {
                break;
            }
            let (payload_len, size_bytes) = if has_size {
                let Some((sz, sb)) = read_leb128(&src[pos + hdr_len..]) else {
                    break;
                };
                (sz, sb)
            } else {
                (src.len() - (pos + hdr_len), 0)
            };
            let obu_total = hdr_len + size_bytes + payload_len;
            if pos + obu_total > src.len() {
                break;
            }
            if obu_type == 1 && payload_len >= 2 {
                let p = &src[pos + hdr_len + size_bytes..pos + obu_total];
                let profile = (p[0] >> 5) & 0x07;
                let reduced = (p[0] & 0x08) != 0;
                let level = if reduced { p[0] & 0x1F } else { ((p[0] & 0x07) << 2) | (p[1] >> 6) };
                let high_bd = is_10bit;
                let bit_depth = if high_bd { 10 } else { 8 };
                let flags = (u8::from(high_bd) << 6) | 0x0C; // 4:2:0 subsampling x=1,y=1
                let mut rec = Vec::with_capacity(4 + obu_total);
                rec.extend_from_slice(&[0x81, (profile << 5) | (level & 0x1F), flags, 0x00]);
                rec.extend_from_slice(&src[pos..pos + obu_total]);
                let codec_string = format!("av01.{profile}.{level:02}M.{bit_depth:02}");
                return Some((rec, codec_string));
            }
            pos += obu_total;
        }
    }
    None
}

// Synthesizes an ISO-BMFF vpcC v1 FullBox from VP9 keyframe header + pixel format so WebM/MKV VP9 hits hardware MSE.
fn build_vp9_config(stream: &StreamInfo, first_keyframe: Option<&[u8]>, w: u32, h: u32) -> (Vec<u8>, String) {
    let mut profile: u8 = if matches!(stream.params.pixel_format, Some(PixelFormat::Yuv420P10Le)) {
        2
    } else {
        0
    };
    let mut bit_depth: u8 = if profile >= 2 { 10 } else { 8 };
    if let Some(kf) = first_keyframe
        && kf.len() >= 5
        && (kf[0] >> 6) == 2
    {
        let p_low = (kf[0] >> 5) & 1;
        let p_high = (kf[0] >> 4) & 1;
        let parsed_prof = (p_high << 1) | p_low;
        profile = parsed_prof;
        if parsed_prof < 2 {
            bit_depth = 8;
        } else if bit_depth < 10 {
            bit_depth = 10;
        }
    }
    let pixels = (w as u64) * (h as u64);
    let level: u8 = if pixels <= 1280 * 720 {
        31
    } else if pixels <= 1920 * 1080 {
        41
    } else if pixels <= 2560 * 1440 {
        50
    } else {
        51
    };
    let color = resolve_video_color(&stream.params, first_keyframe, None, None);
    let (prim_iso, trc_iso, mat_iso, full_range) = color.exact_nclx().unwrap_or((1, 1, 1, false));
    let mut vpcc = Vec::with_capacity(12);
    vpcc.extend_from_slice(&[1, 0, 0, 0]); // FullBox version=1, flags=0
    vpcc.push(profile);
    vpcc.push(level);
    vpcc.push((bit_depth << 4) | 0x02 | u8::from(full_range));
    vpcc.extend_from_slice(&[prim_iso, trc_iso, mat_iso, 0, 0]);
    let codec_string = format!("vp09.{profile:02}.{level:02}.{bit_depth:02}");
    (vpcc, codec_string)
}

fn fill_color_from_sps(params: &CodecParameters, first_keyframe: Option<&[u8]>, sig: &mut ColorSignal) {
    let extra = &params.extradata;
    match params.codec_id.as_str() {
        "h264" => {
            let mut sps_nal: Option<&[u8]> = None;
            if extra.len() >= 8 && extra[0] == 1 && (extra[5] & 0x1F) > 0 {
                let sps_len = u16::from_be_bytes([extra[6], extra[7]]) as usize;
                if sps_len >= 2 && 8 + sps_len <= extra.len() {
                    sps_nal = Some(&extra[8..8 + sps_len]);
                }
            }
            if sps_nal.is_none() {
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() >= 2 && (nal[0] & 0x1F) == 7 {
                            sps_nal = Some(nal);
                            break;
                        }
                    }
                    if sps_nal.is_some() {
                        break;
                    }
                }
            }
            if let Some(nal) = sps_nal {
                let rbsp = unescape_rbsp_prefix(&nal[1..], 512);
                if let Ok(sps) = oxideav_h264::sps::Sps::parse(&rbsp)
                    && let Some(vst) = sps.vui.as_ref().and_then(|v| v.video_signal_type.as_ref())
                {
                    if sig.range.is_unspecified() {
                        sig.range = if vst.video_full_range_flag {
                            ColorRange::Full
                        } else {
                            ColorRange::Limited
                        };
                    }
                    if let Some(cd) = &vst.colour_description {
                        if sig.primaries.is_unspecified() && cd.colour_primaries != 0 && cd.colour_primaries != 2 {
                            sig.primaries = ColorPrimaries(cd.colour_primaries);
                        }
                        if sig.transfer.is_unspecified() && cd.transfer_characteristics != 0 && cd.transfer_characteristics != 2 {
                            sig.transfer = TransferCharacteristics(cd.transfer_characteristics);
                        }
                        if sig.matrix.is_unspecified() && cd.matrix_coefficients != 0 && cd.matrix_coefficients != 2 {
                            sig.matrix = MatrixCoefficients(cd.matrix_coefficients);
                        }
                    }
                }
            }
        }
        "h265" | "hevc" => {
            let mut sps_nal: Option<&[u8]> = None;
            if extra.len() >= 23 && extra[0] == 1 {
                let num_arrays = extra[22] as usize;
                let mut pos = 23usize;
                'outer: for _ in 0..num_arrays {
                    if pos + 3 > extra.len() {
                        break;
                    }
                    let nal_type = extra[pos] & 0x3F;
                    let count = u16::from_be_bytes([extra[pos + 1], extra[pos + 2]]) as usize;
                    pos += 3;
                    for _ in 0..count {
                        if pos + 2 > extra.len() {
                            break 'outer;
                        }
                        let nlen = u16::from_be_bytes([extra[pos], extra[pos + 1]]) as usize;
                        pos += 2;
                        if pos + nlen > extra.len() {
                            break 'outer;
                        }
                        if nal_type == 33 && nlen >= 3 && sps_nal.is_none() {
                            sps_nal = Some(&extra[pos..pos + nlen]);
                        }
                        pos += nlen;
                    }
                }
            }
            if sps_nal.is_none() {
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() >= 3 && ((nal[0] >> 1) & 0x3F) == 33 {
                            sps_nal = Some(nal);
                            break;
                        }
                    }
                    if sps_nal.is_some() {
                        break;
                    }
                }
            }
            if let Some(nal) = sps_nal {
                let rbsp = unescape_rbsp_prefix(&nal[2..], 512);
                if let Ok(sps) = oxideav_h265::sps::SeqParameterSet::parse(&rbsp)
                    && let Some(vst) = sps.vui_parameters.as_ref().and_then(|v| v.video_signal_type.as_ref())
                {
                    if sig.range.is_unspecified() {
                        sig.range = if vst.video_full_range_flag {
                            ColorRange::Full
                        } else {
                            ColorRange::Limited
                        };
                    }
                    if let Some(cd) = &vst.colour_description {
                        if sig.primaries.is_unspecified() && cd.colour_primaries != 0 && cd.colour_primaries != 2 {
                            sig.primaries = ColorPrimaries(cd.colour_primaries);
                        }
                        if sig.transfer.is_unspecified() && cd.transfer_characteristics != 0 && cd.transfer_characteristics != 2 {
                            sig.transfer = TransferCharacteristics(cd.transfer_characteristics);
                        }
                        if sig.matrix.is_unspecified() && cd.matrix_coeffs != 0 && cd.matrix_coeffs != 2 {
                            sig.matrix = MatrixCoefficients(cd.matrix_coeffs);
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn resolve_video_color(
    params: &CodecParameters,
    first_keyframe: Option<&[u8]>,
    frame_sig: Option<ColorSignal>,
    fmt: Option<PixelFormat>,
) -> ResolvedVideoColor {
    let mut sig = params.color_signal;
    if let Some(fs) = frame_sig {
        if !fs.primaries.is_unspecified() {
            sig.primaries = fs.primaries;
        }
        if !fs.transfer.is_unspecified() {
            sig.transfer = fs.transfer;
        }
        if !fs.matrix.is_unspecified() {
            sig.matrix = fs.matrix;
        }
        if !fs.range.is_unspecified() {
            sig.range = fs.range;
        }
    }
    if sig.primaries.is_unspecified()
        || sig.transfer.is_unspecified()
        || sig.matrix.is_unspecified()
        || sig.range.is_unspecified()
    {
        fill_color_from_sps(params, first_keyframe, &mut sig);
    }
    let pix = fmt.or(params.pixel_format);
    let is_yuvj = matches!(
        pix,
        Some(PixelFormat::YuvJ420P | PixelFormat::YuvJ422P | PixelFormat::YuvJ444P)
    );
    let explicit_range = is_yuvj || !sig.range.is_unspecified();
    let full_range = is_yuvj
        || sig.range == ColorRange::Full
        || (sig.range.is_unspecified() && params.resolved_color_range() == ColorRange::Full);
    let w = params.width.unwrap_or(0);
    let h = params.height.unwrap_or(0);
    let is_sd = w > 0 && h > 0 && w < 1280 && h <= 576;
    let matrix_id = if matches!(
        sig.matrix,
        MatrixCoefficients::BT2020_NCL | MatrixCoefficients::BT2020_CL
    ) || (sig.matrix.is_unspecified() && sig.primaries == ColorPrimaries::BT2020)
    {
        2u8
    } else if matches!(
        sig.matrix,
        MatrixCoefficients::BT470_SYSTEM_BG
            | MatrixCoefficients::BT601_525
            | MatrixCoefficients::SMPTE_ST240
            | MatrixCoefficients::FCC
    ) || (sig.matrix.is_unspecified()
        && (matches!(
            sig.primaries,
            ColorPrimaries::BT470_SYSTEM_BG
                | ColorPrimaries::BT601_525
                | ColorPrimaries::SMPTE_ST240
                | ColorPrimaries::BT470_SYSTEM_M
        ) || (sig.primaries.is_unspecified() && is_sd)))
    {
        1u8
    } else {
        0u8
    };
    let wide_gamut = matches!(
        sig.primaries,
        ColorPrimaries::BT2020 | ColorPrimaries::SMPTE_EG432
    );
    ResolvedVideoColor {
        primaries: sig.primaries,
        transfer: sig.transfer,
        matrix: sig.matrix,
        full_range,
        explicit_range,
        matrix_id,
        wide_gamut,
    }
}

fn hevc_codec_string_from_ptl(ptl12: &[u8]) -> String {
    let space = match (ptl12[0] >> 6) & 3 {
        1 => "A",
        2 => "B",
        3 => "C",
        _ => "",
    };
    let tier = if (ptl12[0] & 0x20) != 0 { "H" } else { "L" };
    let profile = ptl12[0] & 0x1F;
    let compat = u32::from_be_bytes([ptl12[1], ptl12[2], ptl12[3], ptl12[4]]).reverse_bits();
    let level = ptl12[11];
    let mut constraints = &ptl12[5..11];
    while let Some((&0, rest)) = constraints.split_last() {
        constraints = rest;
    }
    let mut codec_string = format!("hvc1.{space}{profile}.{compat:x}.{tier}{level}");
    for &b in constraints {
        codec_string.push_str(&format!(".{b:X}"));
    }
    codec_string
}

pub const OPT_CONTAINER_DOVI: &str = "container.dovi_record";
pub const OPT_CONTAINER_MDCV: &str = "container.hdr_mdcv";
pub const OPT_CONTAINER_CLLI: &str = "container.hdr_clli";

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

pub(crate) fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_bytes().chunks_exact(2) {
        let nib = |c: u8| match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        };
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Some(out)
}

fn nonzero_clli(bytes: &[u8]) -> Option<[u8; 4]> {
    let arr: [u8; 4] = bytes.get(..4)?.try_into().ok()?;
    (arr != [0, 0, 0, 0]).then_some(arr)
}

fn find_fourcc_box<'a>(bytes: &'a [u8], fourcc: &[u8; 4]) -> Option<&'a [u8]> {
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        if &bytes[i + 4..i + 8] == fourcc {
            let size = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
            if size >= 8 && i + size <= bytes.len() {
                return Some(&bytes[i + 8..i + size]);
            }
        }
        i += 1;
    }
    None
}

fn find_dovi_box(bytes: &[u8]) -> Option<&[u8]> {
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        if &bytes[i + 4..i + 8] == b"dvcC" || &bytes[i + 4..i + 8] == b"dvvC" {
            let size = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
            if size >= 32 && i + size <= bytes.len() {
                return Some(&bytes[i + 8..i + size]);
            } else if bytes.len() >= i + 8 + 24 {
                return Some(&bytes[i + 8..i + 8 + 24]);
            }
        }
        i += 1;
    }
    None
}

pub(crate) fn build_dovi_record(
    profile: u8,
    level: u8,
    rpu: bool,
    el: bool,
    bl: bool,
    compat_id: u8,
) -> [u8; 24] {
    let mut rec = [0u8; 24];
    rec[0] = 1;
    rec[1] = 0;
    let w: u16 = ((u16::from(profile) & 0x7F) << 9)
        | ((u16::from(level) & 0x3F) << 3)
        | (u16::from(rpu) << 2)
        | (u16::from(el) << 1)
        | u16::from(bl);
    rec[2..4].copy_from_slice(&w.to_be_bytes());
    rec[4] = (compat_id & 0x0F) << 4;
    rec
}

fn parse_dovi_record(bytes: &[u8]) -> Option<(u8, u8, u8, [u8; 24])> {
    if bytes.len() < 24 || bytes[0] != 1 {
        return None;
    }
    let w = u16::from_be_bytes([bytes[2], bytes[3]]);
    let profile = ((w >> 9) & 0x7F) as u8;
    let level = ((w >> 3) & 0x3F) as u8;
    let compat_id = (bytes[4] >> 4) & 0x0F;
    let mut record = [0u8; 24];
    record.copy_from_slice(&bytes[..24]);
    Some((profile, level, compat_id, record))
}

fn read_ebml_id(buf: &[u8]) -> Option<(u32, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 4 || buf.len() < len {
        return None;
    }
    let mut id = 0u32;
    for &b in &buf[..len] {
        id = (id << 8) | u32::from(b);
    }
    Some((id, len))
}

fn read_ebml_size(buf: &[u8]) -> Option<(usize, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 8 || buf.len() < len {
        return None;
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut sz = u64::from(b0 & mask);
    let mut all_ones = (b0 & mask) == mask;
    for &b in &buf[1..len] {
        sz = (sz << 8) | u64::from(b);
        all_ones &= b == 0xFF;
    }
    if all_ones {
        return Some((buf.len() - len, len));
    }
    Some((sz as usize, len))
}

fn read_ebml_size_known(buf: &[u8]) -> Option<(usize, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 8 || buf.len() < len {
        return None;
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut sz = u64::from(b0 & mask);
    let mut all_ones = (b0 & mask) == mask;
    for &b in &buf[1..len] {
        sz = (sz << 8) | u64::from(b);
        all_ones &= b == 0xFF;
    }
    if all_ones {
        return None;
    }
    usize::try_from(sz).ok().map(|s| (s, len))
}

/// Parses the byte offset where the EBML `Segment` (`0x18538067`) body begins from the start of
/// a Matroska/WebM stream (typically within the first 64-256 bytes). MKV `CueClusterPosition`
/// and `SeekPosition` values are relative to this exact offset.
pub(crate) fn parse_mkv_segment_data_offset(buf: &[u8]) -> Option<u64> {
    let (ebml_id, id_len) = read_ebml_id(buf)?;
    if ebml_id != 0x1A45_DFA3 {
        return None;
    }
    let (ebml_sz, sz_len) = read_ebml_size_known(&buf[id_len..])?;
    let mut pos = id_len.checked_add(sz_len)?.checked_add(ebml_sz)?;
    while pos < buf.len() {
        let (id, el_id_len) = read_ebml_id(&buf[pos..])?;
        let sz_slice = buf.get(pos + el_id_len..)?;
        let b0 = *sz_slice.first()?;
        let el_sz_len = b0.leading_zeros() as usize + 1;
        if el_sz_len > 8 || sz_slice.len() < el_sz_len {
            return None;
        }
        let body_start = pos.checked_add(el_id_len)?.checked_add(el_sz_len)?;
        if id == 0x1853_8067 {
            return Some(body_start as u64);
        }
        let (el_sz, _) = read_ebml_size_known(sz_slice)?;
        pos = body_start.checked_add(el_sz)?;
    }
    None
}

/// Scans top-level Segment elements before the first `Cluster` (`0x1F43B675`) inside `buf`,
/// returning `(first_cluster_offset, reusable_void_slot)`.
pub(crate) fn scan_mkv_pre_cluster_layout(
    buf: &[u8],
    segment_data_off: u64,
) -> (Option<u64>, Option<(u64, u64)>) {
    let Ok(mut pos) = usize::try_from(segment_data_off) else {
        return (None, None);
    };
    let mut first_cluster = None;
    let mut void_slot: Option<(u64, u64)> = None;
    while pos < buf.len() {
        let Some((id, id_len)) = read_ebml_id(&buf[pos..]) else {
            break;
        };
        if id == 0x1F43_B675 {
            first_cluster = Some(pos as u64);
            break;
        }
        let Some((sz, sz_len)) = read_ebml_size_known(&buf[pos + id_len..]) else {
            break;
        };
        let Some(total) = id_len.checked_add(sz_len).and_then(|h| h.checked_add(sz)) else {
            break;
        };
        if id == 0xEC && total >= 64 && void_slot.is_none() {
            void_slot = Some((pos as u64, total as u64));
        }
        let Some(next) = pos.checked_add(total) else {
            break;
        };
        pos = next;
    }
    (first_cluster, void_slot)
}

fn read_ebml_uint(buf: &[u8]) -> u64 {
    let mut v = 0u64;
    for &b in buf.iter().take(8) {
        v = (v << 8) | u64::from(b);
    }
    v
}

fn read_ebml_float(buf: &[u8]) -> Option<f64> {
    match buf.len() {
        4 => Some(f64::from(f32::from_be_bytes(buf.try_into().ok()?))),
        8 => Some(f64::from_be_bytes(buf.try_into().ok()?)),
        _ => None,
    }
}

/// Scans the Matroska `Tracks` header in `probe_buf` for `BlockAdditionMapping` (`dvcC`/`dvvC`)
/// and `Colour` (`MaxCLL`, `MaxFALL`, `MasteringMetadata`) and populates `params.options`.
pub(crate) fn enrich_mkv_hdr_from_probe(probe_buf: &[u8], params: &mut CodecParameters) {
    fn walk_mastering(buf: &[u8]) -> Option<[u8; 24]> {
        let mut pos = 0usize;
        let (mut rx, mut ry, mut gx, mut gy, mut bx, mut by, mut wx, mut wy, mut lmax, mut lmin) =
            (None, None, None, None, None, None, None, None, None, None);
        while pos < buf.len() {
            let (id, id_len) = read_ebml_id(&buf[pos..])?;
            let (sz, sz_len) = read_ebml_size(&buf[pos + id_len..])?;
            let hdr = id_len + sz_len;
            if pos + hdr + sz > buf.len() {
                break;
            }
            let body = &buf[pos + hdr..pos + hdr + sz];
            match id {
                0x55D1 => rx = read_ebml_float(body),
                0x55D2 => ry = read_ebml_float(body),
                0x55D3 => gx = read_ebml_float(body),
                0x55D4 => gy = read_ebml_float(body),
                0x55D5 => bx = read_ebml_float(body),
                0x55D6 => by = read_ebml_float(body),
                0x55D7 => wx = read_ebml_float(body),
                0x55D8 => wy = read_ebml_float(body),
                0x55D9 => lmax = read_ebml_float(body),
                0x55DA => lmin = read_ebml_float(body),
                _ => {}
            }
            pos += hdr + sz;
        }
        let q_c = |v: f64| -> Option<u16> {
            (v.is_finite() && (0.0..=1.0).contains(&v)).then(|| (v * 50_000.0).round().clamp(0.0, 50_000.0) as u16)
        };
        let q_l = |v: f64| -> Option<u32> {
            (v.is_finite() && v >= 0.0).then(|| (v * 10_000.0).round().clamp(0.0, u32::MAX as f64) as u32)
        };
        let coords = [
            q_c(gx?)?,
            q_c(gy?)?,
            q_c(bx?)?,
            q_c(by?)?,
            q_c(rx?)?,
            q_c(ry?)?,
            q_c(wx?)?,
            q_c(wy?)?,
        ];
        let mut out = [0u8; 24];
        for (idx, c) in coords.into_iter().enumerate() {
            out[idx * 2..idx * 2 + 2].copy_from_slice(&c.to_be_bytes());
        }
        out[16..20].copy_from_slice(&q_l(lmax?)?.to_be_bytes());
        out[20..24].copy_from_slice(&q_l(lmin?)?.to_be_bytes());
        Some(out)
    }

    fn walk_ebml(buf: &[u8], depth: u8, params: &mut CodecParameters) {
        if depth > 6 {
            return;
        }
        let mut pos = 0usize;
        while pos < buf.len() {
            let Some((id, id_len)) = read_ebml_id(&buf[pos..]) else {
                break;
            };
            let Some((sz, sz_len)) = read_ebml_size(&buf[pos + id_len..]) else {
                break;
            };
            let hdr = id_len + sz_len;
            let end = (pos + hdr).saturating_add(sz).min(buf.len());
            let body = &buf[pos + hdr..end];
            match id {
                // Segment (0x18538067), Tracks (0x1654AE6B), TrackEntry (0xAE), Video (0xE0)
                0x1853_8067 | 0x1654_AE6B | 0xAE | 0xE0 => walk_ebml(body, depth + 1, params),
                // BlockAdditionMapping (0x41E4)
                0x41E4 => {
                    let mut bpos = 0usize;
                    let mut add_type = 0u64;
                    let mut extra: Option<&[u8]> = None;
                    while bpos < body.len() {
                        let Some((bid, bl1)) = read_ebml_id(&body[bpos..]) else { break };
                        let Some((bsz, bl2)) = read_ebml_size(&body[bpos + bl1..]) else { break };
                        let bh = bl1 + bl2;
                        if bpos + bh + bsz > body.len() {
                            break;
                        }
                        let bbody = &body[bpos + bh..bpos + bh + bsz];
                        if bid == 0x41E7 {
                            add_type = read_ebml_uint(bbody);
                        } else if bid == 0x41ED {
                            extra = Some(bbody);
                        }
                        bpos += bh + bsz;
                    }
                    if (add_type == 0x6476_6343 || add_type == 0x6476_7643)
                        && let Some(rec) = extra
                        && rec.len() >= 24
                        && params.options.get(OPT_CONTAINER_DOVI).is_none()
                    {
                        params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&rec[..24]));
                    }
                }
                // Colour (0x55B0)
                0x55B0 => {
                    let mut cpos = 0usize;
                    let mut max_cll = 0u16;
                    let mut max_fall = 0u16;
                    while cpos < body.len() {
                        let Some((cid, cl1)) = read_ebml_id(&body[cpos..]) else { break };
                        let Some((csz, cl2)) = read_ebml_size(&body[cpos + cl1..]) else { break };
                        let ch = cl1 + cl2;
                        if cpos + ch + csz > body.len() {
                            break;
                        }
                        let cbody = &body[cpos + ch..cpos + ch + csz];
                        match cid {
                            0x55BC => max_cll = read_ebml_uint(cbody).min(u16::MAX as u64) as u16,
                            0x55BD => max_fall = read_ebml_uint(cbody).min(u16::MAX as u64) as u16,
                            0x55D0 if params.options.get(OPT_CONTAINER_MDCV).is_none() => {
                                if let Some(mdcv) = walk_mastering(cbody) {
                                    params.options.insert(OPT_CONTAINER_MDCV, hex_encode(&mdcv));
                                }
                            }
                            _ => {}
                        }
                        cpos += ch + csz;
                    }
                    if (max_cll > 0 || max_fall > 0) && params.options.get(OPT_CONTAINER_CLLI).is_none() {
                        let mut clli = [0u8; 4];
                        clli[0..2].copy_from_slice(&max_cll.to_be_bytes());
                        clli[2..4].copy_from_slice(&max_fall.to_be_bytes());
                        params.options.insert(OPT_CONTAINER_CLLI, hex_encode(&clli));
                    }
                }
                // Stop once Cluster (0x1F43B675) starts.
                0x1F43_B675 => break,
                _ => {}
            }
            if id == 0x1853_8067 {
                break;
            }
            pos = end;
        }
    }

    walk_ebml(probe_buf, 0, params);
}

fn parse_sei_messages(rbsp: &[u8], mut callback: impl FnMut(u32, &[u8])) {
    let mut pos = 0usize;
    while pos < rbsp.len() && rbsp[pos] != 0x80 {
        let mut payload_type = 0u32;
        while pos < rbsp.len() && rbsp[pos] == 0xFF {
            payload_type = payload_type.saturating_add(255);
            pos += 1;
        }
        if pos >= rbsp.len() {
            break;
        }
        payload_type = payload_type.saturating_add(u32::from(rbsp[pos]));
        pos += 1;
        let mut payload_size = 0usize;
        while pos < rbsp.len() && rbsp[pos] == 0xFF {
            payload_size = payload_size.saturating_add(255);
            pos += 1;
        }
        if pos >= rbsp.len() {
            break;
        }
        payload_size = payload_size.saturating_add(rbsp[pos] as usize);
        pos += 1;
        if pos + payload_size > rbsp.len() {
            break;
        }
        callback(payload_type, &rbsp[pos..pos + payload_size]);
        pos += payload_size;
    }
}

fn iter_framed_nals<'a>(data: &'a [u8], framing: NalFraming) -> Vec<&'a [u8]> {
    match framing {
        NalFraming::AnnexB => split_annexb_nals(data),
        NalFraming::LengthPrefixed(sz) => {
            let s = sz as usize;
            let mut out = Vec::new();
            if s == 0 {
                return out;
            }
            let mut pos = 0usize;
            while pos + s <= data.len() {
                let mut nlen = 0usize;
                for &b in &data[pos..pos + s] {
                    nlen = (nlen << 8) | (b as usize);
                }
                pos += s;
                if pos + nlen > data.len() {
                    break;
                }
                if nlen > 0 {
                    out.push(&data[pos..pos + nlen]);
                }
                pos += nlen;
            }
            out
        }
        NalFraming::RawPassthrough => Vec::new(),
    }
}

fn parse_hevc_rpu_profile(nals: &[&[u8]]) -> Option<u8> {
    let nal = nals
        .iter()
        .find(|nal| nal.len() >= 8 && ((nal[0] >> 1) & 0x3F) == 62)?;
    let mut rbsp = unescape_rbsp_prefix(&nal[2..], nal.len());
    while rbsp.last() == Some(&0) {
        rbsp.pop();
    }
    if rbsp.len() < 6 || rbsp[0] != 0x19 || *rbsp.last()? != 0x80 {
        return None;
    }
    let data = &rbsp[1..];
    let mut bit_pos = 0usize;
    let mut read_bits = |count: usize| -> Option<u32> {
        if bit_pos + count > data.len() * 8 {
            return None;
        }
        let mut v = 0u32;
        for _ in 0..count {
            let b = (data[bit_pos / 8] >> (7 - (bit_pos % 8))) & 1;
            v = (v << 1) | u32::from(b);
            bit_pos += 1;
        }
        Some(v)
    };
    let read_ue = |read_bits: &mut dyn FnMut(usize) -> Option<u32>| -> Option<u32> {
        let mut lz = 0usize;
        while read_bits(1)? == 0 {
            lz += 1;
            if lz > 31 {
                return None;
            }
        }
        if lz == 0 {
            Some(0)
        } else {
            Some((1u32 << lz) - 1 + read_bits(lz)?)
        }
    };
    if read_bits(6)? != 2 {
        return None;
    }
    let rpu_format = read_bits(11)?;
    let vdr_rpu_profile = read_bits(4)?;
    let _vdr_rpu_level = read_bits(4)?;
    if read_bits(1)? == 0 {
        return None;
    }
    let _chroma = read_bits(1)?;
    let coef_data_type = read_bits(2)?;
    if coef_data_type == 0 {
        read_ue(&mut read_bits)?;
    }
    let _norm = read_bits(2)?;
    let bl_full = read_bits(1)? != 0;
    if vdr_rpu_profile == 0 && bl_full {
        Some(5)
    } else if vdr_rpu_profile == 1 {
        if (rpu_format & 0x700) == 0 {
            let _bl = read_ue(&mut read_bits)?;
            let _el = read_ue(&mut read_bits)?;
            let _vdr = read_ue(&mut read_bits)?;
            let _srf = read_bits(9)?;
            let disable_residual = read_bits(1)? != 0;
            Some(if !disable_residual { 7 } else { 8 })
        } else {
            Some(8)
        }
    } else {
        None
    }
}

fn av1_mdcv_to_mp4(av1: [u8; 24]) -> [u8; 24] {
    let u16_at = |i: usize| u64::from(u16::from_be_bytes([av1[i], av1[i + 1]]));
    let u32_at = |i: usize| u64::from(u32::from_be_bytes([av1[i], av1[i + 1], av1[i + 2], av1[i + 3]]));
    let chroma = |v: u64| u16::try_from((v * 50_000 + 32_768) / 65_536).unwrap_or(u16::MAX);
    let luminance = |v: u64, scale: u64| u32::try_from((v * 10_000 + scale / 2) / scale).unwrap_or(u32::MAX);
    let mut out = [0u8; 24];
    for (slot, primary) in [1, 2, 0].into_iter().enumerate() {
        out[4 * slot..4 * slot + 2].copy_from_slice(&chroma(u16_at(4 * primary)).to_be_bytes());
        out[4 * slot + 2..4 * slot + 4].copy_from_slice(&chroma(u16_at(4 * primary + 2)).to_be_bytes());
    }
    out[12..14].copy_from_slice(&chroma(u16_at(12)).to_be_bytes());
    out[14..16].copy_from_slice(&chroma(u16_at(14)).to_be_bytes());
    out[16..20].copy_from_slice(&luminance(u32_at(16), 256).to_be_bytes());
    out[20..24].copy_from_slice(&luminance(u32_at(20), 16_384).to_be_bytes());
    out
}

fn extract_av1_hdr_obus(data: &[u8], mdcv: &mut Option<[u8; 24]>, clli: &mut Option<[u8; 4]>) {
    let mut pos = 0usize;
    while pos < data.len() {
        let hdr = data[pos];
        let obu_type = (hdr >> 3) & 0x0F;
        let has_ext = (hdr & 0x04) != 0;
        let has_size = (hdr & 0x02) != 0;
        let hdr_len = 1 + usize::from(has_ext);
        if pos + hdr_len > data.len() {
            break;
        }
        let (payload_len, size_bytes) = if has_size {
            let Some((sz, sb)) = read_leb128(&data[pos + hdr_len..]) else {
                break;
            };
            (sz, sb)
        } else {
            (data.len() - (pos + hdr_len), 0)
        };
        let obu_total = hdr_len + size_bytes + payload_len;
        if pos + obu_total > data.len() {
            break;
        }
        if obu_type == 5 && payload_len >= 2 {
            let obu_payload = &data[pos + hdr_len + size_bytes..pos + obu_total];
            if let Some((meta_type, m_sb)) = read_leb128(obu_payload) {
                let body = &obu_payload[m_sb..];
                match meta_type {
                    1 if body.len() >= 4 && clli.is_none() => *clli = nonzero_clli(&body[..4]),
                    2 if body.len() >= 24 && mdcv.is_none() => {
                        *mdcv = body[..24].try_into().ok().map(av1_mdcv_to_mp4);
                    }
                    _ => {}
                }
            }
        }
        pos += obu_total;
    }
}

fn extract_hdr_and_dovi_boxes(
    params: &CodecParameters,
    first_keyframe: Option<&[u8]>,
    framing: NalFraming,
    extra_sei_nals: &[Vec<u8>],
    colr_nclx: &mut Option<(u8, u8, u8, bool)>,
    native_dovi_p5: bool,
) -> (Option<[u8; 24]>, Option<[u8; 4]>, Option<DoviSignal>) {
    let mut mdcv: Option<[u8; 24]> = None;
    let mut clli: Option<[u8; 4]> = None;
    let extra = &params.extradata;
    let codec_id = params.codec_id.as_str();

    match codec_id {
        "h264" | "h265" | "hevc" => {
            let hdr_bytes = if codec_id == "h264" { 1usize } else { 2usize };
            let sei_type = if codec_id == "h264" { 6u8 } else { 39u8 };
            let mut scan_sei = |nal: &[u8]| {
                if nal.len() > hdr_bytes {
                    let rbsp = unescape_rbsp_prefix(&nal[hdr_bytes..], nal.len());
                    parse_sei_messages(&rbsp, |ptype, payload| {
                        if ptype == 137 && payload.len() == 24 && mdcv.is_none() {
                            mdcv = payload.try_into().ok();
                        } else if ptype == 144 && payload.len() == 4 && clli.is_none() {
                            clli = nonzero_clli(payload);
                        }
                    });
                }
            };
            for nal in extra_sei_nals {
                scan_sei(nal);
            }
            if matches!(framing, NalFraming::AnnexB) {
                for nal in split_annexb_nals(extra) {
                    let nt = if codec_id == "h264" { nal[0] & 0x1F } else if nal.len() >= 2 { (nal[0] >> 1) & 0x3F } else { 0 };
                    if nt == sei_type {
                        scan_sei(nal);
                    }
                }
            }
            if let Some(kf) = first_keyframe {
                for nal in iter_framed_nals(kf, framing) {
                    let nt = if codec_id == "h264" { nal[0] & 0x1F } else if nal.len() >= 2 { (nal[0] >> 1) & 0x3F } else { 0 };
                    if nt == sei_type {
                        scan_sei(nal);
                    }
                }
            }
        }
        "av1" => {
            if extra.len() > 4 && (extra[0] & 0x80) != 0 && (extra[0] & 0x7F) == 1 {
                extract_av1_hdr_obus(&extra[4..], &mut mdcv, &mut clli);
            } else {
                extract_av1_hdr_obus(extra, &mut mdcv, &mut clli);
            }
            if let Some(kf) = first_keyframe {
                extract_av1_hdr_obus(kf, &mut mdcv, &mut clli);
            }
        }
        _ => {}
    }

    if mdcv.is_none() {
        mdcv = params
            .options
            .get(OPT_CONTAINER_MDCV)
            .and_then(|h| hex_decode(h))
            .and_then(|b| b.try_into().ok())
            .or_else(|| find_fourcc_box(extra, b"mdcv").and_then(|b| b.get(..24)?.try_into().ok()));
    }
    if clli.is_none() {
        clli = params
            .options
            .get(OPT_CONTAINER_CLLI)
            .and_then(|h| hex_decode(h))
            .and_then(|b| nonzero_clli(&b))
            .or_else(|| find_fourcc_box(extra, b"clli").and_then(nonzero_clli));
    }

    let mut dovi_config = None;
    if matches!(codec_id, "h265" | "hevc" | "av1") {
        let raw_dovi = find_dovi_box(extra)
            .map(|b| b.to_vec())
            .or_else(|| params.options.get(OPT_CONTAINER_DOVI).and_then(|h| hex_decode(h)));
        let parsed = raw_dovi.as_deref().and_then(parse_dovi_record);
        let rpu_profile = if matches!(codec_id, "h265" | "hevc") {
            first_keyframe
                .map(|kf| iter_framed_nals(kf, framing))
                .and_then(|nals| parse_hevc_rpu_profile(&nals))
        } else {
            None
        };
        let trc = colr_nclx.map(|(_, t, _, _)| t).unwrap_or(0);
        let resolved = match parsed {
            Some((profile, level, compat_id, record)) => {
                let lvl = if level > 0 { level } else { 6 };
                if profile == 7 {
                    Some((8u8, build_dovi_record(8, lvl, true, false, true, 1), 1u8))
                } else {
                    Some((profile, record, compat_id))
                }
            }
            None => match rpu_profile {
                Some(5) => Some((5, build_dovi_record(5, 6, true, false, true, 0), 0)),
                Some(7 | 8) if trc == 18 => Some((8, build_dovi_record(8, 6, true, false, true, 4), 4)),
                Some(7 | 8) => Some((8, build_dovi_record(8, 6, true, false, true, 1), 1)),
                _ => None,
            },
        };
        if let Some((profile, record, compat_id)) = resolved {
            // A browser with a profile 5 decoder (Safari on Apple hardware) gets the native `dvcC` signaling.
            if profile == 5 && !native_dovi_p5 && matches!(codec_id, "h265" | "hevc") {
                *colr_nclx = Some(P5_CARRIER_NCLX);
                dovi_config = Some(DoviSignal::P5Shader);
            } else {
                if profile == 5 || compat_id == 1 {
                    let full = colr_nclx.is_some_and(|(_, _, _, f)| f);
                    *colr_nclx = Some((9, 16, 9, full));
                } else if compat_id == 4 {
                    let full = colr_nclx.is_some_and(|(_, _, _, f)| f);
                    *colr_nclx = Some((9, 18, 9, full));
                }
                let fourcc = if profile > 7 { *b"dvvC" } else { *b"dvcC" };
                dovi_config = Some(DoviSignal::Record(fourcc, record));
            }
        }
    }

    (mdcv, clli, dovi_config)
}

fn probe_mse_video(stream: &StreamInfo, first_keyframe: Option<&[u8]>, native_dovi_p5: bool) -> Option<MseVideoConfig> {
    let params = &stream.params;
    let w = params.width.unwrap_or(0);
    let h = params.height.unwrap_or(0);
    if w == 0 || h == 0 {
        return None;
    }
    let fps = params
        .frame_rate
        .map(|r| if r.den > 0 { r.num as f64 / r.den as f64 } else { 0.0 })
        .filter(|&f| f > 1.0 && f < 240.0)
        .unwrap_or(24.0);
    let frame_ticks_90k = ((VIDEO_TIMESCALE as f64) / fps).round().max(1.0) as i64;
    let extra = &params.extradata;
    let mut colr_nclx = resolve_video_color(params, first_keyframe, None, None).exact_nclx();
    let pasp = find_fourcc_box(extra, b"pasp").and_then(|b| {
        let hs = u32::from_be_bytes(b.get(0..4)?.try_into().ok()?);
        let vs = u32::from_be_bytes(b.get(4..8)?.try_into().ok()?);
        (hs > 0 && vs > 0 && hs != vs).then_some((hs, vs))
    });

    match params.codec_id.as_str() {
        "h264" => {
            if extra.len() >= 7 && extra[0] == 1 {
                let len_size = (extra[4] & 3) + 1;
                let framing = NalFraming::LengthPrefixed(len_size);
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let mut rec = extra.clone();
                rec[4] |= 0x03;
                let codec_string = format!("avc1.{:02x}{:02x}{:02x}", extra[1], extra[2], extra[3]);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::H264,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"avcC",
                    sample_entry_fourcc: *b"avc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            } else {
                let mut sps: Option<Vec<u8>> = None;
                let mut pps: Option<Vec<u8>> = None;
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        match nal[0] & 0x1F {
                            7 if nal.len() >= 4 && sps.is_none() => sps = Some(nal.to_vec()),
                            8 if pps.is_none() => pps = Some(nal.to_vec()),
                            _ => {}
                        }
                    }
                }
                let (sps, pps) = (sps?, pps?);
                let framing = NalFraming::AnnexB;
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let codec_string = format!("avc1.{:02x}{:02x}{:02x}", sps[1], sps[2], sps[3]);
                let mut rec = Vec::with_capacity(11 + sps.len() + pps.len());
                rec.extend_from_slice(&[1, sps[1], sps[2], sps[3], 0xFF, 0xE1]);
                rec.extend_from_slice(&(sps.len() as u16).to_be_bytes());
                rec.extend_from_slice(&sps);
                rec.push(1);
                rec.extend_from_slice(&(pps.len() as u16).to_be_bytes());
                rec.extend_from_slice(&pps);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::H264,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"avcC",
                    sample_entry_fourcc: *b"avc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            }
        }
        "h265" | "hevc" => {
            if extra.len() >= 23 && extra[0] == 1 {
                let len_size = (extra[21] & 3) + 1;
                let framing = NalFraming::LengthPrefixed(len_size);
                let mut header_22 = extra[0..22].to_vec();
                header_22[21] |= 0x03;
                // Strip SEI (39/40) and Dolby Vision RPU/EL arrays from hvcC so VideoToolbox accepts 4K UHD remuxes,
                // while capturing Prefix SEI (39) to populate the sample entry's `mdcv` and `clli` boxes.
                let num_arrays = extra[22] as usize;
                let mut pos = 23usize;
                let mut kept_arrays: Vec<(u8, Vec<Vec<u8>>)> = Vec::new();
                let mut extra_sei_nals: Vec<Vec<u8>> = Vec::new();
                for _ in 0..num_arrays {
                    if pos + 3 > extra.len() {
                        break;
                    }
                    let nal_type = extra[pos] & 0x3F;
                    let count = u16::from_be_bytes([extra[pos + 1], extra[pos + 2]]) as usize;
                    pos += 3;
                    let mut nals = Vec::new();
                    for _ in 0..count {
                        if pos + 2 > extra.len() {
                            break;
                        }
                        let nlen = u16::from_be_bytes([extra[pos], extra[pos + 1]]) as usize;
                        pos += 2;
                        if pos + nlen > extra.len() {
                            break;
                        }
                        if matches!(nal_type, 32..=34) {
                            nals.push(extra[pos..pos + nlen].to_vec());
                        } else if nal_type == 39 {
                            extra_sei_nals.push(extra[pos..pos + nlen].to_vec());
                        }
                        pos += nlen;
                    }
                    if !nals.is_empty() {
                        kept_arrays.push((nal_type, nals));
                    }
                }
                let (mdcv, clli, dovi_config) = extract_hdr_and_dovi_boxes(
                    params,
                    first_keyframe,
                    framing,
                    &extra_sei_nals,
                    &mut colr_nclx,
                    native_dovi_p5,
                );
                let mut rec = Vec::with_capacity(23 + 256);
                rec.extend_from_slice(&header_22);
                rec.push(kept_arrays.len() as u8);
                for (nal_type, nals) in &kept_arrays {
                    rec.push(0x80 | nal_type);
                    rec.extend_from_slice(&(nals.len() as u16).to_be_bytes());
                    for nal in nals {
                        rec.extend_from_slice(&(nal.len() as u16).to_be_bytes());
                        rec.extend_from_slice(nal);
                    }
                }
                let codec_string = hevc_codec_string_from_ptl(&extra[1..13]);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::Hevc,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"hvcC",
                    sample_entry_fourcc: *b"hvc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            } else {
                // Annex-B HEVC (e.g. MPEG-TS): extract VPS (32), SPS (33), PPS (34) and synthesize hvcC.
                let mut vps: Option<Vec<u8>> = None;
                let mut sps: Option<Vec<u8>> = None;
                let mut pps: Option<Vec<u8>> = None;
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() < 2 {
                            continue;
                        }
                        match (nal[0] >> 1) & 0x3F {
                            32 if vps.is_none() => vps = Some(nal.to_vec()),
                            33 if sps.is_none() => sps = Some(nal.to_vec()),
                            34 if pps.is_none() => pps = Some(nal.to_vec()),
                            _ => {}
                        }
                    }
                }
                let (vps, sps, pps) = (vps?, sps?, pps?);
                let framing = NalFraming::AnnexB;
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let sps_rbsp = unescape_rbsp_prefix(&sps, 20);
                if sps_rbsp.len() < 15 {
                    return None;
                }
                let ptl12 = &sps_rbsp[3..15];
                let codec_string = hevc_codec_string_from_ptl(ptl12);
                let is_10bit = matches!(params.pixel_format, Some(PixelFormat::Yuv420P10Le));
                let bd_minus8 = if is_10bit { 2u8 } else { 0u8 };
                let mut rec = Vec::with_capacity(23 + vps.len() + sps.len() + pps.len() + 24);
                rec.push(1);
                rec.extend_from_slice(ptl12);
                rec.extend_from_slice(&[0xF0, 0x00, 0xFC, 0xFD, 0xF8 | bd_minus8, 0xF8 | bd_minus8, 0x00, 0x00, 0x03, 0x03]);
                for (nal_type, nal) in [(32u8, &vps), (33u8, &sps), (34u8, &pps)] {
                    rec.push(0x80 | nal_type);
                    rec.extend_from_slice(&1u16.to_be_bytes());
                    rec.extend_from_slice(&(nal.len() as u16).to_be_bytes());
                    rec.extend_from_slice(nal);
                }
                Some(MseVideoConfig {
                    kind: VideoCodecKind::Hevc,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"hvcC",
                    sample_entry_fourcc: *b"hvc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            }
        }
        "av1" => {
            let (av1c, codec_string) = build_av1_config(stream, first_keyframe)?;
            let (mdcv, clli, dovi_config) = extract_hdr_and_dovi_boxes(
                params,
                first_keyframe,
                NalFraming::RawPassthrough,
                &[],
                &mut colr_nclx,
                native_dovi_p5,
            );
            Some(MseVideoConfig {
                kind: VideoCodecKind::Av1,
                width: w,
                height: h,
                framing: NalFraming::RawPassthrough,
                container: MseContainer::Fmp4,
                config_box_fourcc: *b"av1C",
                sample_entry_fourcc: *b"av01",
                config_payload: av1c,
                codec_string,
                frame_ticks_90k,
                colr_nclx,
                mdcv,
                clli,
                dovi_config,
                pasp,
            })
        }
        "vp9" => {
            if extra.is_empty() && first_keyframe.is_none() {
                return None;
            }
            let (vpcc, codec_string) = build_vp9_config(stream, first_keyframe, w, h);
            let (mdcv, clli, _) = extract_hdr_and_dovi_boxes(
                params,
                first_keyframe,
                NalFraming::RawPassthrough,
                &[],
                &mut colr_nclx,
                native_dovi_p5,
            );
            Some(MseVideoConfig {
                kind: VideoCodecKind::Vp9,
                width: w,
                height: h,
                framing: NalFraming::RawPassthrough,
                container: MseContainer::Fmp4,
                config_box_fourcc: *b"vpcC",
                sample_entry_fourcc: *b"vp09",
                config_payload: vpcc,
                codec_string,
                frame_ticks_90k,
                colr_nclx,
                mdcv,
                clli,
                dovi_config: None,
                pasp,
            })
        }
        // Browsers take VP8 through MSE only in WebM (Chromium refuses `vp08` in MP4), and the
        // page needs no secure context for MSE, unlike WebCodecs.
        "vp8" => Some(MseVideoConfig {
            kind: VideoCodecKind::Vp8,
            width: w,
            height: h,
            framing: NalFraming::RawPassthrough,
            container: MseContainer::WebM("V_VP8"),
            config_box_fourcc: [0; 4],
            sample_entry_fourcc: [0; 4],
            config_payload: Vec::new(),
            codec_string: "vp8".to_string(),
            frame_ticks_90k,
            colr_nclx: None,
            mdcv: None,
            clli: None,
            dovi_config: None,
            pasp: None,
        }),
        _ => None,
    }
}

fn wrap_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let size = (8 + payload.len()) as u32;
    let mut out = Vec::with_capacity(size as usize);
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(fourcc);
    out.extend_from_slice(payload);
    out
}

fn build_fmp4_init(cfg: &MseVideoConfig) -> Vec<u8> {
    let mut ftyp_body = Vec::with_capacity(24);
    ftyp_body.extend_from_slice(b"iso6");
    ftyp_body.extend_from_slice(&1u32.to_be_bytes());
    ftyp_body.extend_from_slice(b"iso6cmfciso5mp41");
    let ftyp = wrap_box(b"ftyp", &ftyp_body);

    let mut mvhd = Vec::with_capacity(96);
    mvhd.extend_from_slice(&[0u8; 12]);
    mvhd.extend_from_slice(&1000u32.to_be_bytes());
    mvhd.extend_from_slice(&0u32.to_be_bytes());
    mvhd.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    mvhd.extend_from_slice(&0x0100u16.to_be_bytes());
    mvhd.extend_from_slice(&[0u8; 10]);
    for m in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        mvhd.extend_from_slice(&m.to_be_bytes());
    }
    mvhd.extend_from_slice(&[0u8; 24]);
    mvhd.extend_from_slice(&2u32.to_be_bytes());

    let mut tkhd = Vec::with_capacity(84);
    tkhd.extend_from_slice(&[0, 0, 0, 3]);
    tkhd.extend_from_slice(&[0u8; 8]);
    tkhd.extend_from_slice(&1u32.to_be_bytes());
    tkhd.extend_from_slice(&[0u8; 24]);
    for m in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        tkhd.extend_from_slice(&m.to_be_bytes());
    }
    tkhd.extend_from_slice(&(cfg.width << 16).to_be_bytes());
    tkhd.extend_from_slice(&(cfg.height << 16).to_be_bytes());

    let mut vse = Vec::with_capacity(86 + cfg.config_payload.len());
    vse.extend_from_slice(&[0u8; 6]);
    vse.extend_from_slice(&1u16.to_be_bytes());
    vse.extend_from_slice(&[0u8; 16]);
    vse.extend_from_slice(&(cfg.width as u16).to_be_bytes());
    vse.extend_from_slice(&(cfg.height as u16).to_be_bytes());
    vse.extend_from_slice(&0x0048_0000u32.to_be_bytes());
    vse.extend_from_slice(&0x0048_0000u32.to_be_bytes());
    vse.extend_from_slice(&0u32.to_be_bytes());
    vse.extend_from_slice(&1u16.to_be_bytes());
    vse.extend_from_slice(&[0u8; 32]);
    vse.extend_from_slice(&0x0018u16.to_be_bytes());
    vse.extend_from_slice(&0xFFFFu16.to_be_bytes());
    vse.extend_from_slice(&wrap_box(&cfg.config_box_fourcc, &cfg.config_payload));
    if let Some(DoviSignal::Record(dovi_fourcc, dovi_rec)) = &cfg.dovi_config {
        vse.extend_from_slice(&wrap_box(dovi_fourcc, dovi_rec));
    }
    if let Some((prim, trc, mat, full)) = cfg.colr_nclx {
        let mut colr = Vec::with_capacity(11);
        colr.extend_from_slice(b"nclx");
        colr.extend_from_slice(&u16::from(prim).to_be_bytes());
        colr.extend_from_slice(&u16::from(trc).to_be_bytes());
        colr.extend_from_slice(&u16::from(mat).to_be_bytes());
        colr.push(if full { 0x80 } else { 0x00 });
        vse.extend_from_slice(&wrap_box(b"colr", &colr));
    }
    if let Some(mdcv) = &cfg.mdcv {
        vse.extend_from_slice(&wrap_box(b"mdcv", mdcv));
    }
    if let Some(clli) = &cfg.clli {
        vse.extend_from_slice(&wrap_box(b"clli", clli));
    }
    if let Some((sar_w, sar_h)) = cfg.pasp {
        let mut pasp_body = [0u8; 8];
        pasp_body[0..4].copy_from_slice(&sar_w.to_be_bytes());
        pasp_body[4..8].copy_from_slice(&sar_h.to_be_bytes());
        vse.extend_from_slice(&wrap_box(b"pasp", &pasp_body));
    }
    let sample_entry = wrap_box(&cfg.sample_entry_fourcc, &vse);

    let mut stsd_body = Vec::with_capacity(8 + sample_entry.len());
    stsd_body.extend_from_slice(&[0, 0, 0, 0]);
    stsd_body.extend_from_slice(&1u32.to_be_bytes());
    stsd_body.extend_from_slice(&sample_entry);
    let mut stbl_body = Vec::new();
    stbl_body.extend_from_slice(&wrap_box(b"stsd", &stsd_body));
    stbl_body.extend_from_slice(&wrap_box(b"stts", &[0u8; 8]));
    stbl_body.extend_from_slice(&wrap_box(b"stsc", &[0u8; 8]));
    stbl_body.extend_from_slice(&wrap_box(b"stsz", &[0u8; 12]));
    stbl_body.extend_from_slice(&wrap_box(b"stco", &[0u8; 8]));

    let url_box = wrap_box(b"url ", &[0, 0, 0, 1]);
    let mut dref_body = vec![0, 0, 0, 0, 0, 0, 0, 1];
    dref_body.extend_from_slice(&url_box);
    let mut minf_body = Vec::new();
    minf_body.extend_from_slice(&wrap_box(b"vmhd", &[0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]));
    minf_body.extend_from_slice(&wrap_box(b"dinf", &wrap_box(b"dref", &dref_body)));
    minf_body.extend_from_slice(&wrap_box(b"stbl", &stbl_body));

    let mut mdhd = Vec::with_capacity(24);
    mdhd.extend_from_slice(&[0u8; 12]);
    mdhd.extend_from_slice(&VIDEO_TIMESCALE.to_be_bytes());
    mdhd.extend_from_slice(&0u32.to_be_bytes());
    mdhd.extend_from_slice(&21956u16.to_be_bytes());
    mdhd.extend_from_slice(&0u16.to_be_bytes());

    let mut hdlr = Vec::with_capacity(37);
    hdlr.extend_from_slice(&[0u8; 8]);
    hdlr.extend_from_slice(b"vide");
    hdlr.extend_from_slice(&[0u8; 12]);
    hdlr.extend_from_slice(b"VideoHandler\0");

    let mut mdia_body = Vec::new();
    mdia_body.extend_from_slice(&wrap_box(b"mdhd", &mdhd));
    mdia_body.extend_from_slice(&wrap_box(b"hdlr", &hdlr));
    mdia_body.extend_from_slice(&wrap_box(b"minf", &minf_body));

    let mut trak_body = Vec::new();
    trak_body.extend_from_slice(&wrap_box(b"tkhd", &tkhd));
    trak_body.extend_from_slice(&wrap_box(b"mdia", &mdia_body));

    let mut trex = Vec::with_capacity(24);
    trex.extend_from_slice(&[0, 0, 0, 0]);
    trex.extend_from_slice(&1u32.to_be_bytes());
    trex.extend_from_slice(&1u32.to_be_bytes());
    trex.extend_from_slice(&[0u8; 12]);

    let mut moov_body = Vec::new();
    moov_body.extend_from_slice(&wrap_box(b"mvhd", &mvhd));
    moov_body.extend_from_slice(&wrap_box(b"trak", &trak_body));
    moov_body.extend_from_slice(&wrap_box(b"mvex", &wrap_box(b"trex", &trex)));

    let moov = wrap_box(b"moov", &moov_body);
    let mut init = Vec::with_capacity(ftyp.len() + moov.len());
    init.extend_from_slice(&ftyp);
    init.extend_from_slice(&moov);
    init
}

struct GopPacket {
    pts_90k: i64,
    sync: bool,
    data_4byte: Vec<u8>,
}

/// Where the next fMP4 video segment starts, in 90 kHz ticks.
///
/// A picture must be decoded before it is shown, so every sample's decode time stays at or
/// below its presentation time. A browser handed a sample with a later decode time (a negative
/// composition offset) removes buffered pictures around it as overlaps, which splits the
/// buffered range and freezes the picture at the gap.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct MseClock {
    /// The lowest presentation time the next segment may start at.
    pts: i64,
    /// The lowest decode time the next sample may take: one tick after the last one.
    dts: i64,
    /// How far decode times run behind the presentation-ordered slots; it only grows, so decode
    /// times never step back.
    lead: i64,
}

impl MseClock {
    /// The clock of a stream whose first keyframe shows at `pts_90k`.
    fn starting_at(pts_90k: i64) -> Self {
        Self { pts: pts_90k, dts: 0, lead: 0 }
    }
}

/// The first HEVC `NAL_UNSPEC62` (Dolby Vision RPU) in a 4-byte length-prefixed sample.
fn find_hevc_rpu_nal(sample: &[u8]) -> Option<&[u8]> {
    let mut pos = 0usize;
    while pos + 4 <= sample.len() {
        let len = u32::from_be_bytes(sample[pos..pos + 4].try_into().ok()?) as usize;
        let nal = sample.get(pos + 4..pos + 4 + len)?;
        if nal.len() >= 2 && ((nal[0] >> 1) & 0x3F) == 62 {
            return Some(nal);
        }
        pos += 4 + len;
    }
    None
}

/// Packs the profile 5 parameters of `chunk` (decode order) as little-endian `f64`:
/// `[n_sets, n_frames, n_sets × P5_PARAMS_LEN params, n_frames × (pts_secs, set_index)]`.
/// Frames that share parameters share one set, so a scene costs one set per segment.
fn dovi_p5_params_bytes(tracker: &mut dovi_p5::P5Tracker, chunk: &[GopPacket]) -> Option<Vec<u8>> {
    let mut sets: Vec<Vec<f32>> = Vec::new();
    let mut frames: Vec<(f64, usize)> = Vec::with_capacity(chunk.len());
    for pkt in chunk {
        let Some(params) = find_hevc_rpu_nal(&pkt.data_4byte).and_then(|nal| tracker.frame_params(nal)) else {
            continue;
        };
        let idx = match sets.iter().position(|s| *s == params) {
            Some(i) => i,
            None => {
                sets.push(params);
                sets.len() - 1
            }
        };
        frames.push((pkt.pts_90k as f64 / f64::from(VIDEO_TIMESCALE), idx));
    }
    if frames.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(8 * (2 + sets.len() * dovi_p5::P5_PARAMS_LEN + frames.len() * 2));
    out.extend_from_slice(&(sets.len() as f64).to_le_bytes());
    out.extend_from_slice(&(frames.len() as f64).to_le_bytes());
    for v in sets.iter().flatten() {
        out.extend_from_slice(&f64::from(*v).to_le_bytes());
    }
    for (pts, idx) in frames {
        out.extend_from_slice(&pts.to_le_bytes());
        out.extend_from_slice(&(idx as f64).to_le_bytes());
    }
    Some(out)
}

/// Segment emit `(min_emit, lookahead)` frame counts per MSE sequence number.
/// `mse_seq == 0` emits after just 2 frames + `sps_reorder.max(2)` lookahead (~66-83 ms at
/// 24-30 fps, clearing `minMsePrimeLeadSec = 0.04` and `HAVE_FUTURE_DATA` on the first append
/// while halving startup/post-seek byte latency). Subsequent segments ramp geometrically up to
/// 12 frames (~0.50 s) so heavy 60-90 Mbps 4K streams never hit a 24-frame (~10 MiB) cliff at
/// `mse_seq == 4`.
fn mse_segment_window(mse_seq: u32, sps_reorder: usize) -> (usize, usize) {
    let la_init = sps_reorder.max(2);
    let la_fast = sps_reorder.max(4);
    let la_steady = sps_reorder.max(6);
    match mse_seq {
        0 => (2usize, la_init),
        1..=2 => (4usize, la_fast),
        3..=5 => (6usize, la_fast),
        6..=8 => (8usize, la_steady),
        _ => (12usize, la_steady),
    }
}

const MSE_SEG_TARGET_BYTES: usize = 1_536 * 1024;

/// Caps steady-state MSE segment size at ~1.5 MiB during high-bitrate 4K spikes so
/// `mse_gop` + `mse_seg_buf` + worker `freeMsePool` never ratchet WASM linear memory
/// with 4-7 MiB single segments, while keeping `lookahead` intact for strict PTS order.
fn effective_mse_min_emit(mse_seq: u32, min_emit: usize, gop: &[GopPacket]) -> usize {
    if mse_seq < 4 || min_emit <= 4 {
        return min_emit;
    }
    let mut bytes = 0usize;
    for pkt in gop {
        bytes = bytes.saturating_add(pkt.data_4byte.len());
        if bytes >= MSE_SEG_TARGET_BYTES {
            return 4;
        }
    }
    min_emit
}

/// Returns `true` when `gop[..k]` forms a gap-free contiguous PTS sequence starting at
/// `next_pts_90k` (no missing earlier B-frame slots remain), allowing early startup/post-seek
/// cuts without waiting for extra trailing lookahead frames.
fn is_contiguous_pts_prefix(gop: &[GopPacket], next_pts_90k: i64, frame_ticks_90k: i64) -> bool {
    if gop.len() < 2 || frame_ticks_90k <= 0 {
        return false;
    }
    let mut pts: Vec<i64> = gop.iter().map(|p| p.pts_90k.max(0)).collect();
    pts.sort_unstable();
    let max_step = (frame_ticks_90k * 5) / 4 + 2;
    if (pts[0] - next_pts_90k.max(0)).abs() > max_step {
        return false;
    }
    pts.windows(2).all(|w| {
        let gap = w[1] - w[0];
        gap > 0 && gap <= max_step
    })
}

/// Finds the earliest strict monotonic PTS cut `k` in `[min_emit..=n - lookahead]` where
/// `max(gop[..k].pts) < min(gop[k..].pts)` in O(N), guaranteeing zero B-frame DTS/PTS inversion
/// across fMP4 segment boundaries.
fn find_mse_cut(gop: &[GopPacket], min_emit: usize, lookahead: usize) -> Option<usize> {
    let n = gop.len();
    if n < min_emit + lookahead {
        return None;
    }
    let max_k = n - lookahead;
    let mut suffix_min = vec![i64::MAX; n - min_emit + 1];
    let mut cur_min = i64::MAX;
    for i in (min_emit..n).rev() {
        cur_min = cur_min.min(gop[i].pts_90k);
        suffix_min[i - min_emit] = cur_min;
    }
    let mut prefix_max = i64::MIN;
    for p in &gop[..min_emit] {
        prefix_max = prefix_max.max(p.pts_90k);
    }
    for k in min_emit..=max_k {
        if prefix_max < suffix_min[k - min_emit] {
            return Some(k);
        }
        if k < max_k {
            prefix_max = prefix_max.max(gop[k].pts_90k);
        }
    }
    (n >= 64).then_some(min_emit)
}

#[cfg(test)]
fn build_fmp4_segment(
    seq: u32,
    gop: &[GopPacket],
    lookahead: &[GopPacket],
    frame_90k: i64,
    clock: &mut MseClock,
) -> Option<(Vec<u8>, f64, f64)> {
    build_fmp4_segment_into(seq, gop, lookahead, frame_90k, clock, Vec::new())
}

fn build_fmp4_segment_into(
    seq: u32,
    gop: &[GopPacket],
    lookahead: &[GopPacket],
    frame_90k: i64,
    clock: &mut MseClock,
    mut out: Vec<u8>,
) -> Option<(Vec<u8>, f64, f64)> {
    if gop.is_empty() {
        return None;
    }
    let mut sorted_pts: Vec<i64> = gop
        .iter()
        .chain(lookahead.iter())
        .map(|p| p.pts_90k.max(0))
        .collect();
    sorted_pts.sort_unstable();
    // Slot `i` is the `i`-th lowest presentation time, kept strictly rising: the decode clock
    // of a stream without reordering.
    let mut slots = Vec::with_capacity(sorted_pts.len());
    let mut prev = clock.pts - 1;
    for &p in &sorted_pts {
        let cur = p.max(prev + 1).max(0);
        slots.push(cur);
        prev = cur;
    }
    let last_slot = slots[gop.len() - 1];
    let end_slot = sorted_pts
        .get(gop.len())
        .copied()
        .filter(|&n| n > last_slot)
        .unwrap_or_else(|| last_slot + frame_90k.max(1));
    // A reordered picture shows before its slot; run decode times behind the slots by the
    // largest such lead so far, so no picture shows before it decodes.
    let lead = gop
        .iter()
        .zip(&slots)
        .map(|(p, &slot)| slot - p.pts_90k.max(0))
        .fold(clock.lead, i64::max);
    // Where the lead does not fit above the previous decode time (at the very start of a stream,
    // or when it grew in this segment) those few samples get one-tick decode steps until it is
    // reached.
    let mut floor = clock.dts;
    let dts: Vec<i64> = slots[..gop.len()]
        .iter()
        .map(|&slot| {
            let d = (slot - lead).max(floor);
            floor = d + 1;
            d
        })
        .collect();
    let end_dts = (end_slot - lead).max(floor);
    // The next segment may start decoding before `end_dts`: the lead can still grow, and
    // `end_slot` is a guess when no lookahead shows the next picture.
    *clock = MseClock { pts: end_slot, dts: floor, lead };

    let base_decode_time = dts[0] as u64;
    let start_secs = (sorted_pts[0] as f64) / (VIDEO_TIMESCALE as f64);
    let end_secs = (end_slot as f64) / (VIDEO_TIMESCALE as f64);
    let moof_body_size = 16 + 64 + gop.len() * 16;
    let moof_size = 8 + moof_body_size;
    let payload_bytes: usize = gop.iter().map(|p| p.data_4byte.len()).sum();
    let mdat_size = 8 + payload_bytes;
    let data_offset = (moof_size + 8) as i32;

    let total_bytes = moof_size + mdat_size;
    out.clear();
    if out.capacity() < total_bytes {
        // Drop the old backing buffer first so talc frees it before allocating `total_bytes`,
        // preventing overlapping `[old_cap] + [new_cap]` allocations that trigger wasm memory.grow.
        out = Vec::new();
        out.reserve_exact(total_bytes - out.len());
    }
    out.extend_from_slice(&(moof_size as u32).to_be_bytes());
    out.extend_from_slice(b"moof");
    out.extend_from_slice(&16u32.to_be_bytes());
    out.extend_from_slice(b"mfhd");
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&seq.to_be_bytes());

    let traf_size = (64 + gop.len() * 16) as u32;
    out.extend_from_slice(&traf_size.to_be_bytes());
    out.extend_from_slice(b"traf");
    out.extend_from_slice(&16u32.to_be_bytes());
    out.extend_from_slice(b"tfhd");
    out.extend_from_slice(&[0, 0x02, 0x00, 0x00]);
    out.extend_from_slice(&1u32.to_be_bytes());

    out.extend_from_slice(&20u32.to_be_bytes());
    out.extend_from_slice(b"tfdt");
    out.extend_from_slice(&[1, 0, 0, 0]);
    out.extend_from_slice(&base_decode_time.to_be_bytes());

    let trun_size = (20 + gop.len() * 16) as u32;
    out.extend_from_slice(&trun_size.to_be_bytes());
    out.extend_from_slice(b"trun");
    out.extend_from_slice(&[1, 0x00, 0x0F, 0x01]);
    out.extend_from_slice(&(gop.len() as u32).to_be_bytes());
    out.extend_from_slice(&data_offset.to_be_bytes());

    for (i, pkt) in gop.iter().enumerate() {
        let next_d = dts.get(i + 1).copied().unwrap_or(end_dts);
        let dur = (next_d - dts[i]).clamp(1, i64::from(u32::MAX)) as u32;
        let cto = (pkt.pts_90k.max(0) - dts[i]).clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;
        let flags: u32 = if pkt.sync { 0x0200_0000 } else { 0x0101_0000 };
        out.extend_from_slice(&dur.to_be_bytes());
        out.extend_from_slice(&(pkt.data_4byte.len() as u32).to_be_bytes());
        out.extend_from_slice(&flags.to_be_bytes());
        out.extend_from_slice(&cto.to_be_bytes());
    }

    out.extend_from_slice(&(mdat_size as u32).to_be_bytes());
    out.extend_from_slice(b"mdat");
    for pkt in gop {
        out.extend_from_slice(&pkt.data_4byte);
    }
    Some((out, start_secs, end_secs))
}

fn ebml_id(out: &mut Vec<u8>, id: u32) {
    let bytes = id.to_be_bytes();
    let skip = bytes.iter().position(|&b| b != 0).unwrap_or(3);
    out.extend_from_slice(&bytes[skip..]);
}

/// The shortest EBML size; each width's all-ones value is reserved for "unknown size".
fn ebml_size(out: &mut Vec<u8>, size: u64) {
    let mut width = 1usize;
    while width < 8 && size >= (1u64 << (7 * width)) - 1 {
        width += 1;
    }
    let marked = size | (1u64 << (7 * width));
    out.extend_from_slice(&marked.to_be_bytes()[8 - width..]);
}

fn ebml_bytes(out: &mut Vec<u8>, id: u32, payload: &[u8]) {
    ebml_id(out, id);
    ebml_size(out, payload.len() as u64);
    out.extend_from_slice(payload);
}

fn ebml_uint(out: &mut Vec<u8>, id: u32, value: u64) {
    let bytes = value.to_be_bytes();
    let skip = bytes.iter().position(|&b| b != 0).unwrap_or(7);
    ebml_bytes(out, id, &bytes[skip..]);
}

/// EBML header, a Segment of unknown size (clusters follow in later appends), millisecond
/// timestamps and the one video track.
fn build_webm_init(cfg: &MseVideoConfig, codec_id: &str) -> Vec<u8> {
    let mut header = Vec::with_capacity(40);
    ebml_uint(&mut header, 0x4286, 1); // EBMLVersion
    ebml_uint(&mut header, 0x42F7, 1); // EBMLReadVersion
    ebml_uint(&mut header, 0x42F2, 4); // EBMLMaxIDLength
    ebml_uint(&mut header, 0x42F3, 8); // EBMLMaxSizeLength
    ebml_bytes(&mut header, 0x4282, b"webm"); // DocType
    ebml_uint(&mut header, 0x4287, 2); // DocTypeVersion
    ebml_uint(&mut header, 0x4285, 2); // DocTypeReadVersion

    let mut info = Vec::with_capacity(32);
    ebml_uint(&mut info, 0x2AD7B1, 1_000_000); // TimestampScale: 1 ms
    ebml_bytes(&mut info, 0x4D80, b"peartube"); // MuxingApp
    ebml_bytes(&mut info, 0x5741, b"peartube"); // WritingApp

    let mut video = Vec::with_capacity(12);
    ebml_uint(&mut video, 0xB0, u64::from(cfg.width)); // PixelWidth
    ebml_uint(&mut video, 0xBA, u64::from(cfg.height)); // PixelHeight
    let mut entry = Vec::with_capacity(48);
    ebml_uint(&mut entry, 0xD7, 1); // TrackNumber
    ebml_uint(&mut entry, 0x73C5, 1); // TrackUID
    ebml_uint(&mut entry, 0x83, 1); // TrackType: video
    ebml_uint(&mut entry, 0x9C, 0); // FlagLacing
    ebml_bytes(&mut entry, 0x86, codec_id.as_bytes()); // CodecID
    // No DefaultDuration: the frame rate is often a guess and VP8 may be variable-rate, and a
    // declared duration overrides the one the browser takes from the next block's timestamp.
    ebml_bytes(&mut entry, 0xE0, &video); // Video
    let mut tracks = Vec::with_capacity(entry.len() + 4);
    ebml_bytes(&mut tracks, 0xAE, &entry); // TrackEntry

    let mut out = Vec::with_capacity(160);
    ebml_bytes(&mut out, 0x1A45_DFA3, &header); // EBML
    ebml_id(&mut out, 0x1853_8067); // Segment
    out.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    ebml_bytes(&mut out, 0x1549_A966, &info); // Info
    ebml_bytes(&mut out, 0x1654_AE6B, &tracks); // Tracks
    out
}

/// Writes the 8-byte size of the element whose size field starts at `size_at` and runs to the end.
fn close_webm_element(out: &mut [u8], size_at: usize) {
    let size = (out.len() - size_at - 8) as u64;
    out[size_at..size_at + 8].copy_from_slice(&(size | (1u64 << 56)).to_be_bytes());
}

/// Packets as SimpleBlocks in presentation order. A block holds its time as a signed 16-bit
/// millisecond offset from its Cluster, so a new Cluster starts whenever that would not fit.
fn build_webm_clusters(gop: &[GopPacket], lookahead: &[GopPacket], frame_90k: i64) -> Option<(Vec<u8>, f64, f64)> {
    let (first, last) = (gop.first()?, gop.last()?);
    let ticks_per_ms = i64::from(VIDEO_TIMESCALE / 1000);
    let payload_bytes: usize = gop.iter().map(|p| p.data_4byte.len() + 16).sum();
    let mut out = Vec::with_capacity(payload_bytes + 32);
    let mut cluster: Option<(usize, i64)> = None;
    for pkt in gop {
        let ms = pkt.pts_90k.max(0) / ticks_per_ms;
        let offset = match cluster {
            Some((_, base)) if (0..=i64::from(i16::MAX)).contains(&(ms - base)) => ms - base,
            _ => {
                if let Some((size_at, _)) = cluster {
                    close_webm_element(&mut out, size_at);
                }
                ebml_id(&mut out, 0x1F43_B675); // Cluster
                cluster = Some((out.len(), ms));
                out.extend_from_slice(&[0; 8]);
                ebml_uint(&mut out, 0xE7, ms as u64); // Timestamp
                0
            }
        };
        ebml_id(&mut out, 0xA3); // SimpleBlock
        ebml_size(&mut out, (4 + pkt.data_4byte.len()) as u64);
        out.push(0x81); // track 1
        out.extend_from_slice(&(offset as i16).to_be_bytes());
        out.push(if pkt.sync { 0x80 } else { 0 });
        out.extend_from_slice(&pkt.data_4byte);
    }
    if let Some((size_at, _)) = cluster {
        close_webm_element(&mut out, size_at);
    }
    let end_90k = lookahead
        .first()
        .map(|p| p.pts_90k)
        .filter(|&n| n > last.pts_90k)
        .unwrap_or(last.pts_90k + frame_90k.max(1));
    let secs = |ticks: i64| ticks.max(0) as f64 / f64::from(VIDEO_TIMESCALE);
    Some((out, secs(first.pts_90k), secs(end_90k)))
}

fn strip_ass_overrides(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_brace = false;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '{' {
            in_brace = true;
            continue;
        }
        if ch == '}' {
            in_brace = false;
            continue;
        }
        if in_brace {
            continue;
        }
        if ch == '\\' {
            match chars.peek().copied() {
                Some('N' | 'n') => {
                    chars.next();
                    out.push('\n');
                    continue;
                }
                Some('h') => {
                    chars.next();
                    out.push(' ');
                    continue;
                }
                _ => {}
            }
        }
        out.push(ch);
    }
    out.trim().to_string()
}

fn collect_segments_text(items: &[Segment], out: &mut String, depth: u8) {
    if depth >= 32 {
        return;
    }
    for seg in items {
        match seg {
            Segment::Text(t) | Segment::Raw(t) => out.push_str(t),
            Segment::LineBreak => out.push('\n'),
            Segment::Timestamp { .. } => {}
            Segment::Bold(c) | Segment::Italic(c) | Segment::Underline(c) | Segment::Strike(c) => {
                collect_segments_text(c, out, depth + 1);
            }
            Segment::Color { children, .. }
            | Segment::Font { children, .. }
            | Segment::Karaoke { children, .. }
            | Segment::Voice { children, .. }
            | Segment::Class { children, .. } => collect_segments_text(children, out, depth + 1),
        }
    }
}

fn extract_visible_rgba(vf: &VideoFrame) -> Option<(i32, i32, u32, u32, u32, u32, Vec<u8>)> {
    let plane = vf.image_planes().first()?;
    let stride = plane.stride;
    if stride == 0 || stride % 4 != 0 {
        return None;
    }
    let width = stride / 4;
    let height = plane.data.len() / stride;
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    let mut left = width;
    let mut right = 0usize;
    let mut top = height;
    let mut bottom = 0usize;
    for y in 0..height {
        let row = &plane.data[y * stride..y * stride + width * 4];
        #[cfg(target_arch = "wasm32")]
        let Some((first, last)) = ffi::find_nonzero_alpha_bounds(row)
        else {
            continue;
        };
        #[cfg(not(target_arch = "wasm32"))]
        let (first, last) = {
            let Some(first) = row.chunks_exact(4).position(|px| px[3] != 0) else {
                continue;
            };
            let last = row.chunks_exact(4).rposition(|px| px[3] != 0).unwrap_or(first);
            (first, last)
        };
        left = left.min(first);
        right = right.max(last + 1);
        top = top.min(y);
        bottom = y + 1;
    }
    if left >= right {
        return Some((0, 0, 0, 0, width as u32, height as u32, Vec::new()));
    }
    let cw = right - left;
    let ch = bottom - top;
    let mut rgba = Vec::with_capacity(cw * ch * 4);
    for y in top..bottom {
        let row = &plane.data[y * stride..y * stride + width * 4];
        rgba.extend_from_slice(&row[left * 4..right * 4]);
    }
    Some((
        left as i32,
        top as i32,
        cw as u32,
        ch as u32,
        width as u32,
        height as u32,
        rgba,
    ))
}

enum OutItem {
    MseInit(Vec<u8>),
    MseSegment { data: Vec<u8>, start: f64, end: f64, key_ms: u32 },
    /// Profile 5 render parameters for the next `MseSegment` (layout: `dovi_p5_params_bytes`).
    DoviP5Params(Vec<u8>),
    MseAudioInit { data: Vec<u8>, rate: u32 },
    MseAudioSegment { data: Vec<u8>, start: f64, end: f64, rate: u32, frames: u32 },
    #[cfg_attr(not(feature = "full"), allow(dead_code))]
    VideoRgba { data: Vec<u8>, pts: f64, w: u32, h: u32 },
    VideoYuv420 { data: Vec<u8>, pts: f64, w: u32, h: u32, matrix_id: u8, full_range: bool },
    VideoPacket { data: Arc<Vec<u8>>, pts: f64, dur: f64, keyframe: bool },
    AudioPlanarF32 { data: Vec<u8>, pts: f64, rate: u32, frames: u32 },
    SubText { text: Vec<u8>, start: f64, end: f64 },
    SubBitmap { rgba: Vec<u8>, start: f64, end: f64, x: i32, y: i32, w: u32, h: u32, cw: u32, ch: u32 },
}

/// Output bytes exposed to JS without copying shared `Arc<Vec<u8>>` WebCodecs packets.
enum OutBytes {
    Owned(Vec<u8>),
    Shared(Arc<Vec<u8>>),
}

impl Default for OutBytes {
    fn default() -> Self {
        Self::Owned(Vec::new())
    }
}

impl OutBytes {
    fn as_ptr(&self) -> *const u8 {
        match self {
            Self::Owned(v) => v.as_ptr(),
            Self::Shared(a) => a.as_ptr(),
        }
    }

    fn len(&self) -> usize {
        match self {
            Self::Owned(v) => v.len(),
            Self::Shared(a) => a.len(),
        }
    }

    fn into_owned_if_unique(self) -> Option<Vec<u8>> {
        match self {
            Self::Owned(v) => Some(v),
            Self::Shared(a) => Arc::try_unwrap(a).ok(),
        }
    }
}

/// Zero-copy stashed WebCodecs packet for hidden-tab GOP replay.
#[derive(Clone)]
struct StashedWcPacket {
    pts_secs: f64,
    dur: f64,
    keyframe: bool,
    data: Arc<Vec<u8>>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum VideoOutputMode {
    #[default]
    Software,
    Mse,
    WebCodecs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MkvLayout {
    pub(crate) segment_data_off: u64,
    pub(crate) timecode_scale_ns: u64,
    pub(crate) video_track_num: u64,
    pub(crate) seek_track_num: u64,
    pub(crate) cues_seek_off: Option<u64>,
    pub(crate) secondary_seek_head_off: Option<u64>,
    pub(crate) first_cluster_off: Option<u64>,
    pub(crate) void_slot: Option<(u64, u64)>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SeekCue {
    pub(crate) time_secs: f64,
    pub(crate) cluster_off: u64,
    pub(crate) rel_pos: u64,
}

pub(crate) fn insert_seek_cue(cues: &mut Vec<SeekCue>, cue: SeekCue) {
    if !cue.time_secs.is_finite() || cue.time_secs < 0.0 {
        return;
    }
    let idx = cues.partition_point(|c| {
        c.time_secs
            .total_cmp(&cue.time_secs)
            .then_with(|| c.cluster_off.cmp(&cue.cluster_off))
            .is_lt()
    });
    if let Some(prev) = idx.checked_sub(1).and_then(|i| cues.get_mut(i))
        && (prev.time_secs - cue.time_secs).abs() < 1e-6
    {
        *prev = cue;
        return;
    }
    if let Some(cur) = cues.get_mut(idx)
        && (cur.time_secs - cue.time_secs).abs() < 1e-6
    {
        *cur = cue;
        return;
    }
    cues.insert(idx, cue);
}

/// Encodes a compact valid Matroska `Cues` (`0x1C53BB6B`) EBML element for one or more cues so
/// `oxideav_mkv::demux::open_typed` can jump directly to `cluster_off` in O(1) without downloading
/// a multi-megabyte EOF Cues block.
pub(crate) fn build_synthetic_mkv_cues(
    segment_data_off: u64,
    timecode_scale_ns: u64,
    track_num: u64,
    cues: &[SeekCue],
) -> Vec<u8> {
    let scale_ns = timecode_scale_ns.max(1) as f64;
    let tn = track_num.max(1);
    let mut body = Vec::with_capacity(cues.len() * 32);
    for cue in cues {
        if !cue.time_secs.is_finite() || cue.time_secs < 0.0 || cue.cluster_off < segment_data_off {
            continue;
        }
        let ticks = (cue.time_secs * 1_000_000_000.0 / scale_ns).round().max(0.0) as u64;
        let rel_cluster_off = cue.cluster_off - segment_data_off;
        let mut tp_body = Vec::with_capacity(20);
        ebml_uint(&mut tp_body, 0xF7, tn);
        ebml_uint(&mut tp_body, 0xF1, rel_cluster_off);
        if cue.rel_pos > 0 {
            ebml_uint(&mut tp_body, 0xF0, cue.rel_pos);
        }
        let mut cp_body = Vec::with_capacity(12 + tp_body.len());
        ebml_uint(&mut cp_body, 0xB3, ticks);
        ebml_bytes(&mut cp_body, 0xB7, &tp_body);
        ebml_bytes(&mut body, 0xBB, &cp_body);
    }
    let mut out = Vec::with_capacity(8 + body.len());
    ebml_bytes(&mut out, 0x1C53_BB6B, &body);
    out
}

/// Encodes a secondary `SeekHead` (`0x114D9B74`) pointing immediately to an adjacent `Cues`
/// element, for MKVs whose front SeekHead delegates `Cues` to a deferred EOF SeekHead.
pub(crate) fn build_synthetic_seekhead_with_cues(
    segment_data_off: u64,
    sh2_abs_off: u64,
    cues_elem: &[u8],
) -> Vec<u8> {
    let sh2_rel = sh2_abs_off.saturating_sub(segment_data_off);
    let mut sh_bytes = Vec::new();
    let mut est_sh_len = 24u64;
    for _ in 0..4 {
        let mut seek_body = Vec::with_capacity(18);
        ebml_bytes(&mut seek_body, 0x53AB, &0x1C53_BB6Bu32.to_be_bytes());
        ebml_uint(&mut seek_body, 0x53AC, sh2_rel.saturating_add(est_sh_len));
        let mut sh_body = Vec::with_capacity(4 + seek_body.len());
        ebml_bytes(&mut sh_body, 0x4DBB, &seek_body);
        sh_bytes.clear();
        ebml_bytes(&mut sh_bytes, 0x114D_9B74, &sh_body);
        if sh_bytes.len() as u64 == est_sh_len {
            break;
        }
        est_sh_len = sh_bytes.len() as u64;
    }
    let mut out = Vec::with_capacity(sh_bytes.len() + cues_elem.len());
    out.extend_from_slice(&sh_bytes);
    out.extend_from_slice(cues_elem);
    out
}

/// Packs `cues_elem` + trailing `Void` padding to match an existing pre-cluster `Void` slot's
/// exact byte length without shifting any downstream Segment/Cluster offsets.
pub(crate) fn build_synthetic_void_overlay(void_len: u64, cues_elem: &[u8]) -> Option<Vec<u8>> {
    let target = usize::try_from(void_len).ok()?;
    if cues_elem.len() > target {
        return None;
    }
    let rem = target - cues_elem.len();
    if rem == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(target);
    out.extend_from_slice(cues_elem);
    if rem >= 2 {
        // Choose exact Void header length so 1 + vint_len + payload == rem.
        let mut vint_len = 1usize;
        while vint_len < 8 {
            let payload = rem - 1 - vint_len;
            let max_for_width = (1usize << (7 * vint_len)).saturating_sub(2);
            if payload <= max_for_width {
                break;
            }
            vint_len += 1;
        }
        let payload = rem.checked_sub(1 + vint_len)?;
        out.push(0xEC);
        let marked = (payload as u64) | (1u64 << (7 * vint_len));
        out.extend_from_slice(&marked.to_be_bytes()[8 - vint_len..]);
        out.resize(target, 0);
    }
    (out.len() == target).then_some(out)
}

#[cfg(feature = "lite")]
pub(crate) fn extract_mkv_seek_cues(
    mkv: &oxideav_mkv::demux::MkvDemuxer,
    target_track_num: Option<u64>,
) -> Vec<SeekCue> {
    let Some(seg) = mkv.segments().first() else {
        return Vec::new();
    };
    let data_off = seg.data_offset();
    let ts_scale_ns = seg.timestamp_scale_ns().max(1);
    let collect = |filter_track: Option<u64>| -> Vec<SeekCue> {
        let mut out = Vec::new();
        for cp in mkv.cue_points() {
            let time_secs = (cp.time as f64) * (ts_scale_ns as f64) / 1_000_000_000.0;
            if !time_secs.is_finite() || time_secs < 0.0 {
                continue;
            }
            let tp = match filter_track {
                Some(tn) => cp
                    .track_positions
                    .iter()
                    .find(|p| p.track == tn && p.cluster_position.is_some()),
                None => cp.track_positions.iter().find(|p| p.cluster_position.is_some()),
            };
            if let Some(p) = tp
                && let Some(cpos) = p.cluster_position
            {
                out.push(SeekCue {
                    time_secs,
                    cluster_off: data_off.saturating_add(cpos),
                    rel_pos: p.relative_position.unwrap_or(0),
                });
            }
        }
        out
    };
    let mut cues = collect(target_track_num);
    if cues.is_empty() && target_track_num.is_some() {
        cues = collect(None);
    }
    cues.sort_unstable_by(|a, b| {
        a.time_secs
            .total_cmp(&b.time_secs)
            .then_with(|| a.cluster_off.cmp(&b.cluster_off))
    });
    cues.dedup_by(|b, a| (a.time_secs - b.time_secs).abs() < 1e-6 && a.cluster_off == b.cluster_off);
    cues
}

struct WebSession {
    container: String,
    streaming_io: Arc<AtomicBool>,
    demuxer: Box<decode_order::DecodeOrderDemuxer>,
    standby_demuxer: Option<Box<decode_order::DecodeOrderDemuxer>>,
    seek_cues: Vec<SeekCue>,
    deferred_tail_offset: Option<u64>,
    mkv_layout: Option<MkvLayout>,
    has_full_mkv_cues: bool,
    using_synthetic_cues: bool,
    synthetic_cues_dirty: bool,
    streams: Vec<StreamInfo>,
    mse_cfg: Option<MseVideoConfig>,
    peek_packets: VecDeque<Packet>,
    out_queue: VecDeque<OutItem>,
    frame_pool: Vec<Vec<u8>>,
    mse_seg_buf: Option<Vec<u8>>,
    /// Profile 5 RPU state; used only when `mse_cfg` is `DoviSignal::P5Shader`.
    dovi_p5: dovi_p5::P5Tracker,
    video_idx: Option<u32>,
    /// The stream seeks use: the file's first video stream, whether or not video is being decoded. Matroska Cues
    /// usually index only the video track, so a seek on the audio stream finds nothing and does not move.
    seek_idx: Option<u32>,
    audio_idx: Option<u32>,
    sub_idx: Option<u32>,
    video_mode: VideoOutputMode,
    video_meta: Option<ActiveVideoMeta>,
    audio_meta: Option<ActiveAudioMeta>,
    sub_meta: Option<(TimeBase, String)>,
    video_dec: Option<Box<dyn Decoder>>,
    audio_dec: Option<Box<dyn Decoder>>,
    sub_dec: Option<Box<dyn Decoder>>,
    dec_video_idx: Option<u32>,
    dec_audio_idx: Option<u32>,
    dec_sub_idx: Option<u32>,
    dec_video_mode: VideoOutputMode,
    audio_mix: Option<(ChannelLayout, StereoMix)>,
    audio_next_pts: Option<f64>,
    audio_left: Vec<f32>,
    audio_right: Vec<f32>,
    audio_accum_pts: Option<f64>,
    audio_accum_rate: u32,
    audio_first_flushed: bool,
    audio_needs_fade_in: bool,
    audio_mse_enabled: bool,
    audio_mse_init_rate: u32,
    audio_mse_seq: u32,
    audio_mse_next_sample: Option<u64>,
    video_next_pts: f64,
    video_seeded: bool,
    drop_until_keyframe: bool,
    /// Presentation time of the keyframe a skip resumed at: pictures shown before it are
    /// open-GOP leading pictures whose references the skip discarded (see `sw_video_pace`).
    resume_floor_pts: Option<f64>,
    client_clock: f64,
    video_hidden: bool,
    replaying_hidden_gop: bool,
    hidden_skipped_video: bool,
    last_emitted_video_pts: Option<f64>,
    hidden_gops: VecDeque<Vec<Packet>>,
    hidden_replay_pkts: VecDeque<Packet>,
    hidden_wc_gops: VecDeque<Vec<StashedWcPacket>>,
    hidden_gop_bytes: usize,
    mse_gop: Vec<GopPacket>,
    mse_seq: u32,
    mse_clock: MseClock,
    mse_started: bool,
    seek_target: Option<f64>,
    audio_seek_target: Option<f64>,
    preseek_mlp_gop: Vec<Packet>,
    demux_eof: bool,
    flushed_eof: bool,
    controller: controller::PlayerController,
}

/// Flat C-layout output slot read by the Worker in one pass after `pt_step_fast`,
/// cutting ~15 per-frame WASM FFI crossings down to 1.
#[repr(C, align(8))]
#[derive(Default, Clone, Copy)]
pub(crate) struct StepSlot {
    pub(crate) pts: f64,           // byte 0  (f64[0])
    pub(crate) dur: f64,           // byte 8  (f64[1])
    pub(crate) max_evict_cap: f64, // byte 16 (f64[2])
    pub(crate) reserved_f64: f64,  // byte 24 (f64[3])
    pub(crate) ptr: u32,           // byte 32 (u32[8])
    pub(crate) len: u32,           // byte 36 (u32[9])
    pub(crate) w: u32,             // byte 40 (u32[10])
    pub(crate) h: u32,             // byte 44 (u32[11])
    pub(crate) x: i32,             // byte 48 (i32[12])
    pub(crate) y: i32,             // byte 52 (i32[13])
    pub(crate) cw: u32,            // byte 56 (u32[14])
    pub(crate) ch: u32,            // byte 60 (u32[15])
    pub(crate) rate: u32,          // byte 64 (u32[16])
    pub(crate) samples: u32,       // byte 68 (u32[17])
    pub(crate) read_req: u32,      // byte 72 (u32[18])
    pub(crate) yield_flags: u32,   // byte 76 (u32[19])
    pub(crate) buffered_ahead: u32,// byte 80 (u32[20])
    pub(crate) reserved_u32: u32,  // byte 84 (u32[21])
}

#[derive(Default)]
struct WasmState {
    session: Option<WebSession>,
    json_buf: Vec<u8>,
    out_buf: OutBytes,
    out_pts: f64,
    out_dur: f64,
    out_w: u32,
    out_h: u32,
    out_x: i32,
    out_y: i32,
    out_cw: u32,
    out_ch: u32,
    out_rate: u32,
    out_samples: u32,
    sub_backfill_offset: u64,
    sub_backfill_len: u32,
    step_slot: StepSlot,
    /// The page's browser decodes Dolby Vision profile 5 (`dvh1.05`) in MSE; set before `pt_open`.
    native_dovi_p5: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SubBackfillResult {
    Done(usize),
    NeedRange { offset: u64, len: u32 },
}

pub(crate) fn compute_sub_backfill_range_len(
    start_off: u64,
    prev_read_off: i64,
    stream_len: u64,
    media_bps: f64,
) -> u32 {
    const MIN_SPAN: u64 = 2 * 1024 * 1024;
    const MAX_SPAN: u64 = 16 * 1024 * 1024;
    let rem = stream_len.saturating_sub(start_off);
    if rem == 0 {
        return 0;
    }
    let desired = if prev_read_off > 0 && (prev_read_off as u64) > start_off {
        (prev_read_off as u64 - start_off).clamp(MIN_SPAN, MAX_SPAN)
    } else if media_bps.is_finite() && media_bps > 0.0 {
        ((media_bps * 6.0) as u64).clamp(MIN_SPAN, MAX_SPAN)
    } else {
        4 * 1024 * 1024
    };
    desired.min(rem).min(u32::MAX as u64) as u32
}

thread_local! {
    static STATE: RefCell<WasmState> = RefCell::new(WasmState::default());
}

fn set_json_error(st: &mut WasmState, msg: &str) -> i32 {
    let mut s = String::with_capacity(msg.len() + 16);
    s.push_str(r#"{"error":"#);
    push_json_str(&mut s, msg);
    s.push('}');
    st.json_buf = s.into_bytes();
    -1
}

#[cfg(not(feature = "full"))]
fn set_needs_full_error(st: &mut WasmState, msg: &str) -> i32 {
    let mut s = String::with_capacity(msg.len() + 36);
    s.push_str(r#"{"error":"#);
    push_json_str(&mut s, msg);
    s.push_str(r#","needsFull":true}"#);
    st.json_buf = s.into_bytes();
    abi::STEP_NEEDS_FULL
}

fn make_subtitle_cue(cue: &SubtitleCue, pkt_start: f64, pkt_dur: Option<f64>) -> Option<OutItem> {
    let mut buf = String::with_capacity(64);
    collect_segments_text(&cue.segments, &mut buf, 0);
    let cleaned = strip_ass_overrides(&buf);
    if cleaned.is_empty() {
        return None;
    }
    let (start, end) = if cue.end_us > cue.start_us {
        (
            (cue.start_us.max(0) as f64) / 1_000_000.0,
            (cue.end_us.max(0) as f64) / 1_000_000.0,
        )
    } else {
        (pkt_start, pkt_start + pkt_dur.unwrap_or(4.0))
    };
    Some(OutItem::SubText {
        text: cleaned.into_bytes(),
        start,
        end,
    })
}

fn build_webcodecs_hint(
    vs: &StreamInfo,
    mse_cfg: Option<&MseVideoConfig>,
    color: ResolvedVideoColor,
) -> Option<String> {
    use std::fmt::Write;
    let w = vs.params.width.unwrap_or(0);
    let h = vs.params.height.unwrap_or(0);
    if w == 0 || h == 0 {
        return None;
    }
    let color_space = color.to_webcodecs_color_space();
    if vs.params.codec_id.as_str() == "vp8" {
        let mut s = String::with_capacity(96);
        let _ = write!(s, r#"{{"codec":"vp8","width":{w},"height":{h},"raw":true"#);
        if let Some(cs) = color_space {
            s.push_str(r#","colorSpace":"#);
            s.push_str(&cs);
        }
        s.push('}');
        return Some(s);
    }
    let cfg = mse_cfg?;
    let desc_bytes: &[u8] = match cfg.kind {
        VideoCodecKind::H264 | VideoCodecKind::Hevc | VideoCodecKind::Av1 => &cfg.config_payload,
        VideoCodecKind::Vp9 => &[],
        _ => return None,
    };
    let mut s = String::with_capacity(128 + desc_bytes.len() * 2);
    s.push_str(r#"{"codec":"#);
    push_json_str(&mut s, &cfg.codec_string);
    let _ = write!(s, r#","width":{},"height":{},"descriptionHex":""#, cfg.width, cfg.height);
    for &b in desc_bytes {
        let _ = write!(s, "{b:02x}");
    }
    s.push('"');
    if let Some(cs) = color_space {
        s.push_str(r#","colorSpace":"#);
        s.push_str(&cs);
    }
    s.push('}');
    Some(s)
}

impl WebSession {
    fn stream_info(&self, idx: u32) -> Option<&StreamInfo> {
        self.streams.iter().find(|s| s.index == idx)
    }

    fn take_pooled_buf(&mut self, cap: usize) -> Vec<u8> {
        if let Some(idx) = self.frame_pool.iter().position(|b| b.capacity() >= cap) {
            let mut v = self.frame_pool.swap_remove(idx);
            v.clear();
            return v;
        }
        if let Some(mut v) = self.frame_pool.pop() {
            v.clear();
            v.reserve(cap);
            return v;
        }
        Vec::with_capacity(cap)
    }

    fn active_stream_indices(&self) -> Vec<u32> {
        let mut active = Vec::with_capacity(3);
        if let Some(v) = self.video_idx {
            active.push(v);
        }
        if let Some(a) = self.audio_idx {
            active.push(a);
        }
        if let Some(s) = self.sub_idx {
            active.push(s);
        }
        active
    }

    fn recycle_buf(&mut self, mut buf: Vec<u8>) {
        let cap = buf.capacity();
        if self.video_mode == VideoOutputMode::Mse {
            // Keep at most 1 pooled video fMP4 segment buffer up to 8 MiB so 4K remux segments
            // reuse linear memory without talc churn, separate from the <= 512 KiB audio pool.
            if cap > 512 * 1024 {
                if cap <= 8 * 1024 * 1024
                    && self.mse_seg_buf.as_ref().is_none_or(|cur| cur.capacity() < cap)
                {
                    buf.clear();
                    self.mse_seg_buf = Some(buf);
                }
                return;
            }
            if cap >= 16 * 1024 && self.frame_pool.len() < 6 {
                buf.clear();
                self.frame_pool.push(buf);
            }
            return;
        }
        if cap >= 16 * 1024 && self.frame_pool.len() < 6 {
            buf.clear();
            self.frame_pool.push(buf);
        }
    }

    fn reset_stream_playback_state(&mut self) {
        self.audio_next_pts = None;
        self.audio_left.clear();
        self.audio_right.clear();
        self.audio_accum_pts = None;
        self.audio_accum_rate = 0;
        self.audio_first_flushed = false;
        self.audio_mse_init_rate = 0;
        self.audio_mse_seq = 0;
        self.audio_mse_next_sample = None;
        self.preseek_mlp_gop.clear();
        self.video_next_pts = self.seek_target.unwrap_or(0.0);
        self.video_seeded = false;
        self.drop_until_keyframe = false;
        self.resume_floor_pts = None;
        self.client_clock = self.seek_target.unwrap_or(0.0);
        self.replaying_hidden_gop = false;
        self.hidden_skipped_video = false;
        self.last_emitted_video_pts = None;
        self.hidden_gops.clear();
        self.hidden_wc_gops.clear();
        self.hidden_replay_pkts.clear();
        self.controller.hidden_replay_pending = false;
        self.hidden_gop_bytes = 0;
        self.mse_gop.clear();
        self.mse_seq = 0;
        self.mse_clock = MseClock::default();
        self.mse_started = false;
    }

    fn rebuild_video_decoder(&mut self) {
        self.video_dec = None;
        self.video_meta = None;
        self.dec_video_idx = self.video_idx;
        self.dec_video_mode = self.video_mode;
        if let Some(vi) = self.video_idx
            && let Some(s) = self.stream_info(vi).cloned()
        {
            let tb = s.time_base;
            let frame_dur = s
                .params
                .frame_rate
                .filter(|r| r.num > 0 && r.den > 0)
                .map(|r| (r.den as f64) / (r.num as f64))
                .filter(|&d| d > 0.004 && d < 0.2)
                .or_else(|| tb.is_valid().then(|| tb.seconds_of(1)).filter(|&d| d > 0.004 && d < 0.2))
                .unwrap_or(1.0 / 24.0);
            let codec_kind = match s.params.codec_id.as_str() {
                "h264" => VideoCodecKind::H264,
                "h265" | "hevc" => VideoCodecKind::Hevc,
                "av1" => VideoCodecKind::Av1,
                "vp9" => VideoCodecKind::Vp9,
                "vp8" => VideoCodecKind::Vp8,
                _ => VideoCodecKind::Other,
            };
            let h264_framing = if s.params.extradata.len() >= 7 && s.params.extradata[0] == 1 {
                NalFraming::LengthPrefixed((s.params.extradata[4] & 3) + 1)
            } else {
                NalFraming::AnnexB
            };
            let color = resolve_video_color(&s.params, None, None, None);
            self.video_meta = Some(ActiveVideoMeta {
                time_base: tb,
                width: s.params.width.unwrap_or(0),
                height: s.params.height.unwrap_or(0),
                pixel_format: s.params.pixel_format.unwrap_or(PixelFormat::Yuv420P),
                frame_dur,
                codec_kind,
                h264_framing,
                color,
            });
            if self.video_mode == VideoOutputMode::Software {
                self.video_dec = open_decoder(&s.params);
            }
        }
    }

    fn rebuild_audio_decoder(&mut self) {
        self.audio_dec = None;
        self.audio_meta = None;
        self.audio_mix = None;
        self.dec_audio_idx = self.audio_idx;
        if let Some(ai) = self.audio_idx
            && let Some(s) = self.stream_info(ai).cloned()
        {
            self.audio_dec = open_decoder(&s.params);
            let is_mlp_family = matches!(s.params.codec_id.as_str(), "truehd" | "mlp");
            self.audio_meta = Some(ActiveAudioMeta {
                time_base: s.time_base,
                params: s.params,
                is_mlp_family,
            });
        }
    }

    fn rebuild_decoders(&mut self) {
        self.reset_stream_playback_state();
        self.rebuild_video_decoder();
        self.rebuild_audio_decoder();
        self.rebuild_sub_decoder();
    }

    /// Resets existing decoders in place via `Decoder::reset()` on same-stream seeks to avoid
    /// tearing down and reallocating codec tables on every seek, falling back to full rebuild
    /// only when stream indices/mode changed, a decoder is absent, or `reset()` fails.
    fn reset_decoders_for_seek(&mut self) {
        self.reset_stream_playback_state();

        let video_reuse = self.dec_video_idx == self.video_idx
            && self.dec_video_mode == self.video_mode
            && (self.video_idx.is_none()
                || (self.video_meta.is_some()
                    && (self.video_mode != VideoOutputMode::Software || self.video_dec.is_some())));
        if video_reuse {
            if let Some(dec) = self.video_dec.as_mut()
                && dec.reset().is_err()
            {
                self.rebuild_video_decoder();
            }
        } else {
            self.rebuild_video_decoder();
        }

        let audio_reuse = self.dec_audio_idx == self.audio_idx
            && (self.audio_idx.is_none() || (self.audio_meta.is_some() && self.audio_dec.is_some()));
        if audio_reuse {
            if let Some(dec) = self.audio_dec.as_mut()
                && dec.reset().is_err()
            {
                self.rebuild_audio_decoder();
            }
        } else {
            self.rebuild_audio_decoder();
        }

        let sub_is_raw_ass = self
            .sub_meta
            .as_ref()
            .is_some_and(|(_, cid)| matches!(cid.as_str(), "ass" | "ssa"));
        let sub_can_reset = !self
            .sub_meta
            .as_ref()
            .is_some_and(|(_, cid)| matches!(cid.as_str(), "sami" | "vplayer"));
        let sub_reuse = self.dec_sub_idx == self.sub_idx
            && sub_can_reset
            && (self.sub_idx.is_none()
                || (self.sub_meta.is_some() && (self.sub_dec.is_some() || sub_is_raw_ass)));
        if sub_reuse {
            if let Some(dec) = self.sub_dec.as_mut()
                && dec.reset().is_err()
            {
                self.rebuild_sub_decoder();
            }
        } else {
            self.rebuild_sub_decoder();
        }
    }

    fn rebuild_sub_decoder(&mut self) {
        self.sub_dec = None;
        self.sub_meta = None;
        self.dec_sub_idx = self.sub_idx;
        if let Some(si) = self.sub_idx
            && let Some(s) = self.stream_info(si).cloned()
        {
            // A subtitle stream usually carries no dimensions of its own, but a bitmap subtitle
            // (DVD/VobSub, PGS) is authored in the video's frame. Without the video size the
            // decoder paints onto a 720x576 default, and a rect that lives lower or further right
            // — Kung Fu Panda's at 758,709 on a 1920x816 frame — falls outside the canvas, so
            // every cue comes out empty. Cap the propagated canvas at 1920x1080 (preserving aspect
            // ratio) so 4K UHD streams keep PGS at native 1080p instead of allocating a 33 MiB canvas.
            let mut params = s.params.clone();
            if let Some(vi) = self.video_idx
                && let Some(v) = self.stream_info(vi)
            {
                let vw = v.params.width.filter(|&w| w > 0);
                let vh = v.params.height.filter(|&h| h > 0);
                if let (Some(w), Some(h)) = (vw, vh) {
                    let (sw, sh) = if w > 1920 || h > 1080 {
                        let scale = (1920.0 / f64::from(w)).min(1080.0 / f64::from(h));
                        (
                            ((f64::from(w) * scale).round() as u32).max(1),
                            ((f64::from(h) * scale).round() as u32).max(1),
                        )
                    } else {
                        (w, h)
                    };
                    params.width = Some(sw);
                    params.height = Some(sh);
                } else {
                    if let Some(w) = vw {
                        params.width = Some(w.min(1920));
                    }
                    if let Some(h) = vh {
                        params.height = Some(h.min(1080));
                    }
                }
            }
            if matches!(params.codec_id.as_str(), "hdmv_pgs_subtitle" | "pgs") {
                params.width = params.width.map(|w| w.min(1920));
                params.height = params.height.map(|h| h.min(1080));
            }
            self.sub_dec = open_decoder(&params);
            self.sub_meta = Some((s.time_base, s.params.codec_id.as_str().to_string()));
        }
    }

    /// Scans cached RAM blocks (and an optional out-of-band fetched byte slice) for subtitle
    /// packets in `[from_secs..to_secs]` so enabling/switching subtitles mid-playback shows the
    /// current dialogue immediately without interrupting video/audio decoding or MSE playback.
    /// Returns `NeedRange` when the target cluster was evicted from RAM so the Worker can fetch
    /// that small range asynchronously instead of pausing/seeking `<video>`.
    fn backfill_subtitles_window(
        &mut self,
        from_secs: f64,
        to_secs: f64,
        extra_slice: Option<ExtraSlice>,
    ) -> SubBackfillResult {
        let Some(si) = self.sub_idx else {
            return SubBackfillResult::Done(0);
        };
        #[cfg(not(feature = "lite"))]
        {
            let _ = (si, from_secs, to_secs, extra_slice);
            return SubBackfillResult::Done(0);
        }
        #[cfg(feature = "lite")]
        {
            if !matches!(self.container.as_str(), "matroska" | "webm") {
                return SubBackfillResult::Done(0);
            }
            let (prev_read_off, prev_seek_off, prev_posted) =
                controller::CACHE.with(|c| {
                    let cache = c.borrow();
                    (
                        cache.last_read_offset,
                        cache.last_seek_offset,
                        cache.last_posted_block,
                    )
                });
            let prev_streaming = self.streaming_io.swap(false, Ordering::Relaxed);
            let miss_tracker = Arc::new(AtomicU64::new(u64::MAX));
            let mut src = HttpRangeSource::new_cache_only(Arc::clone(&self.streaming_io));
            let stream_len = src.len;
            src.miss_offset = Some(Arc::clone(&miss_tracker));
            src.extra_slice = extra_slice.clone();
            let defer = (stream_len > DEFER_TAIL_CUTOFF)
                .then(|| Arc::new(DeferTailState::new(DEFER_TAIL_CUTOFF)));
            if let Some(d) = defer.as_ref() {
                src.defer_tail = Some(Arc::clone(d));
            }
            let offset_available = |off: u64| -> bool {
                if let Some(extra) = &extra_slice
                    && off >= extra.base()
                    && off < extra.base().saturating_add(extra.len() as u64)
                {
                    return true;
                }
                controller::CACHE.with(|c| c.borrow().has_cached_offset(off))
            };
            // For huge-Cues MKVs (where EOF Cues exceed the deferred tail cutoff and aren't in
            // RAM cache), inject the matching synthetic SeekCue from `self.seek_cues` (or Cluster 0
            // near t=0) so `mkv.seek_to` jumps straight into cached RAM or out-of-band slice bytes.
            let mut target_seek_secs = from_secs.max(0.0);
            let mut synth_overlay: Option<Arc<SyntheticOverlay>> = None;
            let tail_in_ram = controller::CACHE.with(|c| c.borrow().has_tail_probe());
            let mut evicted_cue_off: Option<u64> = None;
            if (!self.has_full_mkv_cues || !tail_in_ram || extra_slice.is_some())
                && let Some(layout) = self.mkv_layout
            {
                let mut matched_cue = if target_seek_secs <= 1.0
                    && let Some(first_off) = layout.first_cluster_off
                {
                    Some(SeekCue {
                        time_secs: 0.0,
                        cluster_off: first_off,
                        rel_pos: 0,
                    })
                } else if !self.seek_cues.is_empty() {
                    let limit = target_seek_secs + 0.05;
                    let idx = self.seek_cues.partition_point(|c| c.time_secs <= limit);
                    idx.checked_sub(1)
                        .map(|i| self.seek_cues[i])
                        .filter(|c| (target_seek_secs - c.time_secs) <= 30.0)
                } else {
                    None
                };
                if let Some(cue) = matched_cue
                    && !offset_available(cue.cluster_off)
                {
                    if extra_slice.is_none()
                        && cue.cluster_off >= layout.segment_data_off
                        && cue.cluster_off < stream_len
                    {
                        evicted_cue_off = Some(cue.cluster_off);
                    }
                    matched_cue = None;
                }
                if evicted_cue_off.is_none()
                    && matched_cue.is_none()
                    && let Some(extra) = &extra_slice
                    && extra.base() >= layout.segment_data_off
                {
                    matched_cue = Some(SeekCue {
                        time_secs: target_seek_secs,
                        cluster_off: extra.base(),
                        rel_pos: 0,
                    });
                }
                if evicted_cue_off.is_none()
                    && matched_cue.is_none()
                    && (!self.has_full_mkv_cues || !tail_in_ram)
                    && let Some(cluster_off) = controller::CACHE
                        .with(|c| c.borrow().find_earliest_cached_mkv_cluster(layout.segment_data_off))
                {
                    matched_cue = Some(SeekCue {
                        time_secs: target_seek_secs,
                        cluster_off,
                        rel_pos: 0,
                    });
                }
                if evicted_cue_off.is_none()
                    && (!self.has_full_mkv_cues || !tail_in_ram)
                    && let Some(cue) = matched_cue
                    && cue.cluster_off >= layout.segment_data_off
                {
                    let track_num = if layout.video_track_num > 0 {
                        layout.video_track_num
                    } else {
                        layout.seek_track_num.max(1)
                    };
                    let cues_elem = build_synthetic_mkv_cues(
                        layout.segment_data_off,
                        layout.timecode_scale_ns,
                        track_num,
                        &[cue],
                    );
                    let spec = if let Some(cues_off) = layout.cues_seek_off
                        && cues_off.saturating_add(cues_elem.len() as u64) <= stream_len
                    {
                        Some((cues_off, cues_elem))
                    } else if let Some(sh2_off) = layout.secondary_seek_head_off {
                        let sh2 = build_synthetic_seekhead_with_cues(
                            layout.segment_data_off,
                            sh2_off,
                            &cues_elem,
                        );
                        (sh2_off.saturating_add(sh2.len() as u64) <= stream_len)
                            .then_some((sh2_off, sh2))
                    } else if let Some((void_start, void_len)) = layout.void_slot {
                        build_synthetic_void_overlay(void_len, &cues_elem)
                            .map(|buf| (void_start, buf))
                    } else {
                        None
                    };
                    if let Some((start, data)) = spec {
                        let ov = Arc::new(SyntheticOverlay::new(start, data));
                        src.overlay = Some(Arc::clone(&ov));
                        synth_overlay = Some(ov);
                        target_seek_secs = cue.time_secs;
                    }
                }
            }
            if let Some(miss_off) = evicted_cue_off {
                self.streaming_io.store(prev_streaming, Ordering::Relaxed);
                controller::CACHE.with(|c| {
                    let mut cache = c.borrow_mut();
                    cache.last_read_offset = prev_read_off;
                    cache.last_seek_offset = prev_seek_off;
                    cache.last_posted_block = prev_posted;
                });
                let len = compute_sub_backfill_range_len(
                    miss_off,
                    prev_read_off,
                    stream_len,
                    self.controller.media_bps,
                );
                return if len > 0 {
                    SubBackfillResult::NeedRange {
                        offset: miss_off,
                        len,
                    }
                } else {
                    SubBackfillResult::Done(0)
                };
            }
            #[cfg(feature = "full")]
            let codecs = &FULL_REGISTRY.codecs;
            #[cfg(not(feature = "full"))]
            let codecs = &CORE_REGISTRY.codecs;
            let mut added = 0usize;
            let open_res = oxideav_mkv::demux::open_typed(Box::new(src), codecs);
            if let Some(ov) = synth_overlay.as_ref() {
                ov.active.store(false, Ordering::Relaxed);
            }
            if let Some(d) = defer.as_ref() {
                d.active.store(false, Ordering::Relaxed);
            }
            if let Ok(mut mkv) = open_res {
                mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
                let seek_stream = self.seek_idx.unwrap_or(si);
                let seek_tb = self
                    .stream_info(seek_stream)
                    .map(|s| s.time_base)
                    .filter(|tb| tb.is_valid())
                    .unwrap_or_else(|| TimeBase::new(1, 1000));
                let sub_tb = self
                    .stream_info(si)
                    .map(|s| s.time_base)
                    .filter(|tb| tb.is_valid())
                    .unwrap_or_else(|| TimeBase::new(1, 1000));
                mkv.set_active_streams(&[si]);
                let _ = mkv.seek_to(seek_stream, seek_tb.ticks_of(target_seek_secs));
                let before_len = self.out_queue.len();
                let mut seen = 0usize;
                while seen < 512 && self.out_queue.len().saturating_sub(before_len) < 16 {
                    let Ok(pkt) = mkv.next_packet() else { break };
                    seen += 1;
                    if pkt.stream_index != si {
                        continue;
                    }
                    let pts_secs = pkt
                        .pts
                        .or(pkt.dts)
                        .map(|t| sub_tb.seconds_of(t))
                        .unwrap_or(from_secs);
                    if pts_secs > to_secs {
                        break;
                    }
                    if pts_secs < from_secs - 5.0 {
                        continue;
                    }
                    self.handle_sub_packet(pkt);
                }
                if self.out_queue.len() > before_len + 16 {
                    self.out_queue.truncate(before_len + 16);
                }
                added = self.out_queue.len().saturating_sub(before_len);
                // Move newly backfilled subtitles to the front so the worker can pop them immediately
                // without waiting for video/audio items ahead of them.
                if added > 0 && before_len > 0 {
                    let mut backfilled = self.out_queue.split_off(before_len);
                    while let Some(item) = backfilled.pop_back() {
                        self.out_queue.push_front(item);
                    }
                }
            }
            self.streaming_io.store(prev_streaming, Ordering::Relaxed);
            controller::CACHE.with(|c| {
                let mut cache = c.borrow_mut();
                cache.last_read_offset = prev_read_off;
                cache.last_seek_offset = prev_seek_off;
                cache.last_posted_block = prev_posted;
            });
            if added == 0 && extra_slice.is_none() {
                let miss = miss_tracker.load(Ordering::Relaxed);
                let min_data_off = self.mkv_layout.map_or(0, |l| l.segment_data_off);
                if miss != u64::MAX && miss >= min_data_off && miss < stream_len {
                    let len = compute_sub_backfill_range_len(
                        miss,
                        prev_read_off,
                        stream_len,
                        self.controller.media_bps,
                    );
                    if len > 0 {
                        return SubBackfillResult::NeedRange { offset: miss, len };
                    }
                }
            }
            SubBackfillResult::Done(added)
        }
    }

    // Holds the current GOP's raw packets un-decoded while the tab is hidden, then replays them cleanly on return.
    fn set_hidden(&mut self, hidden: bool) {
        if self.video_hidden == hidden {
            return;
        }
        self.video_hidden = hidden;
        // AVI picture times need uninterrupted decode, even when there is nothing to draw.
        if self.container == "avi" {
            return;
        }
        if hidden {
            if self.video_mode == VideoOutputMode::Software {
                self.replaying_hidden_gop = false;
                self.hidden_skipped_video = false;
                let pending = std::mem::take(&mut self.hidden_replay_pkts);
                self.controller.hidden_replay_pending = false;
                // Preserve the active visible GOP (already in hidden_gops) plus all queued
                // incremental-replay packets so mid-GOP hides and rapid hide -> show -> hide
                // transitions never drop the active GOP tail or already-demuxed keyframes.
                for pkt in pending {
                    self.hidden_skipped_video = true;
                    self.stash_hidden_gop_packet(pkt);
                }
            }
            return;
        }
        if self.video_mode == VideoOutputMode::WebCodecs {
            while self.hidden_wc_gops.len() >= 2
                && self.hidden_wc_gops[1]
                    .first()
                    .is_some_and(|p| p.pts_secs <= self.client_clock + 0.02)
            {
                if let Some(old) = self.hidden_wc_gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                }
            }
            let replay: Vec<StashedWcPacket> = self.hidden_wc_gops.iter().flatten().cloned().collect();
            while self.hidden_wc_gops.len() > 1 {
                if let Some(old) = self.hidden_wc_gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                }
            }
            if self.hidden_gop_bytes > 12 * 1024 * 1024 {
                self.hidden_wc_gops.clear();
                self.hidden_gop_bytes = 0;
            }
            self.mse_started = false;
            for p in replay {
                if !self.mse_started {
                    if !p.keyframe {
                        continue;
                    }
                    self.mse_started = true;
                }
                self.video_next_pts = p.pts_secs + p.dur;
                self.out_queue.push_back(OutItem::VideoPacket {
                    data: p.data,
                    pts: p.pts_secs,
                    dur: p.dur,
                    keyframe: p.keyframe,
                });
            }
            return;
        }
        if self.video_mode == VideoOutputMode::Software && !self.hidden_skipped_video {
            // No video packets arrived while hidden, so the software decoder is still contiguous.
            while self.hidden_gops.len() > 1 {
                if let Some(old) = self.hidden_gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                }
            }
            if self.hidden_gop_bytes > 12 * 1024 * 1024 {
                self.hidden_gops.clear();
                self.hidden_gop_bytes = 0;
            }
            if let Some(last_pts) = self.controller.last_video_pts {
                let remaining = (last_pts - self.client_clock).max(0.0);
                if self.controller.queued_video_sec > remaining {
                    self.controller.queued_video_sec = remaining;
                }
            }
            return;
        }
        self.hidden_skipped_video = false;
        while self.hidden_gops.len() >= 2
            && self.hidden_gops[1]
                .first()
                .and_then(|p| self.pkt_secs(p))
                .is_some_and(|s| s <= self.client_clock + 0.02)
        {
            if let Some(old) = self.hidden_gops.pop_front() {
                let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
            }
        }
        let hidden = std::mem::take(&mut self.hidden_gops);
        self.hidden_gop_bytes = 0;
        let has_packets = hidden.iter().any(|g| !g.is_empty());
        if !has_packets {
            if self.video_mode == VideoOutputMode::Software {
                self.hidden_replay_pkts.clear();
                self.replaying_hidden_gop = false;
                self.controller.hidden_replay_pending = false;
                self.drop_until_keyframe = true;
                self.video_seeded = false;
            }
            return;
        }
        if self.video_mode == VideoOutputMode::Software {
            if let Some(dec) = self.video_dec.as_mut() {
                drop(dec.flush());
            }
            self.drop_until_keyframe = false;
            self.video_seeded = false;
            self.hidden_replay_pkts.clear();
            let total_pkts: usize = hidden.iter().map(Vec::len).sum();
            self.hidden_replay_pkts.reserve(total_pkts);
            for pkt in hidden.into_iter().flatten() {
                self.hidden_replay_pkts.push_back(pkt);
            }
            self.replaying_hidden_gop = !self.hidden_replay_pkts.is_empty();
            self.controller.hidden_replay_pending = self.replaying_hidden_gop;
            // Clamp any stale pre-hide video queue credit against the live clock so pump() starts
            // decoding the active GOP immediately without waiting for the 250 ms creditTimer tick.
            if let Some(last_pts) = self.controller.last_video_pts {
                let remaining = (last_pts - self.client_clock).max(0.0);
                if self.controller.queued_video_sec > remaining {
                    self.controller.queued_video_sec = remaining;
                }
            }
        }
    }

    /// Drops fully expired leading GOPs from `hidden_replay_pkts` if playback has already moved
    /// past a later queued keyframe while still chewing pre-clock reference frames.
    fn skip_stale_hidden_replay_gops(&mut self) {
        let Some(tb) = self.video_meta.as_ref().map(|vm| vm.time_base) else {
            return;
        };
        let drop_n = Self::stale_hidden_replay_prefix(&self.hidden_replay_pkts, tb, self.client_clock);
        if drop_n > 0 {
            self.hidden_replay_pkts.drain(..drop_n);
            self.hidden_gops.clear();
            self.hidden_gop_bytes = 0;
            if let Some(dec) = self.video_dec.as_mut() {
                drop(dec.flush());
            }
            self.video_seeded = false;
        }
    }

    fn stash_hidden_wc_packet(&mut self, pkt: StashedWcPacket) {
        let (max_gops, max_bytes) = if self.video_hidden {
            (MAX_HIDDEN_GOPS, 64 * 1024 * 1024usize)
        } else {
            (1usize, 12 * 1024 * 1024usize)
        };
        if pkt.keyframe {
            while self.hidden_wc_gops.len() >= 2
                && self.hidden_wc_gops[1]
                    .first()
                    .is_some_and(|p| p.pts_secs <= self.client_clock + 0.02)
            {
                if let Some(old) = self.hidden_wc_gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                }
            }
            if pkt.pts_secs <= self.client_clock + 0.02 {
                self.hidden_wc_gops.clear();
                self.hidden_gop_bytes = 0;
            }
            while self.hidden_wc_gops.len() >= max_gops
                || (self.hidden_wc_gops.len() >= 2 && self.hidden_gop_bytes + pkt.data.len() > max_bytes)
            {
                if let Some(old) = self.hidden_wc_gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                }
            }
            if pkt.data.len() <= max_bytes {
                self.hidden_gop_bytes += pkt.data.len();
                self.hidden_wc_gops.push_back(vec![pkt]);
            }
        } else {
            if self.video_hidden && self.hidden_gop_bytes + pkt.data.len() > max_bytes {
                while self.hidden_wc_gops.len() >= 2
                    && self.hidden_wc_gops[1]
                        .first()
                        .is_some_and(|p| p.pts_secs <= self.client_clock + 0.02)
                {
                    if let Some(old) = self.hidden_wc_gops.pop_front() {
                        let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                        self.hidden_gop_bytes = self.hidden_gop_bytes.saturating_sub(dropped);
                    }
                }
            }
            if let Some(cur) = self.hidden_wc_gops.back()
                && cur.len() < MAX_GOP_PKTS
                && self.hidden_gop_bytes + pkt.data.len() <= max_bytes
            {
                self.hidden_gop_bytes += pkt.data.len();
                if let Some(last) = self.hidden_wc_gops.back_mut() {
                    last.push(pkt);
                }
            } else if !self.video_hidden {
                self.hidden_wc_gops.clear();
                self.hidden_gop_bytes = 0;
            }
        }
    }

    fn pkt_secs(&self, pkt: &Packet) -> Option<f64> {
        let tb = self.video_meta.as_ref()?.time_base;
        pkt.pts.or(pkt.dts).filter(|_| tb.is_valid()).map(|t| tb.seconds_of(t).max(0.0))
    }

    /// Returns how many leading packets in `pkts` belong to already-expired GOPs when the front packet
    /// is still pre-clock (`< client_clock - 0.085`) and a later keyframe is already `<= client_clock + 0.02`.
    fn stale_hidden_replay_prefix(pkts: &VecDeque<Packet>, tb: TimeBase, client_clock: f64) -> usize {
        if !tb.is_valid() || pkts.len() < 2 {
            return 0;
        }
        let pkt_secs = |p: &Packet| p.pts.or(p.dts).map(|t| tb.seconds_of(t).max(0.0));
        let Some(front_secs) = pkts.front().and_then(pkt_secs) else {
            return 0;
        };
        if front_secs + 0.085 >= client_clock {
            return 0;
        }
        let mut latest_key = 0usize;
        for (i, pkt) in pkts.iter().enumerate().skip(1) {
            if pkt.flags.keyframe
                && pkt_secs(pkt).is_some_and(|s| s <= client_clock + 0.02)
            {
                latest_key = i;
            }
        }
        latest_key
    }

    fn stash_sw_gop_packet_inner(
        gops: &mut VecDeque<Vec<Packet>>,
        total_bytes: &mut usize,
        pkt: Packet,
        tb: Option<TimeBase>,
        client_clock: f64,
        hidden: bool,
    ) {
        let (max_gops, max_bytes) = if hidden {
            (MAX_HIDDEN_GOPS, 64 * 1024 * 1024usize)
        } else {
            (1usize, 12 * 1024 * 1024usize)
        };
        let pkt_secs = |p: &Packet| {
            tb.filter(|t| t.is_valid())
                .and_then(|t| p.pts.or(p.dts).map(|ts| t.seconds_of(ts).max(0.0)))
        };
        let prune_expired = |gops: &mut VecDeque<Vec<Packet>>, total_bytes: &mut usize| {
            while gops.len() >= 2
                && gops[1]
                    .first()
                    .and_then(pkt_secs)
                    .is_some_and(|s| s <= client_clock + 0.02)
            {
                if let Some(old) = gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    *total_bytes = total_bytes.saturating_sub(dropped);
                }
            }
        };
        if pkt.flags.keyframe {
            if !hidden {
                gops.clear();
                *total_bytes = 0;
                if pkt.data.len() <= max_bytes {
                    *total_bytes = pkt.data.len();
                    gops.push_back(vec![pkt]);
                }
                return;
            }
            // Audio buffers up to 6.5 s ahead while hidden; short-GOP Blu-ray/VC-1 scenes can
            // emit 15-40+ keyframes in that window, so keep every GOP from the active keyframe
            // at client_clock forward and prune only expired ones.
            prune_expired(gops, total_bytes);
            if pkt_secs(&pkt).is_some_and(|s| s <= client_clock + 0.02) {
                gops.clear();
                *total_bytes = 0;
            }
            while gops.len() >= max_gops
                || (gops.len() >= 2 && *total_bytes + pkt.data.len() > max_bytes)
            {
                if let Some(old) = gops.pop_front() {
                    let dropped: usize = old.iter().map(|p| p.data.len()).sum();
                    *total_bytes = total_bytes.saturating_sub(dropped);
                }
            }
            if pkt.data.len() <= max_bytes {
                *total_bytes += pkt.data.len();
                gops.push_back(vec![pkt]);
            }
        } else {
            if hidden && *total_bytes + pkt.data.len() > max_bytes {
                prune_expired(gops, total_bytes);
            }
            if let Some(cur) = gops.back()
                && cur.len() < MAX_GOP_PKTS
                && *total_bytes + pkt.data.len() <= max_bytes
            {
                *total_bytes += pkt.data.len();
                if let Some(last) = gops.back_mut() {
                    last.push(pkt);
                }
            } else if !hidden {
                gops.clear();
                *total_bytes = 0;
            }
        }
    }

    fn stash_hidden_gop_packet(&mut self, pkt: Packet) {
        let tb = self.video_meta.as_ref().map(|vm| vm.time_base);
        Self::stash_sw_gop_packet_inner(
            &mut self.hidden_gops,
            &mut self.hidden_gop_bytes,
            pkt,
            tb,
            self.client_clock,
            true,
        );
    }

    fn stash_visible_sw_gop_packet(&mut self, pkt: Packet) {
        let tb = self.video_meta.as_ref().map(|vm| vm.time_base);
        Self::stash_sw_gop_packet_inner(
            &mut self.hidden_gops,
            &mut self.hidden_gop_bytes,
            pkt,
            tb,
            self.client_clock,
            false,
        );
    }

    fn flush_audio_accum(&mut self) {
        let frames = self.audio_left.len().min(self.audio_right.len());
        if frames > 0
            && let Some(pts) = self.audio_accum_pts.take()
        {
            let rate = self.audio_accum_rate;
            if self.audio_mse_enabled && self.video_mode == VideoOutputMode::Mse && rate > 0 {
                if frames < flac_fmp4::FLAC_MIN_BLOCK_SAMPLES {
                    if !self.demux_eof {
                        // Hold sub-16-sample fragments until more PCM arrives.
                        self.audio_accum_pts = Some(pts);
                        return;
                    }
                    self.audio_left.resize(flac_fmp4::FLAC_MIN_BLOCK_SAMPLES, 0.0);
                    self.audio_right.resize(flac_fmp4::FLAC_MIN_BLOCK_SAMPLES, 0.0);
                }
                if self.audio_needs_fade_in {
                    apply_audio_fade_in(&mut self.audio_left, &mut self.audio_right, rate);
                    self.audio_needs_fade_in = false;
                }
                if self.audio_mse_init_rate != rate {
                    let init = flac_fmp4::build_flac_fmp4_init(rate, 2, 16);
                    self.audio_mse_init_rate = rate;
                    self.audio_mse_seq = 0;
                    self.audio_mse_next_sample = None;
                    self.out_queue.push_back(OutItem::MseAudioInit { data: init, rate });
                }
                let pts_sample = (pts.max(0.0) * f64::from(rate)).round() as u64;
                let jitter_tol = u64::from((rate / 20).max(1));
                let base_sample = match self.audio_mse_next_sample {
                    Some(expected) if expected.abs_diff(pts_sample) <= jitter_tol => expected,
                    _ => pts_sample,
                };
                let next_seq = self.audio_mse_seq.saturating_add(1);
                let mut seg_buf = self.take_pooled_buf(self.audio_left.len() * 4 + 256);
                if let Some((start, end, count)) = flac_fmp4::build_flac_fmp4_segment_into(
                    next_seq,
                    base_sample,
                    &self.audio_left,
                    &self.audio_right,
                    rate,
                    &mut seg_buf,
                ) {
                    self.audio_mse_seq = next_seq;
                    self.audio_mse_next_sample = Some(base_sample.saturating_add(u64::from(count)));
                    self.out_queue.push_back(OutItem::MseAudioSegment {
                        data: seg_buf,
                        start,
                        end,
                        rate,
                        frames: count,
                    });
                } else {
                    self.recycle_buf(seg_buf);
                }
                self.audio_left.clear();
                self.audio_right.clear();
                return;
            }
            if self.audio_needs_fade_in {
                apply_audio_fade_in(&mut self.audio_left, &mut self.audio_right, rate);
                self.audio_needs_fade_in = false;
            }
            let byte_len = frames * 2 * 4;
            let mut out = self.take_pooled_buf(byte_len);
            ffi::pack_audio_f32(&mut out, &self.audio_left, &self.audio_right);
            self.audio_left.clear();
            self.audio_right.clear();
            self.out_queue.push_back(OutItem::AudioPlanarF32 {
                data: out,
                pts,
                rate,
                frames: frames as u32,
            });
        } else {
            self.audio_left.clear();
            self.audio_right.clear();
        }
    }

    fn push_video_item(&mut self, item: OutItem, pts: f64) {
        self.last_emitted_video_pts = Some(self.last_emitted_video_pts.map_or(pts, |prev| prev.max(pts)));
        self.out_queue.push_back(item);
    }

    fn convert_and_push_video(&mut self, vf: &VideoFrame, pts: f64, w: u32, h: u32, fmt: PixelFormat) {
        if let Some(target) = self.seek_target {
            if pts + 0.025 < target {
                return;
            }
            self.seek_target = None;
        }
        if self.video_hidden || (self.client_clock > 0.25 && pts + 0.085 < self.client_clock) {
            return;
        }
        if self.replaying_hidden_gop
            && self.last_emitted_video_pts.is_some_and(|lp| pts <= lp + 0.005)
        {
            return;
        }
        let wu = w as usize;
        let hu = h as usize;
        let cwu = (wu + 1) / 2;
        let chu = (hu + 1) / 2;
        let y_len = wu * hu;
        let c_len = cwu * chu;
        let total_yuv = y_len + c_len * 2;
        // Use cached stream color unless the decoded picture carries explicit VUI/color overrides
        // or a full-range YUVJ pixel format, avoiding per-frame H.264/HEVC SPS re-parsing.
        let cached_color = self.video_meta.map(|vm| vm.color).unwrap_or_default();
        let is_yuvj = matches!(
            fmt,
            PixelFormat::YuvJ420P | PixelFormat::YuvJ422P | PixelFormat::YuvJ444P
        );
        let frame_color = if vf.color_signal().is_some() || (is_yuvj && !cached_color.full_range) {
            self.video_idx
                .and_then(|vi| self.stream_info(vi))
                .map(|s| resolve_video_color(&s.params, None, vf.color_signal(), Some(fmt)))
                .unwrap_or(cached_color)
        } else {
            cached_color
        };
        let matrix_id = frame_color.matrix_id;
        let full_range = frame_color.full_range;

        if matches!(fmt, PixelFormat::Yuv420P | PixelFormat::YuvJ420P) && vf.planes.len() >= 3 {
            let mut packed = self.take_pooled_buf(total_yuv);
            if pack_plane_8(&vf.planes[0], wu, hu, &mut packed)
                && pack_plane_8(&vf.planes[1], cwu, chu, &mut packed)
                && pack_plane_8(&vf.planes[2], cwu, chu, &mut packed)
                && packed.len() == total_yuv
            {
                self.push_video_item(
                    OutItem::VideoYuv420 {
                        data: packed,
                        pts,
                        w,
                        h,
                        matrix_id,
                        full_range,
                    },
                    pts,
                );
                return;
            }
            self.recycle_buf(packed);
        } else if fmt == PixelFormat::Yuv420P10Le && vf.planes.len() >= 3 {
            let mut packed = self.take_pooled_buf(total_yuv);
            pack_plane_10_to_8(&vf.planes[0], wu, hu, &mut packed);
            pack_plane_10_to_8(&vf.planes[1], cwu, chu, &mut packed);
            pack_plane_10_to_8(&vf.planes[2], cwu, chu, &mut packed);
            if packed.len() == total_yuv {
                self.push_video_item(
                    OutItem::VideoYuv420 {
                        data: packed,
                        pts,
                        w,
                        h,
                        matrix_id,
                        full_range,
                    },
                    pts,
                );
                return;
            }
            self.recycle_buf(packed);
        } else if matches!(fmt, PixelFormat::Yuv422P | PixelFormat::YuvJ422P) && vf.planes.len() >= 3 {
            let mut packed = self.take_pooled_buf(total_yuv);
            if pack_plane_8(&vf.planes[0], wu, hu, &mut packed)
                && subsample_422_chroma(&vf.planes[1], cwu, hu, chu, &mut packed)
                && subsample_422_chroma(&vf.planes[2], cwu, hu, chu, &mut packed)
                && packed.len() == total_yuv
            {
                self.push_video_item(
                    OutItem::VideoYuv420 {
                        data: packed,
                        pts,
                        w,
                        h,
                        matrix_id,
                        full_range,
                    },
                    pts,
                );
                return;
            }
            self.recycle_buf(packed);
        } else if matches!(fmt, PixelFormat::Yuv444P | PixelFormat::YuvJ444P) && vf.planes.len() >= 3 {
            let mut packed = self.take_pooled_buf(total_yuv);
            if pack_plane_8(&vf.planes[0], wu, hu, &mut packed)
                && subsample_444_chroma(&vf.planes[1], wu, hu, cwu, chu, &mut packed)
                && subsample_444_chroma(&vf.planes[2], wu, hu, cwu, chu, &mut packed)
                && packed.len() == total_yuv
            {
                self.push_video_item(
                    OutItem::VideoYuv420 {
                        data: packed,
                        pts,
                        w,
                        h,
                        matrix_id,
                        full_range,
                    },
                    pts,
                );
                return;
            }
            self.recycle_buf(packed);
        }

        #[cfg(feature = "software")]
        {
            let info = FrameInfo::new(fmt, w, h);
            let opts = ConvertOptions::new().with_color_space(frame_color.pixfmt_color_space());
            let converted = oxideav_pixfmt::convert(vf, info, PixelFormat::Rgba, &opts);
            if let Ok(rgba_frame) = converted
                && let Some(plane) = rgba_frame.planes.first()
            {
                let row_bytes = wu * 4;
                let mut tight = self.take_pooled_buf(row_bytes * hu);
                if pack_plane_8(plane, row_bytes, hu, &mut tight) && tight.len() == row_bytes * hu {
                    self.push_video_item(OutItem::VideoRgba { data: tight, pts, w, h }, pts);
                } else {
                    self.recycle_buf(tight);
                }
            }
        }
        #[cfg(not(feature = "software"))]
        {
            let _ = (vf, pts, fmt, frame_color);
        }
    }

    fn handle_video_packet(&mut self, pkt: Packet) {
        let Some(vm) = self.video_meta else { return };
        let tb = vm.time_base;

        if self.video_mode == VideoOutputMode::Mse {
            let Some((framing, kind)) = self.mse_cfg.as_ref().map(|c| (c.framing, c.kind))
            else {
                return;
            };
            let raw_ticks = pkt.pts.or(pkt.dts).unwrap_or(0);
            let pts_secs = if tb.is_valid() { tb.seconds_of(raw_ticks).max(0.0) } else { 0.0 };
            let pts_90k = (pts_secs * f64::from(VIDEO_TIMESCALE)).round() as i64;
            let is_sync = pkt.flags.keyframe;

            if !self.mse_started {
                if !is_sync {
                    return;
                }
                self.mse_started = true;
                self.mse_clock = MseClock::starting_at(pts_90k);
            }
            let data_4byte = to_fmp4_sample_bytes(pkt.data, framing, kind);
            if !data_4byte.is_empty() {
                self.mse_gop.push(GopPacket {
                    pts_90k,
                    sync: is_sync,
                    data_4byte,
                });
            }
            let sps_reorder = self
                .video_idx
                .map_or(0, |vi| self.demuxer.reorder_depth(vi))
                .min(8);
            let (base_min_emit, lookahead) = mse_segment_window(self.mse_seq, sps_reorder);
            let min_emit = effective_mse_min_emit(self.mse_seq, base_min_emit, &self.mse_gop);
            let frame_ticks_90k = self.mse_cfg.as_ref().map_or(0, |c| c.frame_ticks_90k);
            let early_contig_cut = (self.mse_seq <= 3
                && self.mse_gop.len() >= min_emit.max(2)
                && is_contiguous_pts_prefix(&self.mse_gop, self.mse_clock.pts, frame_ticks_90k))
            .then_some(self.mse_gop.len());
            if let Some(emit_n) = find_mse_cut(&self.mse_gop, min_emit, lookahead).or(early_contig_cut) {
                let chunk: Vec<GopPacket> = self.mse_gop.drain(..emit_n).collect();
                let key_ms = chunk
                    .iter()
                    .filter(|p| p.sync)
                    .map(|p| ((p.pts_90k.max(0) as f64) / 90.0).round() as u32)
                    .min()
                    .unwrap_or(u32::MAX);
                self.mse_seq = self.mse_seq.wrapping_add(1);
                let seg_buf = self.mse_seg_buf.take().unwrap_or_default();
                if self.mse_cfg.as_ref().is_some_and(MseVideoConfig::is_dovi_p5)
                    && let Some(bytes) = dovi_p5_params_bytes(&mut self.dovi_p5, &chunk)
                {
                    self.out_queue.push_back(OutItem::DoviP5Params(bytes));
                }
                if let Some(cfg) = self.mse_cfg.as_ref()
                    && let Some((seg, start, end)) = cfg.media_segment_into(
                        self.mse_seq,
                        &chunk,
                        &self.mse_gop,
                        &mut self.mse_clock,
                        seg_buf,
                    )
                {
                    self.out_queue.push_back(OutItem::MseSegment { data: seg, start, end, key_ms });
                }
            }
            return;
        }

        if self.video_mode == VideoOutputMode::WebCodecs {
            let raw_ticks = pkt.pts.or(pkt.dts).unwrap_or(0);
            let pts_secs = if tb.is_valid() { tb.seconds_of(raw_ticks).max(0.0) } else { self.video_next_pts };
            let is_sync = pkt.flags.keyframe;
            let payload = if let Some(cfg) = self.mse_cfg.as_ref() {
                to_fmp4_sample_bytes(pkt.data, cfg.framing, cfg.kind)
            } else {
                pkt.data
            };
            if payload.is_empty() {
                return;
            }
            // Share one allocation between hidden-tab GOP stash and outbound packet (0 memcpy/alloc).
            let shared = Arc::new(payload);
            self.stash_hidden_wc_packet(StashedWcPacket {
                pts_secs,
                dur: vm.frame_dur,
                keyframe: is_sync,
                data: Arc::clone(&shared),
            });
            if self.video_hidden && self.container != "avi" {
                return;
            }
            if !self.mse_started {
                if !is_sync {
                    return;
                }
                self.mse_started = true;
            }
            self.video_next_pts = pts_secs + vm.frame_dur;
            self.out_queue.push_back(OutItem::VideoPacket {
                data: shared,
                pts: pts_secs,
                dur: vm.frame_dur,
                keyframe: is_sync,
            });
            return;
        }

        if self.video_hidden && self.container != "avi" {
            self.hidden_skipped_video = true;
            self.stash_hidden_gop_packet(pkt);
            return;
        }

        let mut pkt_pts_secs = pkt
            .pts
            .or(pkt.dts)
            .filter(|_| tb.is_valid())
            .map(|t| tb.seconds_of(t).max(0.0));

        // Pre-decode recovery when software decode falls behind the clock: drop disposable
        // non-reference pictures first, and skip the rest of the GOP only past 1.5 s of lag.
        if self.drop_until_keyframe {
            if !pkt.flags.keyframe {
                return;
            }
            self.drop_until_keyframe = false;
            self.video_seeded = false;
            self.resume_floor_pts = pkt_pts_secs;
            if let Some(dec) = self.video_dec.as_mut() {
                let _ = dec.flush();
            }
        } else if let Some(est) = pkt_pts_secs {
            // AVI picture times rely on uninterrupted decode; dropping a GOP labels later pictures with earlier times.
            let gop_skip_ok = self.container != "avi" && !self.replaying_hidden_gop;
            let pace = sw_video_pace(
                self.client_clock,
                est,
                pkt.flags.keyframe,
                gop_skip_ok,
                self.seek_target,
                self.resume_floor_pts,
                || match vm.codec_kind {
                    VideoCodecKind::H264 => is_droppable_h264_nonref(&pkt.data, vm.h264_framing),
                    VideoCodecKind::Hevc => is_droppable_hevc_nonref(&pkt.data, vm.h264_framing),
                    _ => false,
                },
            );
            match pace {
                SwVideoPace::Decode => {}
                SwVideoPace::DropDisposable => return,
                SwVideoPace::SkipToKeyframe => {
                    self.drop_until_keyframe = true;
                    return;
                }
            }
        }

        let mut first_frame = None;
        let mut extra_frames = Vec::new();
        let is_avi = self.container == "avi";
        if let Some(dec) = self.video_dec.as_mut() {
            if dec.send_packet(&pkt).is_err() {
                return;
            }
            loop {
                let vf = match dec.receive_frame() {
                    Ok(Frame::Video(vf)) => vf,
                    Ok(_) => continue,
                    _ => break,
                };
                let (w, h) = dec.output_video_dimensions().unwrap_or((vm.width, vm.height));
                let fmt = dec.output_pixel_format().unwrap_or(vm.pixel_format);
                if w == 0 || h == 0 || w > 8192 || h > 8192 {
                    continue;
                }
                let seed_pkt = pkt_pts_secs.take();
                let vf_pts = vf
                    .pts
                    .filter(|_| tb.is_valid())
                    .map(|t| tb.seconds_of(t).max(0.0));
                if !self.video_seeded {
                    self.video_next_pts = vf_pts.or(seed_pkt).unwrap_or_else(|| self.seek_target.unwrap_or(0.0));
                    self.video_seeded = true;
                }
                let pts_secs = if is_avi {
                    match seed_pkt {
                        Some(p) if p + 0.005 >= self.video_next_pts && p <= self.video_next_pts + 0.25 => p,
                        _ => self.video_next_pts,
                    }
                } else {
                    vf_pts
                        .filter(|&s| (s - self.video_next_pts).abs() < 2.0)
                        .or_else(|| seed_pkt.filter(|&s| (s - self.video_next_pts).abs() < 0.5))
                        .unwrap_or(self.video_next_pts)
                };
                self.video_next_pts = pts_secs + vm.frame_dur;
                if !shown_after_resume(&mut self.resume_floor_pts, pts_secs) {
                    continue;
                }
                if first_frame.is_none() {
                    first_frame = Some((vf, pts_secs, w, h, fmt));
                } else {
                    extra_frames.push((vf, pts_secs, w, h, fmt));
                }
            }
        }
        if self.video_mode == VideoOutputMode::Software && !is_avi {
            self.stash_visible_sw_gop_packet(pkt);
        }
        if let Some((vf, pts, w, h, fmt)) = first_frame {
            self.convert_and_push_video(&vf, pts, w, h, fmt);
        }
        for (vf, pts, w, h, fmt) in extra_frames {
            self.convert_and_push_video(&vf, pts, w, h, fmt);
        }
    }

    fn handle_audio_packet(&mut self, pkt: Packet) {
        if let Some(target) = self.audio_seek_target
            && let Some((tb, is_mlp_family)) = self.audio_meta.as_ref().map(|am| (am.time_base, am.is_mlp_family))
        {
            let pkt_secs = pkt
                .pts
                .or(pkt.dts)
                .filter(|_| tb.is_valid())
                .map(|t| tb.seconds_of(t).max(0.0));
            if is_mlp_family {
                if let Some(ps) = pkt_secs
                    && ps + 0.005 < target
                    && self.preseek_mlp_gop.len() < 160
                {
                    let d = &pkt.data;
                    if d.len() >= 32
                        && (u32::from_be_bytes([d[4], d[5], d[6], d[7]]) & 0xffff_fffe)
                            == 0xf872_6fba
                    {
                        self.preseek_mlp_gop.clear();
                    }
                    self.preseek_mlp_gop.push(pkt);
                    return;
                }
                self.audio_seek_target = None;
                let gop = std::mem::take(&mut self.preseek_mlp_gop);
                for g in gop {
                    self.decode_one_audio_packet(g);
                }
            } else if let Some(ps) = pkt_secs {
                // Keep ~80 ms of pre-roll packets before `target` so stateful MDCT codecs
                // (AC-3, E-AC-3, AAC, Opus, Vorbis, DTS) warm their overlap window cleanly.
                if ps + 0.080 < target {
                    return;
                }
                self.audio_seek_target = None;
            }
        }
        self.decode_one_audio_packet(pkt);
    }

    fn emit_decoded_audio_frame(
        &mut self,
        af: &oxideav_core::AudioFrame,
        out_fmt: Option<oxideav_core::AudioFormat>,
        tb: TimeBase,
        pkt_pts: &mut Option<i64>,
    ) {
        let Some(am) = self.audio_meta.as_ref() else { return };
        let af_layout = audio_trim::frame_layout(out_fmt, &am.params, af);
        let format = af_layout.sample_format;
        let rate = af_layout.sample_rate.max(8000);
        let channels = (af_layout.channels as usize).clamp(1, 64);
        let frames = af.samples as usize;

        let pkt_secs = af
            .pts
            .or_else(|| pkt_pts.take())
            .filter(|_| tb.is_valid())
            .map(|t| tb.seconds_of(t).max(0.0));
        let mut pts_discontinuity = false;
        let pts_secs = match (self.audio_next_pts, pkt_secs) {
            (None, Some(s)) => s,
            (None, None) => self.seek_target.unwrap_or(0.0),
            (Some(next), Some(s)) if (s - next).abs() > 0.040 && (s - next).abs() < 30.0 => {
                pts_discontinuity = true;
                s
            }
            (Some(next), _) => next,
        };
        self.audio_next_pts = Some(pts_secs + (frames as f64) / f64::from(rate));
        if let Some(target) = self.seek_target
            && pts_secs + (frames as f64) / f64::from(rate) < target - 0.02
        {
            return;
        }
        if self.video_mode != VideoOutputMode::Software {
            self.seek_target = None;
        }
        let chan_layout = am
            .params
            .resolved_layout()
            .filter(|l| usize::from(l.channel_count()) == channels)
            .unwrap_or_else(|| ChannelLayout::from_count(channels as u16));

        let layout_changed = self
            .audio_mix
            .as_ref()
            .is_some_and(|(prev, _)| *prev != chan_layout);
        if !self.audio_left.is_empty()
            && (self.audio_accum_rate != rate || pts_discontinuity || layout_changed)
        {
            if pts_discontinuity || layout_changed {
                let n = self.audio_left.len();
                let fade = ((self.audio_accum_rate.max(8000) as usize * 3) / 1000).clamp(16, 192).min(n);
                let start = n - fade;
                for i in 0..fade {
                    let t = (i as f32 + 0.5) / (fade as f32);
                    let w = 0.5 * (1.0 + (core::f32::consts::PI * t).cos());
                    self.audio_left[start + i] *= w;
                    self.audio_right[start + i] *= w;
                }
            }
            self.flush_audio_accum();
        }
        if pts_discontinuity || layout_changed {
            self.audio_needs_fade_in = true;
        }
        if self.audio_accum_pts.is_none() {
            self.audio_accum_pts = Some(pts_secs);
            self.audio_accum_rate = rate;
        }
        if self.audio_mix.as_ref().is_none_or(|(prev, _)| *prev != chan_layout) {
            self.audio_mix = Some((chan_layout, StereoMix::new(chan_layout)));
        }
        let Some((_, mixer)) = self.audio_mix.as_ref() else { return };
        mixer.append_frame_planar(af, format, &mut self.audio_left, &mut self.audio_right);

        // Ramp native MSE FLAC segments (32 ms -> 100 ms -> 250 ms -> 500 ms) so TTFF/seek
        // audio stays sub-50 ms while steady-state cuts appendBuffer/postMessage churn 2.5x.
        // WebAudio fallback keeps 32 ms first chunk and 100 ms steady state.
        let flush_thresh = if self.audio_mse_enabled && self.video_mode == VideoOutputMode::Mse {
            let ms = match self.audio_mse_seq {
                0 => 32usize,
                1 => 100usize,
                2 => 250usize,
                _ => 500usize,
            };
            ((rate as usize * ms) / 1000).max(flac_fmp4::FLAC_MIN_BLOCK_SAMPLES)
        } else if self.audio_first_flushed {
            4800
        } else {
            1536
        };
        if self.audio_left.len() >= flush_thresh {
            self.audio_first_flushed = true;
            self.flush_audio_accum();
        }
    }

    fn decode_one_audio_packet(&mut self, pkt: Packet) {
        let Some(dec) = self.audio_dec.as_mut() else { return };
        let Some(am) = self.audio_meta.as_ref() else { return };
        let tb = am.time_base;
        let mut pkt_pts = pkt.pts.or(pkt.dts);
        if dec.send_packet(&pkt).is_err() {
            return;
        }
        let mut first_frame = None;
        let mut extra_frames = Vec::new();
        loop {
            match dec.receive_frame() {
                Ok(Frame::Audio(af)) => {
                    if af.samples > 0 {
                        let out_fmt = dec.output_audio_format();
                        if first_frame.is_none() {
                            first_frame = Some((af, out_fmt));
                        } else {
                            extra_frames.push((af, out_fmt));
                        }
                    }
                }
                Ok(_) => continue,
                _ => break,
            }
        }
        if let Some((af, out_fmt)) = first_frame {
            self.emit_decoded_audio_frame(&af, out_fmt, tb, &mut pkt_pts);
        }
        for (af, out_fmt) in extra_frames {
            self.emit_decoded_audio_frame(&af, out_fmt, tb, &mut pkt_pts);
        }
    }

    fn handle_sub_packet(&mut self, pkt: Packet) {
        let Some((tb, ref codec_id_owned)) = self.sub_meta else { return };
        let codec_id = codec_id_owned.clone();
        let pkt_start = pkt
            .pts
            .or(pkt.dts)
            .map(|t| if tb.is_valid() { tb.seconds_of(t).max(0.0) } else { 0.0 })
            .unwrap_or(0.0);
        let pkt_dur = pkt
            .duration
            .filter(|&d| d > 0)
            .map(|d| if tb.is_valid() { tb.seconds_of(d).max(0.0) } else { 0.0 });

        if matches!(codec_id.as_str(), "ass" | "ssa")
            && let Ok(raw) = std::str::from_utf8(&pkt.data)
        {
            let text_part = if raw.starts_with("Dialogue:") {
                raw.splitn(10, ',').nth(9).unwrap_or(raw)
            } else {
                raw.splitn(9, ',').nth(8).unwrap_or(raw)
            };
            let cleaned = strip_ass_overrides(text_part);
            if !cleaned.is_empty() {
                let end = pkt_start + pkt_dur.unwrap_or(4.0);
                self.out_queue.push_back(OutItem::SubText {
                    text: cleaned.into_bytes(),
                    start: pkt_start,
                    end,
                });
                return;
            }
        }

        let mut sub_items = Vec::new();
        if let Some(dec) = self.sub_dec.as_mut() {
            if dec.send_packet(&pkt).is_err() {
                return;
            }
            loop {
                match dec.receive_frame() {
                    Ok(Frame::Subtitle(cue)) => {
                        if let Some(item) = make_subtitle_cue(&cue, pkt_start, pkt_dur) {
                            sub_items.push(item);
                        }
                    }
                    Ok(Frame::Video(vf)) => {
                        let dur = vf
                            .display_duration()
                            .map(|d| d.as_secs_f64())
                            .or(pkt_dur)
                            .unwrap_or(5.0);
                        if let Some((x, y, w, h, cw, ch, rgba)) = extract_visible_rgba(&vf) {
                            sub_items.push(OutItem::SubBitmap {
                                rgba,
                                start: pkt_start,
                                end: pkt_start + dur,
                                x,
                                y,
                                w,
                                h,
                                cw,
                                ch,
                            });
                        }
                    }
                    Ok(_) => continue,
                    _ => break,
                }
            }
        }
        self.out_queue.extend(sub_items);
    }

    fn flush_eof(&mut self) {
        if self.flushed_eof {
            return;
        }
        self.flushed_eof = true;
        self.flush_audio_accum();
        if self.video_mode == VideoOutputMode::Mse {
            if !self.mse_gop.is_empty()
                && let Some(cfg) = self.mse_cfg.as_ref()
            {
                self.mse_seq = self.mse_seq.wrapping_add(1);
                let gop = std::mem::take(&mut self.mse_gop);
                let key_ms = gop
                    .iter()
                    .filter(|p| p.sync)
                    .map(|p| ((p.pts_90k.max(0) as f64) / 90.0).round() as u32)
                    .min()
                    .unwrap_or(u32::MAX);
                let seg_buf = self.mse_seg_buf.take().unwrap_or_default();
                if cfg.is_dovi_p5()
                    && let Some(bytes) = dovi_p5_params_bytes(&mut self.dovi_p5, &gop)
                {
                    self.out_queue.push_back(OutItem::DoviP5Params(bytes));
                }
                if let Some((seg, start, end)) =
                    cfg.media_segment_into(self.mse_seq, &gop, &[], &mut self.mse_clock, seg_buf)
                {
                    self.out_queue.push_back(OutItem::MseSegment { data: seg, start, end, key_ms });
                }
            }
        } else if self.video_mode == VideoOutputMode::Software {
            let vm = self.video_meta;
            let mut tail_frames = Vec::new();
            if let (Some(dec), Some(vm)) = (self.video_dec.as_mut(), vm) {
                let _ = dec.flush();
                loop {
                    let Ok(Frame::Video(vf)) = dec.receive_frame() else {
                        break;
                    };
                    let (w, h) = dec.output_video_dimensions().unwrap_or((vm.width, vm.height));
                    let fmt = dec.output_pixel_format().unwrap_or(vm.pixel_format);
                    let pts = self.video_next_pts;
                    self.video_next_pts = pts + vm.frame_dur;
                    tail_frames.push((vf, pts, w, h, fmt));
                }
            }
            for (vf, pts, w, h, fmt) in tail_frames {
                self.convert_and_push_video(&vf, pts, w, h, fmt);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_params(
        primaries: ColorPrimaries,
        transfer: TransferCharacteristics,
        matrix: MatrixCoefficients,
        range: ColorRange,
    ) -> CodecParameters {
        let mut p = CodecParameters::video("hevc".into());
        p.width = Some(1920);
        p.height = Some(1080);
        p.color_signal.primaries = primaries;
        p.color_signal.transfer = transfer;
        p.color_signal.matrix = matrix;
        p.color_signal.range = range;
        p
    }

    #[test]
    fn webcodecs_color_space_emits_only_exact_mappings() {
        let bt709 = resolve_video_color(
            &make_params(
                ColorPrimaries::BT709,
                TransferCharacteristics::BT709,
                MatrixCoefficients::BT709,
                ColorRange::Limited,
            ),
            None,
            None,
            None,
        );
        assert_eq!(
            bt709.to_webcodecs_color_space().as_deref(),
            Some(r#"{"primaries":"bt709","transfer":"bt709","matrix":"bt709","fullRange":false}"#)
        );

        let p3 = resolve_video_color(
            &make_params(
                ColorPrimaries::SMPTE_EG432,
                TransferCharacteristics::SMPTE_ST2084,
                MatrixCoefficients::BT2020_NCL,
                ColorRange::Limited,
            ),
            None,
            None,
            None,
        );
        assert!(p3.wide_gamut);
        assert_eq!(
            p3.to_webcodecs_color_space().as_deref(),
            Some(r#"{"primaries":"smpte432","transfer":"pq","matrix":"bt2020-ncl","fullRange":false}"#)
        );

        // Non-representable standards must return None so WebCodecs keeps in-band bitstream VUI.
        for bad in [
            make_params(
                ColorPrimaries::BT2020,
                TransferCharacteristics::SMPTE_ST2084,
                MatrixCoefficients::BT2020_CL,
                ColorRange::Limited,
            ),
            make_params(
                ColorPrimaries(11), // DCI-P3 theater white point != Display-P3 (12)
                TransferCharacteristics::BT709,
                MatrixCoefficients::BT709,
                ColorRange::Limited,
            ),
            make_params(
                ColorPrimaries::SMPTE_ST240,
                TransferCharacteristics::SMPTE_ST240,
                MatrixCoefficients::SMPTE_ST240,
                ColorRange::Limited,
            ),
            make_params(
                ColorPrimaries::BT601_525,
                TransferCharacteristics::BT601,
                MatrixCoefficients::FCC,
                ColorRange::Limited,
            ),
        ] {
            let resolved = resolve_video_color(&bad, None, None, None);
            assert_eq!(resolved.to_webcodecs_color_space(), None);
        }
        // DCI-P3 (11) must not claim Display-P3 wideGamut.
        let dci_p3 = resolve_video_color(
            &make_params(
                ColorPrimaries(11),
                TransferCharacteristics::BT709,
                MatrixCoefficients::BT709,
                ColorRange::Limited,
            ),
            None,
            None,
            None,
        );
        assert!(!dci_p3.wide_gamut);
        let mut dci_manifest = String::new();
        dci_p3.write_manifest_json(&mut dci_manifest);
        assert!(dci_manifest.contains(r#""primaries":"other""#));
        // Untagged streams must not invent nclx tags, and partially tagged streams keep H.273 2 (Unspecified).
        let untagged = resolve_video_color(
            &make_params(
                ColorPrimaries::UNSPECIFIED,
                TransferCharacteristics::UNSPECIFIED,
                MatrixCoefficients::UNSPECIFIED,
                ColorRange::Unspecified,
            ),
            None,
            None,
            None,
        );
        assert_eq!(untagged.exact_nclx(), None);
        let partial = resolve_video_color(
            &make_params(
                ColorPrimaries::BT2020,
                TransferCharacteristics::SMPTE_ST2084,
                MatrixCoefficients::UNSPECIFIED,
                ColorRange::Unspecified,
            ),
            None,
            None,
            None,
        );
        assert_eq!(partial.exact_nclx(), Some((9, 16, 2, false)));
        let mut cfg = MseVideoConfig {
            kind: VideoCodecKind::H264,
            width: 1920,
            height: 1080,
            framing: NalFraming::LengthPrefixed(4),
            container: MseContainer::Fmp4,
            config_box_fourcc: *b"avcC",
            sample_entry_fourcc: *b"avc1",
            config_payload: vec![1, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x28, 0x01, 0x00, 0x04, 0x68, 0xee, 0x3c, 0x80],
            codec_string: "avc1.640028".to_string(),
            frame_ticks_90k: 3750,
            colr_nclx: untagged.exact_nclx(),
            mdcv: None,
            clli: None,
            dovi_config: None,
            pasp: None,
        };
        let init_untagged = build_fmp4_init(&cfg);
        assert!(!init_untagged.windows(4).any(|w| w == b"colr"), "untagged stream must omit colr box");
        assert!(!init_untagged.windows(4).any(|w| w == b"mdcv"), "untagged stream must omit mdcv box");
        assert!(!init_untagged.windows(4).any(|w| w == b"clli"), "untagged stream must omit clli box");
        cfg.colr_nclx = partial.exact_nclx();
        cfg.mdcv = Some([0x33; 24]);
        cfg.clli = Some([0x03, 0xE8, 0x01, 0x90]); // MaxCLL=1000, MaxFALL=400
        cfg.dovi_config = Some(DoviSignal::Record(*b"dvvC", build_dovi_record(8, 6, true, false, true, 1)));
        cfg.pasp = Some((4, 3));
        let init_tagged = build_fmp4_init(&cfg);
        assert!(init_tagged.windows(15).any(|w| w == b"colrnclx\x00\x09\x00\x10\x00\x02\x00"), "tagged stream writes exact colr/nclx box with 2 for unspecified");
        assert!(init_tagged.windows(8).any(|w| w == b"\x00\x00\x00\x20mdcv"), "HDR stream writes 32-byte mdcv box");
        assert!(init_tagged.windows(12).any(|w| w == b"\x00\x00\x00\x0cclli\x03\xe8\x01\x90"), "HDR stream writes 12-byte clli box with MaxCLL=1000 MaxFALL=400");
        assert!(init_tagged.windows(8).any(|w| w == b"\x00\x00\x00\x20dvvC"), "Dolby Vision P8 stream writes 32-byte dvvC box");
        assert!(init_tagged.windows(16).any(|w| w == b"\x00\x00\x00\x10pasp\x00\x00\x00\x04\x00\x00\x00\x03"), "anamorphic stream writes 16-byte pasp box");
    }

    #[test]
    fn profile5_hevc_goes_to_mse_as_plain_hvc1_with_the_carrier_tag() {
        // Chromium rejects a profile 5 dvcC on an hvc1 SourceBuffer; the page shader decodes the IPT carrier instead.
        let mut params = CodecParameters::video("hevc".into());
        params.width = Some(3840);
        params.height = Some(2160);
        params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&build_dovi_record(5, 6, true, false, true, 0)));
        let mut colr_nclx = Some((9, 16, 9, false));
        let (_, _, dovi_config) =
            extract_hdr_and_dovi_boxes(&params, None, NalFraming::LengthPrefixed(4), &[], &mut colr_nclx, false);
        assert_eq!(dovi_config, Some(DoviSignal::P5Shader));
        assert_eq!(colr_nclx, Some((1, 13, 6, true)));

        let cfg = MseVideoConfig {
            kind: VideoCodecKind::Hevc,
            width: 3840,
            height: 2160,
            framing: NalFraming::LengthPrefixed(4),
            container: MseContainer::Fmp4,
            config_box_fourcc: *b"hvcC",
            sample_entry_fourcc: *b"hvc1",
            config_payload: vec![1u8; 23],
            codec_string: "hvc1.2.4.L153.B0".to_string(),
            frame_ticks_90k: 3750,
            colr_nclx,
            mdcv: None,
            clli: None,
            dovi_config,
            pasp: None,
        };
        let init = build_fmp4_init(&cfg);
        assert!(!init.windows(4).any(|w| w == b"dvcC" || w == b"dvvC"), "profile 5 init must not carry a Dolby Vision record");
        assert!(init.windows(15).any(|w| w == b"colrnclx\x00\x01\x00\x0d\x00\x06\x80"), "profile 5 init tags the carrier BT.601 full range");
    }

    #[test]
    fn profile5_hevc_keeps_dvcc_and_pq_tag_for_a_browser_that_decodes_profile_5() {
        // Safari (MediaSource or ManagedMediaSource) decodes profile 5 itself from the dvcC record.
        let record = build_dovi_record(5, 6, true, false, true, 0);
        let mut params = CodecParameters::video("hevc".into());
        params.width = Some(3840);
        params.height = Some(2160);
        params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&record));
        let mut colr_nclx = None;
        let (_, _, dovi_config) =
            extract_hdr_and_dovi_boxes(&params, None, NalFraming::LengthPrefixed(4), &[], &mut colr_nclx, true);
        assert_eq!(dovi_config, Some(DoviSignal::Record(*b"dvcC", record)));
        assert_eq!(colr_nclx, Some((9, 16, 9, false)), "profile 5 keeps the PQ BT.2020 tag");

        let cfg = MseVideoConfig {
            kind: VideoCodecKind::Hevc,
            width: 3840,
            height: 2160,
            framing: NalFraming::LengthPrefixed(4),
            container: MseContainer::Fmp4,
            config_box_fourcc: *b"hvcC",
            sample_entry_fourcc: *b"hvc1",
            config_payload: vec![1u8; 23],
            codec_string: "hvc1.2.4.L153.B0".to_string(),
            frame_ticks_90k: 3750,
            colr_nclx,
            mdcv: None,
            clli: None,
            dovi_config,
            pasp: None,
        };
        assert!(!cfg.is_dovi_p5(), "no shader parameters for a native profile 5 decoder");
        let init = build_fmp4_init(&cfg);
        assert!(init.windows(8).any(|w| w == b"\x00\x00\x00\x20dvcC"), "profile 5 init carries the 32-byte dvcC box");
        assert!(init.windows(15).any(|w| w == b"colrnclx\x00\x09\x00\x10\x00\x09\x00"), "profile 5 init tags PQ BT.2020");
    }

    #[test]
    fn probe_mse_video_extracts_sei_and_mkv_ebml_hdr_and_dovi_boxes() {
        // Build an HEVC Prefix SEI (NAL type 39) carrying SEI 137 (mdcv) and SEI 144 (clli: MaxCLL=1200, MaxFALL=350).
        let mut sei_nal = vec![39 << 1, 1];
        sei_nal.push(137);
        sei_nal.push(24);
        sei_nal.extend_from_slice(&[0x44; 24]);
        sei_nal.push(144);
        sei_nal.push(4);
        sei_nal.extend_from_slice(&[0x04, 0xB0, 0x01, 0x5E]);
        sei_nal.push(0x80);

        let mut keyframe = Vec::with_capacity(4 + sei_nal.len());
        keyframe.extend_from_slice(&(sei_nal.len() as u32).to_be_bytes());
        keyframe.extend_from_slice(&sei_nal);

        let mut params = CodecParameters::video("hevc".into());
        params.width = Some(3840);
        params.height = Some(2160);
        params.options.insert(
            OPT_CONTAINER_DOVI,
            hex_encode(&build_dovi_record(7, 6, true, true, true, 1)),
        );

        let mut colr_nclx = None;
        let (mdcv, clli, dovi_signal) = extract_hdr_and_dovi_boxes(
            &params,
            Some(&keyframe),
            NalFraming::LengthPrefixed(4),
            &[],
            &mut colr_nclx,
            false,
        );
        assert_eq!(mdcv, Some([0x44; 24]));
        assert_eq!(clli, Some([0x04, 0xB0, 0x01, 0x5E]));
        // Profile 7 container record promotes to Profile 8.1 (`dvvC`) and forces PQ BT.2020 `colr`.
        // Only a box record passes: the profile 5 shader signal and no signal both read as None.
        let dovi_config = match &dovi_signal {
            Some(DoviSignal::Record(fourcc, record)) => Some((*fourcc, *record)),
            _ => None,
        };
        assert_eq!(
            dovi_config,
            Some((*b"dvvC", build_dovi_record(8, 6, true, false, true, 1)))
        );
        assert_eq!(colr_nclx, Some((9, 16, 9, false)));

        let cfg = MseVideoConfig {
            kind: VideoCodecKind::Hevc,
            width: 3840,
            height: 2160,
            framing: NalFraming::LengthPrefixed(4),
            container: MseContainer::Fmp4,
            config_box_fourcc: *b"hvcC",
            sample_entry_fourcc: *b"hvc1",
            config_payload: vec![1u8; 23],
            codec_string: "hvc1.2.4.L153.B0".to_string(),
            frame_ticks_90k: 3750,
            colr_nclx,
            mdcv,
            clli,
            dovi_config: dovi_signal,
            pasp: None,
        };
        let init = build_fmp4_init(&cfg);
        assert!(init.windows(32).any(|w| &w[0..8] == b"\x00\x00\x00\x20mdcv" && &w[8..32] == &[0x44; 24]));
        assert!(init.windows(12).any(|w| w == b"\x00\x00\x00\x0cclli\x04\xb0\x01\x5e"));
        assert!(init.windows(8).any(|w| w == b"\x00\x00\x00\x20dvvC"));

        // Remux a Profile 7 STDL access unit ([BL IDR] + [EL UNSPEC63] + [P7 FEL RPU UNSPEC62])
        // and verify emitted fMP4 sample bytes strip EL (63) and convert RPU (62) to CRC-valid Profile 8.1.
        let p7_rpu = dovi_rpu::ParsedRpu {
            profile: 7,
            el_type: Some(dovi_rpu::DoviElType::Fel),
            header: dovi_rpu::RpuHeader {
                rpu_type: 2,
                rpu_format: 18,
                vdr_rpu_profile: 1,
                vdr_rpu_level: 0,
                vdr_seq_info_present_flag: true,
                chroma_resampling_explicit_filter_flag: false,
                chroma_filter_idc: 0,
                coefficient_data_type: 0,
                coefficient_log2_denom: 23,
                coef_len: 23,
                vdr_rpu_normalized_idc: 1,
                bl_video_full_range_flag: false,
                bl_bit_depth_minus8: 2,
                el_bit_depth_minus8: 2,
                ext_mapping_idc: 0,
                vdr_bit_depth_minus8: 4,
                spatial_resampling_filter_flag: false,
                reserved_zero_3bits: 0,
                el_spatial_resampling_filter_flag: true,
                disable_residual_flag: false,
                vdr_dm_metadata_present_flag: true,
                use_prev_vdr_rpu_flag: false,
                prev_vdr_rpu_id: 0,
            },
            mapping: Some(dovi_rpu::RpuMapping {
                vdr_rpu_id: 0,
                mapping_color_space: 0,
                mapping_chroma_format_idc: 0,
                num_x_partitions_minus1: 0,
                num_y_partitions_minus1: 0,
                curves: [
                    dovi_rpu::ComponentCurve::identity_p81(),
                    dovi_rpu::ComponentCurve::identity_p81(),
                    dovi_rpu::ComponentCurve::identity_p81(),
                ],
                nlq_pred_pivots: Some([0, 1023]),
                nlq: Some(dovi_rpu::RpuNlq {
                    nlq_offset: [512, 512, 512],
                    vdr_in_max_int: [1, 1, 1],
                    vdr_in_max_frac: [0, 0, 0],
                    dz_slope_int: [0, 0, 0],
                    dz_slope_frac: [1 << 21, 1 << 21, 1 << 21],
                    dz_threshold_int: [0, 0, 0],
                    dz_threshold_frac: [0, 0, 0],
                }),
            }),
            dm_data: Some(dovi_rpu::VdrDmPayload {
                compressed: false,
                affected_dm_metadata_id: 0,
                current_dm_metadata_id: 0,
                scene_refresh_flag: 1,
                ycc_to_rgb_coef: [9574, 0, 13802, 9574, -1540, -5348, 9574, 17610, 0],
                ycc_to_rgb_offset: [16_777_216, 134_217_728, 134_217_728],
                rgb_to_lms_coef: [7222, 8771, 390, 2654, 12430, 1300, 0, 422, 15962],
                signal_eotf: 65535,
                signal_eotf_param0: 0,
                signal_eotf_param1: 0,
                signal_eotf_param2: 0,
                signal_bit_depth: 12,
                signal_color_space: 0,
                signal_chroma_format: 0,
                signal_full_range_flag: 1,
                source_min_pq: 62,
                source_max_pq: 3079,
                source_diagonal: 42,
                cmv29_blocks: vec![dovi_rpu::ExtBlockRaw {
                    length_bytes: 5,
                    level: 1,
                    payload_bytes: vec![0x00, 0x3E, 0x0C, 0x07, 0x04],
                }],
                cmv40_blocks: Some(vec![dovi_rpu::ExtBlockRaw {
                    length_bytes: 10,
                    level: 8,
                    payload_bytes: vec![0, 0x08, 0x00, 0x08, 0x00, 0x08, 0x00, 0, 0, 0],
                }]),
                trailing_bits: Vec::new(),
            }),
            crc32: 0,
        };
        let p7_rpu_nal = p7_rpu.encode_hevc_unspec62_nal();
        let bl_nal = [0x26u8, 0x01, 0xAF, 0x12, 0x34];
        let el_nal = [0x7Eu8, 0x01, 0x26, 0x09, 0xDE, 0xAD];
        let mut stdl_pkt = Vec::new();
        for nal in [bl_nal.as_slice(), el_nal.as_slice(), p7_rpu_nal.as_slice()] {
            stdl_pkt.extend_from_slice(&(nal.len() as u32).to_be_bytes());
            stdl_pkt.extend_from_slice(nal);
        }
        let emitted = to_fmp4_sample_bytes(stdl_pkt, NalFraming::LengthPrefixed(4), VideoCodecKind::Hevc);
        let emitted_nals = iter_framed_nals(&emitted, NalFraming::LengthPrefixed(4));
        assert_eq!(emitted_nals.len(), 2, "EL (63) stripped while BL (19) and RPU (62) remain");
        assert_eq!(emitted_nals[0], bl_nal.as_slice());
        assert_eq!((emitted_nals[1][0] >> 1) & 0x3F, 62);
        let emitted_rpu = dovi_rpu::parse_rpu_rbsp(&dovi_rpu::unescape_rbsp(&emitted_nals[1][2..]))
            .expect("valid CRC-verified Profile 8.1 RPU in emitted fMP4 sample");
        assert_eq!(emitted_rpu.profile, 8);
        assert!(emitted_rpu.header.disable_residual_flag);
        assert!(!emitted_rpu.header.el_spatial_resampling_filter_flag);
    }

    #[test]
    fn audio_soft_knee_limiter_nonfinite_guard_and_fade_in() {
        // Identity below and at 0.95 knee.
        for x in [-0.95f32, -0.5, 0.0, 0.25, 0.95] {
            assert_eq!(ffi::soft_limit_f32(x), x);
        }
        // C1 continuity across the knee (slope == 1.0 at 0.95+).
        let eps = 1e-4f32;
        let y_knee = ffi::soft_limit_f32(0.95);
        let y_plus = ffi::soft_limit_f32(0.95 + eps);
        let slope = (y_plus - y_knee) / eps;
        assert!((slope - 1.0).abs() < 0.01, "expected C1 slope ~1.0 at knee, got {slope}");
        // Smooth compression above knee, strictly bounded in [-1.0, 1.0] and odd-symmetric.
        let y1 = ffi::soft_limit_f32(1.0);
        assert!((y1 - 0.975).abs() < 1e-6, "expected 0.975 at 1.0, got {y1}");
        assert_eq!(ffi::soft_limit_f32(-1.0), -y1);
        let y_hot = ffi::soft_limit_f32(4.0);
        assert!(y_hot > 0.99 && y_hot < 1.0, "expected (0.99, 1.0), got {y_hot}");
        assert!(ffi::soft_limit_f32(f32::MAX) <= 1.0);
        // NaN and ±Inf map to 0.0 (never full-scale ±1.0 click spikes).
        assert_eq!(ffi::soft_limit_f32(f32::NAN), 0.0);
        assert_eq!(ffi::soft_limit_f32(f32::INFINITY), 0.0);
        assert_eq!(ffi::soft_limit_f32(f32::NEG_INFINITY), 0.0);

        // StereoMix planar F32P path applies soft-knee + NaN/±Inf -> 0.0.
        let mixer = StereoMix::new(ChannelLayout::from_count(2));
        let l_samples = [0.5f32, 1.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -2.0];
        let r_samples = [-0.5f32, -1.0, f32::INFINITY, f32::NAN, 3.0, 0.95];
        let mut p0 = Vec::with_capacity(l_samples.len() * 4);
        let mut p1 = Vec::with_capacity(r_samples.len() * 4);
        for s in l_samples {
            p0.extend_from_slice(&s.to_le_bytes());
        }
        for s in r_samples {
            p1.extend_from_slice(&s.to_le_bytes());
        }
        let af = oxideav_core::AudioFrame {
            data: vec![p0, p1],
            samples: l_samples.len() as u32,
            pts: Some(0),
        };
        let mut out_l = Vec::new();
        let mut out_r = Vec::new();
        assert_eq!(mixer.append_frame_planar(&af, SampleFormat::F32P, &mut out_l, &mut out_r), 6);
        assert_eq!(out_l[0], 0.5);
        assert!((out_l[1] - 0.975).abs() < 1e-6);
        assert_eq!(out_l[2], 0.0);
        assert_eq!(out_l[3], 0.0);
        assert_eq!(out_l[4], 0.0);
        assert!(out_l[5] < -0.99 && out_l[5] > -1.0);
        assert_eq!(out_r[2], 0.0);
        assert_eq!(out_r[3], 0.0);
        assert_eq!(out_r[5], 0.95);

        // Post-seek 4 ms fade-in @ 48 kHz (192 samples): |y[0]| < 0.02, monotonic ramp to 1.0.
        let mut fade_l = vec![0.8f32; 512];
        let mut fade_r = vec![-0.8f32; 512];
        apply_audio_fade_in(&mut fade_l, &mut fade_r, 48_000);
        assert!(fade_l[0].abs() < 0.02, "first faded sample must start near zero: {}", fade_l[0]);
        assert!(fade_r[0].abs() < 0.02);
        assert!(fade_l[96] > 0.35 && fade_l[96] < 0.45, "midpoint around half gain: {}", fade_l[96]);
        assert_eq!(fade_l[192], 0.8, "samples after 4 ms ramp are untouched");
        assert_eq!(fade_r[192], -0.8);
    }

    #[test]
    fn parse_mkv_segment_data_offset_handles_known_unknown_and_intervening_void() {
        // 1. Standard EBML header + known-size 8-byte Segment size VINT.
        let mut ebml_body = Vec::new();
        ebml_bytes(&mut ebml_body, 0x4282, b"matroska");
        let mut hdr = Vec::new();
        ebml_bytes(&mut hdr, 0x1A45_DFA3, &ebml_body);
        let seg_start = hdr.len();
        hdr.extend_from_slice(&0x1853_8067u32.to_be_bytes());
        hdr.extend_from_slice(&[0x01, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00]); // 8-byte known size
        let expected = hdr.len() as u64;
        assert_eq!(parse_mkv_segment_data_offset(&hdr), Some(expected));

        // 2. Unknown-size Segment (`0x01 FF FF FF FF FF FF FF`, standard FFmpeg streaming layout).
        let mut unknown = hdr[..seg_start].to_vec();
        unknown.extend_from_slice(&0x1853_8067u32.to_be_bytes());
        unknown.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        assert_eq!(parse_mkv_segment_data_offset(&unknown), Some(expected));

        // 3. Intervening Void element between EBML Header and Segment.
        let mut with_void = hdr[..seg_start].to_vec();
        ebml_bytes(&mut with_void, 0xEC, &[0u8; 10]);
        with_void.extend_from_slice(&0x1853_8067u32.to_be_bytes());
        with_void.push(0xFF); // 1-byte unknown size
        assert_eq!(parse_mkv_segment_data_offset(&with_void), Some(with_void.len() as u64));

        // 4. Non-EBML / truncated inputs return None.
        assert_eq!(parse_mkv_segment_data_offset(b"ftypisom"), None);
        assert_eq!(parse_mkv_segment_data_offset(&hdr[..seg_start + 4]), None);
    }

    #[test]
    fn mse_seq_zero_emits_two_frames_with_monotonic_dts_and_pts_across_b_pyramids() {
        let mk = |pts_frame: i64, sync: bool| GopPacket {
            pts_90k: pts_frame * 3750,
            sync,
            data_4byte: vec![0, 0, 0, 2, 0x26, 0x01],
        };

        // 1. I-P-P-P (`sps_reorder = 0`): mse_seq == 0 needs only 2 + 2 = 4 frames and emits 2 frames (83 ms >= 40 ms).
        let (min0, la0) = mse_segment_window(0, 0);
        assert_eq!((min0, la0), (2, 2));
        let ippp: Vec<GopPacket> = (0..4).map(|i| mk(i, i == 0)).collect();
        let cut0 = find_mse_cut(&ippp, min0, la0).expect("4 I-P frames must emit 2-frame Seg 0");
        assert_eq!(cut0, 2);
        let mut clock = MseClock::default();
        let (_seg0, s0, e0) = build_fmp4_segment(1, &ippp[..cut0], &ippp[cut0..], 3750, &mut clock).unwrap();
        assert!((s0 - 0.0).abs() < 1e-6);
        assert!((e0 - (2.0 * 3750.0 / 90_000.0)).abs() < 1e-6, "exact 2-frame duration");
        assert_eq!(clock.pts, 2 * 3750);

        // 2. Blu-ray HEVC B-pyramid (`sps_reorder = 2`: 0, 3, 1, 2, 6, 4, 5):
        //    must NOT cut inside the first mini-GOP; cuts cleanly at k=4 with exact end_dts = 4*3750.
        let (min_b2, la_b2) = mse_segment_window(0, 2);
        assert_eq!((min_b2, la_b2), (2, 2));
        let b2_order = [0, 3, 1, 2, 6, 4, 5, 9, 7, 8];
        let mut gop = Vec::new();
        let mut cut_at = None;
        for (idx, &p) in b2_order.iter().enumerate() {
            gop.push(mk(p, idx == 0));
            if let Some(k) = find_mse_cut(&gop, min_b2, la_b2) {
                cut_at = Some((idx + 1, k));
                break;
            }
        }
        assert_eq!(cut_at, Some((6, 4)), "I-B-B-P cuts at k=4 after 6 frames (vs 8 previously)");
        let mut clock2 = MseClock::default();
        let (_seg0, s0, e0) = build_fmp4_segment(1, &gop[..4], &gop[4..], 3750, &mut clock2).unwrap();
        assert_eq!(s0, 0.0);
        assert_eq!(clock2.pts, 4 * 3750, "exact next mini-GOP PTS 4");
        assert!((e0 - (4.0 * 3750.0 / 90_000.0)).abs() < 1e-6);

        // 3. 4-frame B-pyramid (`sps_reorder = 3`: 0, 4, 2, 1, 3, 8, 6, 5, 7):
        //    lookahead automatically expands to 3 so end_dts = 5*3750 is exact with zero overlap.
        let (min_b3, la_b3) = mse_segment_window(0, 3);
        assert_eq!((min_b3, la_b3), (2, 3));
        let b3_order = [0, 4, 2, 1, 3, 8, 6, 5, 7];
        let mut gop3 = Vec::new();
        let mut cut3 = None;
        for (idx, &p) in b3_order.iter().enumerate() {
            gop3.push(mk(p, idx == 0));
            if let Some(k) = find_mse_cut(&gop3, min_b3, la_b3) {
                cut3 = Some((idx + 1, k));
                break;
            }
        }
        assert_eq!(cut3, Some((8, 5)));
        let mut clock3 = MseClock::default();
        let (_s, _st, end3) = build_fmp4_segment(1, &gop3[..5], &gop3[5..], 3750, &mut clock3).unwrap();
        assert_eq!(clock3.pts, 5 * 3750, "exact next mini-GOP PTS 5");
        assert!((end3 - (5.0 * 3750.0 / 90_000.0)).abs() < 1e-6);
    }

    #[test]
    fn mse_segment_window_ramps_smoothly_and_contiguous_prefix_cuts_at_mini_gop() {
        // Verify smooth geometric ramp with no 24-frame cliff at mse_seq == 4.
        let mut prev_emit = 0usize;
        for seq in 0..=10 {
            let (min_emit, la) = mse_segment_window(seq, 3);
            assert!(min_emit >= prev_emit, "min_emit should be monotonic at seq={seq}");
            assert!(min_emit <= 12, "steady-state min_emit capped at 12 frames (got {min_emit} at seq={seq})");
            assert!(min_emit + la <= 18, "window size capped at 18 frames (got {} at seq={seq})", min_emit + la);
            prev_emit = min_emit;
        }
        assert_eq!(mse_segment_window(4, 3), (6, 4), "seq 4 bridges smoothly at (6, 4) instead of (16, 8)");

        // 4-frame Blu-ray HEVC B-pyramid [0, 4, 2, 1, 3] is gap-free at frame 5 (saves 3 trailing frames / ~1.4 MiB).
        let mk = |pts_frame: i64| GopPacket {
            pts_90k: pts_frame * 3750,
            sync: pts_frame == 0,
            data_4byte: vec![0, 0, 0, 2, 0x26, 0x01],
        };
        let b3_partial: Vec<GopPacket> = [0, 4, 2, 1].into_iter().map(mk).collect();
        assert!(!is_contiguous_pts_prefix(&b3_partial, 0, 3750), "missing frame 3 must NOT cut early");
        let b3_complete: Vec<GopPacket> = [0, 4, 2, 1, 3].into_iter().map(mk).collect();
        assert!(is_contiguous_pts_prefix(&b3_complete, 0, 3750), "gap-free 5-frame mini-GOP cuts at frame 5");
    }

    #[test]
    fn build_fmp4_segment_into_reserves_exact_without_2x_overshoot() {
        // Start with a 3.1 MiB buffer and grow to a 4.5 MiB 4K segment: Vec::reserve would double
        // to 6.2 MiB (> 6 MiB old recycle cap), causing per-segment talc churn. reserve_exact keeps
        // capacity exact at total_bytes (well under the 8 MiB recycle cap).
        let seed = Vec::with_capacity(3_100_000);
        let pkt = GopPacket {
            pts_90k: 0,
            sync: true,
            data_4byte: vec![0xAB; 4_500_000],
        };
        let mut clock = MseClock::default();
        let (seg, _s, _e) = build_fmp4_segment_into(1, &[pkt], &[], 3750, &mut clock, seed).unwrap();
        assert_eq!(seg.capacity(), seg.len(), "reserve_exact must avoid 2x capacity overshoot");
        assert!(seg.capacity() < 5_000_000, "capacity must stay tight around 4.5 MiB, got {}", seg.capacity());
    }

    #[test]
    fn compute_sub_backfill_range_len_bounds_evicted_cluster_span() {
        // 4K stream: demuxer 10 MiB ahead of evicted cluster -> fetch exact 10 MiB gap.
        assert_eq!(
            compute_sub_backfill_range_len(100_000_000, 110_485_760, 50_000_000_000, 8_000_000.0),
            10_485_760
        );
        // Very wide gap (e.g. 40 MiB burst) clamps to 16 MiB cap so OOB fetch stays fast and lean.
        assert_eq!(
            compute_sub_backfill_range_len(100_000_000, 140_000_000, 50_000_000_000, 10_000_000.0),
            16 * 1024 * 1024
        );
        // Tiny gap clamps up to 2 MiB floor (or remaining stream length near EOF).
        assert_eq!(
            compute_sub_backfill_range_len(100_000_000, 100_500_000, 50_000_000_000, 2_000_000.0),
            2 * 1024 * 1024
        );
        assert_eq!(
            compute_sub_backfill_range_len(49_999_000_000, -1, 50_000_000_000, 8_000_000.0),
            1_000_000
        );
    }

    #[test]
    fn effective_mse_min_emit_caps_steady_4k_segments_by_byte_budget() {
        let mk_pkt = |pts: i64, size: usize| GopPacket {
            pts_90k: pts,
            sync: pts == 0,
            data_4byte: vec![0x55; size],
        };
        // Low-bitrate 12-frame GOP (< 1.5 MiB total) keeps the full 12-frame steady window.
        let small_gop: Vec<GopPacket> = (0..12).map(|i| mk_pkt(i * 3750, 64 * 1024)).collect();
        assert_eq!(effective_mse_min_emit(10, 12, &small_gop), 12);

        // Heavy 4K burst (>= 1.5 MiB across queued frames) cuts steady min_emit to 4 frames.
        let heavy_gop: Vec<GopPacket> = (0..6).map(|i| mk_pkt(i * 3750, 300 * 1024)).collect();
        assert_eq!(effective_mse_min_emit(10, 12, &heavy_gop), 4);

        // Startup ramp (mse_seq < 4) keeps its small base window untouched.
        assert_eq!(effective_mse_min_emit(2, 4, &heavy_gop), 4);
    }

    #[test]
    fn stale_hidden_replay_prefix_skips_only_expired_preclock_gops() {
        let tb = TimeBase::new(1, 1000);
        let mk = |ms: i64, key: bool| {
            let mut p = Packet::new(0, tb, vec![0x00, 0x01]);
            p.pts = Some(ms);
            p.flags.keyframe = key;
            p
        };
        let pkts: VecDeque<Packet> = VecDeque::from([
            mk(600_000, true),
            mk(600_500, false),
            mk(601_000, true),
            mk(601_500, false),
            mk(602_000, true),
        ]);
        // Clock inside GOP 0 (600.4s) -> keep GOP 0.
        assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 600.4), 0);
        // Clock moved past GOP 1 keyframe (601.1s) while front is still 600.0s -> skip to idx 2.
        assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 601.1), 2);
        // Clock moved past GOP 2 keyframe (602.05s) -> skip straight to idx 4.
        assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 602.05), 4);
        // Once front has caught up to visible clock (600.05s), never skip ahead.
        assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 600.05), 0);
    }

    #[test]
    fn stash_sw_gop_retains_more_than_12_short_gops_without_evicting_active() {
        let tb = TimeBase::new(1, 1000);
        let mk = |ms: i64, key: bool, len: usize| {
            let mut p = Packet::new(0, tb, vec![0x11; len]);
            p.pts = Some(ms);
            p.flags.keyframe = key;
            p
        };
        let mut gops = VecDeque::new();
        let mut bytes = 0usize;
        // Simulate 22 short 0.30s Blu-ray VC-1 GOPs across 39.9s..46.5s (audio lookahead = 6.5s)
        // while client_clock sits inside GOP 0 at 40.05s. None of the active/future GOPs may evict.
        for g in 0..22 {
            let base = 39_900 + g * 300;
            WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(base, true, 120_000), Some(tb), 40.05, true);
            for f in 1..7 {
                WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(base + f * 42, false, 60_000), Some(tb), 40.05, true);
            }
        }
        assert_eq!(gops.len(), 22, "all 22 short GOPs across 6.5s lookahead stay retained");
        assert_eq!(gops.front().and_then(|g| g.first()).and_then(|p| p.pts), Some(39_900));
    }

    #[test]
    fn stash_sw_gop_visible_to_hidden_keeps_active_gop_tail_and_never_clears_on_cap() {
        let tb = TimeBase::new(1, 1000);
        let mk = |ms: i64, key: bool, len: usize| {
            let mut p = Packet::new(0, tb, vec![0x22; len]);
            p.pts = Some(ms);
            p.flags.keyframe = key;
            p
        };
        let mut gops = VecDeque::new();
        let mut bytes = 0usize;
        // Visible playback decodes frames 0..3 of GOP at 19.18s.
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180, true, 100_000), Some(tb), 19.0, false);
        for f in 1..4 {
            WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180 + f * 42, false, 50_000), Some(tb), 19.0, false);
        }
        assert_eq!(gops.len(), 1);
        assert_eq!(gops[0].len(), 4);

        // Tab hides mid-GOP: remaining tail frames 4..7 append cleanly instead of dropping.
        for f in 4..8 {
            WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180 + f * 42, false, 50_000), Some(tb), 19.0, true);
        }
        // Next GOP at 19.77s arrives behind it.
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_770, true, 100_000), Some(tb), 19.0, true);
        assert_eq!(gops.len(), 2);
        assert_eq!(gops[0].len(), 8, "mid-GOP hide retains full pre-hide GOP plus hidden tail");
        assert_eq!(gops[1][0].pts, Some(19_770));

        // Non-keyframe overflow while hidden must NOT wipe the already-stashed active GOP prefix.
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_812, false, 70 * 1024 * 1024), Some(tb), 19.0, true);
        assert_eq!(gops.len(), 2, "oversized hidden non-keyframe must not clear valid active GOPs");
        assert_eq!(gops[0][0].pts, Some(19_180));
    }

    #[test]
    fn slow_software_decode_drops_disposable_pictures_before_skipping_the_gop() {
        use SwVideoPace::*;
        let pace = |pts: f64, keyframe: bool, disposable: bool, gop_skip_ok: bool| {
            sw_video_pace(10.0, pts, keyframe, gop_skip_ok, None, None, || disposable)
        };
        // 200 ms late: the disposable B picture goes, the reference picture is still decoded.
        assert_eq!(pace(9.80, false, true, true), DropDisposable);
        assert_eq!(pace(9.80, false, false, true), Decode);
        // On time: nothing is dropped.
        assert_eq!(pace(10.05, false, true, true), Decode);
        // 1.6 s late: the rest of the GOP goes, and decode resumes at the keyframe.
        assert_eq!(pace(8.40, false, false, true), SkipToKeyframe);
        assert_eq!(pace(8.40, true, false, true), Decode);
        // Containers whose times need uninterrupted decode (AVI) never skip a GOP.
        assert_eq!(pace(8.40, false, false, false), Decode);
        assert_eq!(pace(8.40, false, true, false), DropDisposable);
    }

    #[test]
    fn leading_pictures_after_a_gop_skip_are_never_shown() {
        use SwVideoPace::*;
        // The skip resumed at an open-GOP keyframe shown at 20.0 s; the decoder is ahead of
        // the 19.9 s clock, so nothing is late.
        let mut floor = Some(20.0);
        let pace = |pts: f64, disposable: bool, floor: Option<f64>| {
            sw_video_pace(19.9, pts, false, true, None, floor, || disposable)
        };
        // A disposable leading picture references the discarded GOP: it is not decoded.
        assert_eq!(pace(19.958, true, floor), DropDisposable);
        // A reference leading picture must still be decoded (later pictures may list it) ...
        assert_eq!(pace(19.917, false, floor), Decode);
        // ... but it is never shown.
        assert!(!shown_after_resume(&mut floor, 19.917));
        assert_eq!(floor, Some(20.0));
        // The keyframe and the pictures after it show normally and clear the gate.
        assert!(shown_after_resume(&mut floor, 20.0));
        assert_eq!(floor, None);
        assert!(shown_after_resume(&mut floor, 20.042));
        assert_eq!(pace(20.042, true, floor), Decode);
    }
}

