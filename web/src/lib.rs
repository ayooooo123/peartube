//! Browser media engine. Only `ffi` and `abi` may use unsafe Rust.
#![deny(unsafe_code)]

mod abi;
mod audio;
mod color;
mod controller;
mod decode_order;
mod dovi_p5;
mod dovi_rpu;
mod ffi;
mod flac_fmp4;
mod hdr;
mod mkv;
mod mse;
mod nal;
mod range_source;
mod registry;
mod subtitles;
mod video;

use audio::StereoMix;
use color::{ResolvedVideoColor, resolve_video_color};
use mkv::{MkvLayout, SeekCue};
use mse::{MseVideoConfig, to_fmp4_sample_bytes};
use registry::open_decoder;
use video::{SwVideoPace, is_disposable, pack_plane_8, pack_plane_10_to_8, shown_after_resume,
            subsample_422_chroma, subsample_444_chroma, sw_video_pace};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use oxideav_core::{ChannelLayout, CodecParameters, Decoder, Frame, Packet, PixelFormat, StreamInfo,
                   TimeBase, VideoFrame};
#[cfg(feature = "software")]
use oxideav_pixfmt::{ConvertOptions, FrameInfo};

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

pub(crate) fn video_pack_for_codec(codec_id: &str) -> Option<&'static str> {
    match codec_id {
        "h264" => Some("h264"),
        "h265" | "hevc" => Some("h265"),
        "vp9" | "vp8" => Some("vp9"),
        "av1" => Some("av1"),
        _ => None,
    }
}

const VIDEO_TIMESCALE: u32 = 90_000;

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

struct ActiveAudioMeta {
    time_base: TimeBase,
    params: CodecParameters,
    is_mlp_family: bool,
}

pub const OPT_CONTAINER_DOVI: &str = "container.dovi_record";
pub const OPT_CONTAINER_MDCV: &str = "container.hdr_mdcv";
pub const OPT_CONTAINER_CLLI: &str = "container.hdr_clli";

struct GopPacket {
    pts_90k: i64,
    sync: bool,
    data_4byte: Vec<u8>,
}

// 90 kHz ticks. Both clocks must stay monotonic as reorder depth changes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct MseClock {
    pts: i64,
    dts: i64,
    // Decode lead only grows, even across segment boundaries.
    lead: i64,
}

impl MseClock {
    fn starting_at(pts_90k: i64) -> Self {
        Self { pts: pts_90k, dts: 0, lead: 0 }
    }
}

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

// Bound steady-state segment bytes without slowing startup.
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

// Cut only where all following PTS exceed the prefix maximum, unless the GOP hits its cap.
fn find_mse_cut(gop: &[GopPacket], min_emit: usize, lookahead: usize) -> Option<usize> {
    let n = gop.len();
    if n < min_emit + lookahead {
        return None;
    }
    let mut cut = min_emit;
    let mut prefix_max = gop[..cut].iter().map(|p| p.pts_90k).max().unwrap_or(i64::MIN);
    let mut seen_max = prefix_max;
    for (i, packet) in gop.iter().enumerate().skip(min_emit) {
        seen_max = seen_max.max(packet.pts_90k);
        if packet.pts_90k <= prefix_max {
            // Every earlier cut would leave this picture behind a later presentation time.
            cut = i + 1;
            prefix_max = seen_max;
        }
    }
    if cut <= n - lookahead && prefix_max < i64::MAX {
        return Some(cut);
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
    let start_secs = (sorted_pts[0] as f64) / (VIDEO_TIMESCALE as f64);
    let next_pts = sorted_pts.get(gop.len()).copied();
    let slots = &mut sorted_pts[..gop.len()];
    let mut prev = clock.pts - 1;
    for slot in slots.iter_mut() {
        *slot = (*slot).max(prev + 1).max(0);
        prev = *slot;
    }
    let last_slot = prev;
    let end_slot = next_pts
        .filter(|&n| n > last_slot)
        .unwrap_or_else(|| last_slot + frame_90k.max(1));
    // A reordered picture shows before its slot; run decode times behind the slots by the
    // largest such lead so far, so no picture shows before it decodes.
    let lead = gop
        .iter()
        .zip(slots.iter())
        .map(|(p, &slot)| slot - p.pts_90k.max(0))
        .fold(clock.lead, i64::max);
    // Where the lead does not fit above the previous decode time (at the very start of a stream,
    // or when it grew in this segment) those few samples get one-tick decode steps until it is
    // reached.
    let mut floor = clock.dts;
    for slot in slots.iter_mut() {
        *slot = (*slot - lead).max(floor);
        floor = *slot + 1;
    }
    let dts = slots;
    let end_dts = (end_slot - lead).max(floor);
    // The next segment may start decoding before `end_dts`: the lead can still grow, and
    // `end_slot` is a guess when no lookahead shows the next picture.
    *clock = MseClock { pts: end_slot, dts: floor, lead };

    let base_decode_time = dts[0] as u64;

    let end_secs = (end_slot as f64) / (VIDEO_TIMESCALE as f64);
    let moof_body_size = 16 + 64 + gop.len() * 16;
    let moof_size = 8 + moof_body_size;
    let payload_bytes: usize = gop.iter().map(|p| p.data_4byte.len()).sum();
    let mdat_size = 8 + payload_bytes;
    let data_offset = (moof_size + 8) as i32;

    let total_bytes = moof_size + mdat_size;
    out.clear();
    if out.capacity() < total_bytes {
        // Free the old allocation before growing WASM linear memory.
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

// The worker reads this C layout directly after pt_step_fast.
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
            && let Some(s) = self.stream_info(vi)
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
            let meta = ActiveVideoMeta {
                time_base: tb,
                width: s.params.width.unwrap_or(0),
                height: s.params.height.unwrap_or(0),
                pixel_format: s.params.pixel_format.unwrap_or(PixelFormat::Yuv420P),
                frame_dur,
                codec_kind,
                h264_framing,
                color,
            };
            if self.video_mode == VideoOutputMode::Software {
                self.video_dec = open_decoder(&s.params);
            }
            self.video_meta = Some(meta);
        }
    }

    fn rebuild_audio_decoder(&mut self) {
        self.audio_dec = None;
        self.audio_meta = None;
        self.audio_mix = None;
        self.dec_audio_idx = self.audio_idx;
        if let Some(ai) = self.audio_idx
            && let Some(s) = self.stream_info(ai)
        {
            let meta = ActiveAudioMeta {
                time_base: s.time_base,
                params: s.params.clone(),
                is_mlp_family: matches!(s.params.codec_id.as_str(), "truehd" | "mlp"),
            };
            self.audio_dec = open_decoder(&meta.params);
            self.audio_meta = Some(meta);
        }
    }

    fn rebuild_decoders(&mut self) {
        self.reset_stream_playback_state();
        self.rebuild_video_decoder();
        self.rebuild_audio_decoder();
        self.rebuild_sub_decoder();
    }

    fn reset_decoders_for_seek(&mut self) {
        self.reset_stream_playback_state();

        let video_reuse = self.dec_video_idx == self.video_idx
            && self.dec_video_mode == self.video_mode
            && (self.video_idx.is_none()
                || (self.video_meta.is_some()
                    && (self.video_mode != VideoOutputMode::Software || self.video_dec.is_some())));
        if !video_reuse || self.video_dec.as_mut().is_some_and(|dec| dec.reset().is_err()) {
            self.rebuild_video_decoder();
        }

        let audio_reuse = self.dec_audio_idx == self.audio_idx
            && (self.audio_idx.is_none() || (self.audio_meta.is_some() && self.audio_dec.is_some()));
        if !audio_reuse || self.audio_dec.as_mut().is_some_and(|dec| dec.reset().is_err()) {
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
        if !sub_reuse || self.sub_dec.as_mut().is_some_and(|dec| dec.reset().is_err()) {
            self.rebuild_sub_decoder();
        }
    }

    fn clamp_queued_video(&mut self) {
        if let Some(last_pts) = self.controller.last_video_pts {
            let remaining = (last_pts - self.client_clock).max(0.0);
            if self.controller.queued_video_sec > remaining {
                self.controller.queued_video_sec = remaining;
            }
        }
    }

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
                // Re-hiding during replay must retain the active GOP and all queued packets.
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
            self.mse_started = false;
            for p in self.hidden_wc_gops.iter().flatten() {
                if !self.mse_started {
                    if !p.keyframe {
                        continue;
                    }
                    self.mse_started = true;
                }
                self.video_next_pts = p.pts_secs + p.dur;
                self.out_queue.push_back(OutItem::VideoPacket {
                    data: Arc::clone(&p.data),
                    pts: p.pts_secs,
                    dur: p.dur,
                    keyframe: p.keyframe,
                });
            }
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
            self.clamp_queued_video();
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
            self.clamp_queued_video();
        }
    }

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
            // Dense short-GOP streams can fit dozens of keyframes in the audio lookahead.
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

        if vf.planes.len() >= 3 && matches!(fmt,
            PixelFormat::Yuv420P | PixelFormat::YuvJ420P | PixelFormat::Yuv420P10Le
            | PixelFormat::Yuv422P | PixelFormat::YuvJ422P | PixelFormat::Yuv444P | PixelFormat::YuvJ444P
        ) {
            let mut packed = self.take_pooled_buf(total_yuv);
            let ok = if fmt == PixelFormat::Yuv420P10Le {
                pack_plane_10_to_8(&vf.planes[0], wu, hu, &mut packed);
                for plane in &vf.planes[1..3] {
                    pack_plane_10_to_8(plane, cwu, chu, &mut packed);
                }
                true
            } else {
                pack_plane_8(&vf.planes[0], wu, hu, &mut packed)
                    && vf.planes[1..3].iter().all(|plane| match fmt {
                        PixelFormat::Yuv422P | PixelFormat::YuvJ422P => {
                            subsample_422_chroma(plane, cwu, hu, chu, &mut packed)
                        }
                        PixelFormat::Yuv444P | PixelFormat::YuvJ444P => {
                            subsample_444_chroma(plane, wu, hu, cwu, chu, &mut packed)
                        }
                        _ => pack_plane_8(plane, cwu, chu, &mut packed),
                    })
            };
            if ok && packed.len() == total_yuv {
                self.push_video_item(
                    OutItem::VideoYuv420 { data: packed, pts, w, h, matrix_id, full_range },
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
            let cut = find_mse_cut(&self.mse_gop, min_emit, lookahead).or_else(|| {
                let ticks = self.mse_cfg.as_ref()?.frame_ticks_90k;
                (self.mse_seq <= 3
                    && self.mse_gop.len() >= min_emit.max(2)
                    && is_contiguous_pts_prefix(&self.mse_gop, self.mse_clock.pts, ticks))
                    .then_some(self.mse_gop.len())
            });
            if let Some(count) = cut {
                self.emit_mse_segment(count);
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
                || is_disposable(&pkt.data, vm.h264_framing, vm.codec_kind),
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

        let is_avi = self.container == "avi";
        if let Some(dec) = self.video_dec.as_mut() && dec.send_packet(&pkt).is_err() {
            return;
        }
        while let Some(dec) = self.video_dec.as_mut() {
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
            self.convert_and_push_video(&vf, pts_secs, w, h, fmt);
        }
        if self.video_mode == VideoOutputMode::Software && !is_avi {
            self.stash_visible_sw_gop_packet(pkt);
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

    fn emit_mse_segment(&mut self, count: usize) {
        let Some(cfg) = self.mse_cfg.as_ref() else { return };
        let (chunk, lookahead) = self.mse_gop.split_at(count);
        let key_ms = chunk.iter()
            .filter(|p| p.sync)
            .map(|p| (p.pts_90k.max(0) as f64 / 90.0).round() as u32)
            .min()
            .unwrap_or(u32::MAX);
        self.mse_seq = self.mse_seq.wrapping_add(1);
        if cfg.is_dovi_p5() && let Some(bytes) = dovi_p5_params_bytes(&mut self.dovi_p5, chunk) {
            self.out_queue.push_back(OutItem::DoviP5Params(bytes));
        }
        let seg_buf = self.mse_seg_buf.take().unwrap_or_default();
        if let Some((data, start, end)) = cfg.media_segment_into(
            self.mse_seq, chunk, lookahead, &mut self.mse_clock, seg_buf,
        ) {
            self.out_queue.push_back(OutItem::MseSegment { data, start, end, key_ms });
        }
        self.mse_gop.drain(..count);
    }

    fn flush_eof(&mut self) {
        if self.flushed_eof {
            return;
        }
        self.flushed_eof = true;
        self.flush_audio_accum();
        if self.video_mode == VideoOutputMode::Mse {
            if !self.mse_gop.is_empty() {
                self.emit_mse_segment(self.mse_gop.len());
            }
        } else if self.video_mode == VideoOutputMode::Software {
            if let (Some(dec), Some(vm)) = (self.video_dec.as_mut(), self.video_meta) {
                let _ = dec.flush();
                while let Some(dec) = self.video_dec.as_mut() {
                    let Ok(Frame::Video(vf)) = dec.receive_frame() else { break };
                    let (w, h) = dec.output_video_dimensions().unwrap_or((vm.width, vm.height));
                    let fmt = dec.output_pixel_format().unwrap_or(vm.pixel_format);
                    let pts = self.video_next_pts;
                    self.video_next_pts = pts + vm.frame_dur;
                    self.convert_and_push_video(&vf, pts, w, h, fmt);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;

