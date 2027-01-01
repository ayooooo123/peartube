//! Worker C ABI. Pointers are valid only for the documented buffer lifetime.
#![allow(unsafe_code)]

use super::*;
use crate::mkv::*;
use crate::mse::probe_mse_video;
use crate::range_source::*;
use crate::registry::*;
use crate::subtitles::SubBackfillResult;
use oxideav_core::{Demuxer, Error as AvError, MediaType, PROBE_SCORE_EXTENSION, ProbeData, RuntimeContext};
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::Ordering;

mod cache;
mod playback;
mod seek;

#[unsafe(no_mangle)]
pub extern "C" fn pt_alloc(len: usize) -> *mut u8 {
    ffi::alloc_buf(len)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        unsafe { ffi::drop_vec(ptr, len) };
    }
}

/// Writes one Profile 5 RPU in the `doviP5Params` step layout.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_dovi_p5_params(ptr: *const u8, len: usize) -> usize {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let nal = unsafe { core::slice::from_raw_parts(ptr, len) };
    let mut data_4byte = Vec::with_capacity(4 + len);
    data_4byte.extend_from_slice(&(len as u32).to_be_bytes());
    data_4byte.extend_from_slice(nal);
    let pkt = GopPacket { pts_90k: 0, sync: true, data_4byte };
    let bytes = dovi_p5_params_bytes(&mut dovi_p5::P5Tracker::default(), &[pkt]).unwrap_or_default();
    STATE.with(|c| {
        let mut st = c.borrow_mut();
        st.out_buf = OutBytes::Owned(bytes);
        st.out_buf.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_json_ptr() -> *const u8 {
    STATE.with(|c| c.borrow().json_buf.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_json_len() -> usize {
    STATE.with(|c| c.borrow().json_buf.len())
}

pub const STEP_NEED_BYTES: i32 = -3;
pub const STEP_NEEDS_FULL: i32 = -2;
pub const STEP_EOF: i32 = 0;
pub const STEP_MSE_INIT: i32 = 1;
pub const STEP_MSE_SEGMENT: i32 = 2;
pub const STEP_VIDEO_RGBA: i32 = 3;
pub const STEP_AUDIO_PLANAR_F32: i32 = 4;
pub const STEP_SUB_TEXT: i32 = 5;
pub const STEP_SUB_BITMAP: i32 = 6;
pub const STEP_VIDEO_YUV420: i32 = 7;
pub const STEP_VIDEO_PACKET: i32 = 8;
pub const STEP_YIELD: i32 = 9;
pub const STEP_YIELD_BLOCK: i32 = 10;
pub const STEP_MSE_AUDIO_INIT: i32 = 11;
pub const STEP_MSE_AUDIO_SEGMENT: i32 = 12;
pub const STEP_DOVI_P5_PARAMS: i32 = 13;

pub const MODE_SOFTWARE: i32 = 0;
pub const MODE_MSE: i32 = 1;
pub const MODE_WEBCODECS: i32 = 2;

#[unsafe(no_mangle)]
pub extern "C" fn pt_abi_json() -> usize {
    let pf_in_flight = controller::PREFETCH_IN_FLIGHT;
    let pf_lookahead = controller::PREFETCH_LOOKAHEAD_BLOCKS;
    let max_cache_blocks = controller::MAX_CACHE_BLOCKS;
    let tier = ENGINE_TIER;
    STATE.with(|c| {
        let mut st = c.borrow_mut();
        st.json_buf = format!(
            r#"{{"tier":"{tier}","step":{{"needBytes":{STEP_NEED_BYTES},"needsFull":{STEP_NEEDS_FULL},"eof":{STEP_EOF},"mseInit":{STEP_MSE_INIT},"mseSegment":{STEP_MSE_SEGMENT},"mseAudioInit":{STEP_MSE_AUDIO_INIT},"mseAudioSegment":{STEP_MSE_AUDIO_SEGMENT},"doviP5Params":{STEP_DOVI_P5_PARAMS},"videoRgba":{STEP_VIDEO_RGBA},"audioPlanarF32":{STEP_AUDIO_PLANAR_F32},"subText":{STEP_SUB_TEXT},"subBitmap":{STEP_SUB_BITMAP},"videoYuv420":{STEP_VIDEO_YUV420},"videoPacket":{STEP_VIDEO_PACKET},"yield":{STEP_YIELD},"yieldBlock":{STEP_YIELD_BLOCK}}},"mode":{{"software":{MODE_SOFTWARE},"mse":{MODE_MSE},"webcodecs":{MODE_WEBCODECS}}},"limits":{{"maxHiddenGops":{MAX_HIDDEN_GOPS},"maxGopPkts":{MAX_GOP_PKTS},"prefetchInFlight":{pf_in_flight},"prefetchLookahead":{pf_lookahead},"maxCacheBlocks":{max_cache_blocks}}}}}"#
        ).into_bytes();
        st.json_buf.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_step_slot_ptr() -> *const u8 {
    STATE.with(|c| core::ptr::from_ref(&c.borrow().step_slot).cast::<u8>())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_ptr() -> *const u8 {
    STATE.with(|c| c.borrow().out_buf.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_len() -> usize {
    STATE.with(|c| c.borrow().out_buf.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_pts() -> f64 {
    STATE.with(|c| c.borrow().out_pts)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_dur() -> f64 {
    STATE.with(|c| c.borrow().out_dur)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_w() -> u32 {
    STATE.with(|c| c.borrow().out_w)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_h() -> u32 {
    STATE.with(|c| c.borrow().out_h)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_x() -> i32 {
    STATE.with(|c| c.borrow().out_x)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_y() -> i32 {
    STATE.with(|c| c.borrow().out_y)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_cw() -> u32 {
    STATE.with(|c| c.borrow().out_cw)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_ch() -> u32 {
    STATE.with(|c| c.borrow().out_ch)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_rate() -> u32 {
    STATE.with(|c| c.borrow().out_rate)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_out_samples() -> u32 {
    STATE.with(|c| c.borrow().out_samples)
}

#[inline]
fn is_would_block_err(err: &AvError) -> bool {
    matches!(err, AvError::Io(ioe) if ioe.kind() == io::ErrorKind::WouldBlock)
        || controller::CACHE.with(|c| c.borrow().had_miss())
}

const MKV_ID_SEEK_HEAD: u32 = 0x114D_9B74;
const MKV_ID_CUES: u32 = 0x1C53_BB6B;

#[cfg(feature = "lite")]
fn mkv_cues_for_stream(
    mkv: &oxideav_mkv::demux::MkvDemuxer,
    target_stream: Option<u32>,
) -> Vec<SeekCue> {
    let target_tn = target_stream.and_then(|si| {
        mkv.segments()
            .first()?
            .track_map()
            .iter()
            .find(|&&(_, sidx)| sidx == Some(si))
            .map(|&(tn, _)| tn)
    });
    extract_mkv_seek_cues(mkv, target_tn)
}

#[cfg(feature = "lite")]
fn extract_mp4_seek_cues(mp4: &oxideav_mp4::demux::Mp4Demuxer) -> Vec<SeekCue> {
    let streams = mp4.streams();
    let target = streams
        .iter()
        .find(|s| s.params.media_type == MediaType::Video)
        .or_else(|| streams.iter().find(|s| s.params.media_type == MediaType::Audio));
    let Some(stream) = target else {
        return Vec::new();
    };
    let tb = stream.time_base;
    if !tb.is_valid() {
        return Vec::new();
    }
    let is_video = stream.params.media_type == MediaType::Video;
    let samples = mp4.samples(stream.index);
    let mut cues = Vec::new();
    let mut last_kept_secs = f64::NEG_INFINITY;
    for s in samples {
        if !s.sync || s.size == 0 {
            continue;
        }
        let time_secs = tb.seconds_of(s.composition_time).max(0.0);
        if !time_secs.is_finite() {
            continue;
        }
        // Thin dense cue indexes to bound memory on all-intra and audio-only streams.
        if (!is_video || cues.len() >= 8192) && (time_secs - last_kept_secs) < 0.5 {
            continue;
        }
        cues.push(SeekCue {
            time_secs,
            cluster_off: s.offset,
            rel_pos: 0,
        });
        last_kept_secs = time_secs;
    }
    cues.sort_unstable_by(|a, b| {
        a.time_secs
            .total_cmp(&b.time_secs)
            .then_with(|| a.cluster_off.cmp(&b.cluster_off))
    });
    cues.dedup_by(|b, a| (a.time_secs - b.time_secs).abs() < 1e-6);
    cues
}

#[cfg(feature = "lite")]
fn extract_mkv_layout(
    mkv: &oxideav_mkv::demux::MkvDemuxer,
    probe_buf: &[u8],
) -> Option<MkvLayout> {
    let seg = mkv.segments().first()?;
    let segment_data_off = seg.data_offset();
    let timecode_scale_ns = seg.timestamp_scale_ns().max(1);
    let first_v = mkv
        .streams()
        .iter()
        .find(|s| s.params.media_type == MediaType::Video)
        .map(|s| s.index);
    let first_a = mkv
        .streams()
        .iter()
        .find(|s| s.params.media_type == MediaType::Audio)
        .map(|s| s.index);
    let track_num_for = |si: u32| -> Option<u64> {
        seg.track_map()
            .iter()
            .find(|&&(_, sidx)| sidx == Some(si))
            .map(|&(tn, _)| tn)
    };
    let video_track_num = first_v.and_then(track_num_for).unwrap_or(0);
    let seek_track_num = first_v
        .or(first_a)
        .and_then(track_num_for)
        .unwrap_or_else(|| video_track_num.max(1));
    let (first_cluster_probe, void_slot) = scan_mkv_pre_cluster_layout(probe_buf, segment_data_off);
    let first_cluster_off = first_cluster_probe;
    let min_post_cluster = first_cluster_off.unwrap_or(segment_data_off);
    let mut cues_seek_off = None;
    let mut secondary_seek_head_off = None;
    for se in mkv.seek_entries() {
        if !se.has_position() {
            continue;
        }
        let abs = segment_data_off.saturating_add(se.seek_position());
        match se.seek_id() {
            Some(MKV_ID_CUES) if cues_seek_off.is_none() && abs >= min_post_cluster => {
                cues_seek_off = Some(abs);
            }
            Some(MKV_ID_SEEK_HEAD)
                if secondary_seek_head_off.is_none()
                    && abs >= min_post_cluster
                    && abs > segment_data_off + 64 =>
            {
                secondary_seek_head_off = Some(abs);
            }
            _ => {}
        }
    }
    Some(MkvLayout {
        segment_data_off,
        timecode_scale_ns,
        video_track_num,
        seek_track_num,
        cues_seek_off,
        secondary_seek_head_off,
        first_cluster_off,
        void_slot,
    })
}

fn wrap_demuxer(inner: Box<dyn Demuxer>) -> Box<decode_order::DecodeOrderDemuxer> {
    decode_order::wrap(hevc_packets::wrap(inner))
}

// Index seeks must land on the preceding MKV cluster, not an estimated byte offset.
fn open_demuxer_fast(
    ctx: &RuntimeContext,
    name: &str,
    mut src: HttpRangeSource,
    probe_buf: &[u8],
) -> oxideav_core::Result<(
    Box<decode_order::DecodeOrderDemuxer>,
    Option<u64>,
    Vec<SeekCue>,
    Option<MkvLayout>,
)> {
    #[cfg(feature = "lite")]
    if matches!(name, "matroska" | "webm") {
        let streaming = Arc::clone(&src.streaming);
        if src.len > DEFER_TAIL_CUTOFF {
            let defer = Arc::new(DeferTailState::new(DEFER_TAIL_CUTOFF));
            src.defer_tail = Some(Arc::clone(&defer));
            let res = oxideav_mkv::demux::open_typed(Box::new(src), &ctx.codecs);
            defer.active.store(false, Ordering::Relaxed);
            if let Err(e) = &res
                && is_would_block_err(e)
            {
                return Err(res.err().unwrap());
            }
            if let Ok(mut mkv) = res
                && !mkv.streams().is_empty()
            {
                let first_v = mkv
                    .streams()
                    .iter()
                    .find(|s| s.params.media_type == MediaType::Video)
                    .map(|s| s.index);
                let cues = mkv_cues_for_stream(&mkv, first_v);
                let layout = extract_mkv_layout(&mkv, probe_buf);
                mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
                let deferred = defer.recorded_offset().or_else(|| {
                    cues.is_empty()
                        .then(|| {
                            layout
                                .and_then(|l| l.cues_seek_off)
                                .filter(|&off| off >= DEFER_TAIL_CUTOFF)
                        })
                        .flatten()
                });
                return Ok((
                    wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>),
                    deferred,
                    cues,
                    layout,
                ));
            }
            // Fallback for rare MKVs whose Tracks/Info live at EOF: retry without deferral.
            let full_src = HttpRangeSource::new(streaming);
            let mut mkv = oxideav_mkv::demux::open_typed(Box::new(full_src), &ctx.codecs)?;
            let first_v = mkv
                .streams()
                .iter()
                .find(|s| s.params.media_type == MediaType::Video)
                .map(|s| s.index);
            let cues = mkv_cues_for_stream(&mkv, first_v);
            let layout = extract_mkv_layout(&mkv, probe_buf);
            mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
            return Ok((
                wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>),
                None,
                cues,
                layout,
            ));
        }
        let mut mkv = oxideav_mkv::demux::open_typed(Box::new(src), &ctx.codecs)?;
        let first_v = mkv
            .streams()
            .iter()
            .find(|s| s.params.media_type == MediaType::Video)
            .map(|s| s.index);
        let cues = mkv_cues_for_stream(&mkv, first_v);
        let layout = extract_mkv_layout(&mkv, probe_buf);
        mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
        return Ok((
            wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>),
            None,
            cues,
            layout,
        ));
    }
    #[cfg(feature = "lite")]
    if name == "mp4" {
        let mp4 = oxideav_mp4::demux::open_typed(Box::new(src), &ctx.codecs)?;
        let cues = extract_mp4_seek_cues(&mp4);
        return Ok((
            wrap_demuxer(Box::new(mp4) as Box<dyn Demuxer>),
            None,
            cues,
            None,
        ));
    }
    let _ = probe_buf;
    ctx.containers
        .open_demuxer(name, Box::new(src), &ctx.codecs)
        .map(|d| (wrap_demuxer(d), None, Vec::new(), None))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_open(ext_ptr: *const u8, ext_len: usize) -> i32 {
    let ext_hint = if !ext_ptr.is_null() && ext_len > 0 {
        let slice = unsafe { ffi::bytes(ext_ptr, ext_len) };
        std::str::from_utf8(slice).ok().map(str::to_ascii_lowercase)
    } else {
        None
    };

    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.session = None;
        let native_dovi_p5 = st.native_dovi_p5;
        controller::CACHE.with(|c| c.borrow_mut().clear_miss());
        let core_ctx = &*CORE_REGISTRY;
        let streaming_io = Arc::new(AtomicBool::new(false));
        let mut src = HttpRangeSource::new(Arc::clone(&streaming_io));
        if src.len == 0 {
            return set_json_error(&mut st, "Stream has zero bytes");
        }
        let init_probe_len = (4 * 1024).min(src.len as usize);
        let mut probe_buf = vec![0u8; init_probe_len];
        let mut read_n = 0usize;
        while read_n < probe_buf.len() {
            match src.read(&mut probe_buf[read_n..]) {
                Ok(0) => break,
                Ok(n) => read_n += n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return STEP_NEED_BYTES,
                Err(e) => return set_json_error(&mut st, &format!("Probe read error: {e}")),
            }
        }
        probe_buf.truncate(read_n);
        if let Err(e) = src.seek(SeekFrom::Start(0)) {
            return set_json_error(&mut st, &format!("Probe rewind error: {e}"));
        }

        let mut opened: Option<(
            String,
            Box<decode_order::DecodeOrderDemuxer>,
            Option<u64>,
            Vec<SeekCue>,
            Option<MkvLayout>,
        )> = None;
        if let Some(fast_name) = fast_probe_container(&probe_buf) {
            if matches!(fast_name, "matroska" | "webm") {
                let mkv_probe_len = (64 * 1024).min(src.len as usize);
                if probe_buf.len() < mkv_probe_len
                    && src.seek(SeekFrom::Start(probe_buf.len() as u64)).is_ok()
                {
                    let old_len = probe_buf.len();
                    probe_buf.resize(mkv_probe_len, 0);
                    let mut got = old_len;
                    while got < mkv_probe_len {
                        match src.read(&mut probe_buf[got..]) {
                            Ok(0) => break,
                            Ok(n) => got += n,
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                                return STEP_NEED_BYTES;
                            }
                            Err(_) => break,
                        }
                    }
                    probe_buf.truncate(got);
                    let _ = src.seek(SeekFrom::Start(0));
                }
            }
            match open_demuxer_fast(core_ctx, fast_name, src, &probe_buf) {
                Ok((d, deferred_tail, cues, layout)) => {
                    opened = Some((fast_name.to_string(), d, deferred_tail, cues, layout));
                }
                Err(e) if is_would_block_err(&e) => return STEP_NEED_BYTES,
                Err(_) => {
                    #[cfg(feature = "full")]
                    {
                        let full_ctx = &*FULL_REGISTRY;
                        let src2 = HttpRangeSource::new(Arc::clone(&streaming_io));
                        match open_demuxer_fast(full_ctx, fast_name, src2, &probe_buf) {
                            Ok((d, deferred_tail, cues, layout)) => {
                                opened = Some((fast_name.to_string(), d, deferred_tail, cues, layout));
                            }
                            Err(e) if is_would_block_err(&e) => return STEP_NEED_BYTES,
                            Err(_) => {}
                        }
                    }
                    #[cfg(not(feature = "full"))]
                    if matches!(fast_name, "avi" | "ogg" | "flv" | "wav" | "flac") {
                        return set_needs_full_error(&mut st, "Container requires full codec engine");
                    }
                }
            }
        }

        let (container, mut demuxer, deferred_tail_offset, seek_cues, mut mkv_layout) =
            if let Some(ok) = opened {
                ok
            } else {
                let mut src = HttpRangeSource::new(Arc::clone(&streaming_io));
                let full_probe_len = (256 * 1024).min(src.len as usize);
                if probe_buf.len() < full_probe_len {
                    if src.seek(SeekFrom::Start(probe_buf.len() as u64)).is_ok() {
                        let old_len = probe_buf.len();
                        probe_buf.resize(full_probe_len, 0);
                        let mut got = old_len;
                        while got < full_probe_len {
                            match src.read(&mut probe_buf[got..]) {
                                Ok(0) => break,
                                Ok(n) => got += n,
                                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                                    return STEP_NEED_BYTES;
                                }
                                Err(_) => break,
                            }
                        }
                        probe_buf.truncate(got);
                    }
                }
                if let Err(e) = src.seek(SeekFrom::Start(0)) {
                    return set_json_error(&mut st, &format!("Probe rewind error: {e}"));
                }
                let probe_data = ProbeData {
                    buf: &probe_buf,
                    ext: ext_hint.as_deref(),
                };
                let pick_container = |ctx: &RuntimeContext| -> Option<String> {
                    let candidates = ctx.containers.probe_candidates(&probe_data);
                    let by_ext = ext_hint
                        .as_deref()
                        .and_then(|e| ctx.containers.container_for_extension(e));
                    match (candidates.first(), by_ext) {
                        (Some(c), _) if c.score >= PROBE_SCORE_EXTENSION => Some(c.name.to_string()),
                        (_, Some(name)) => Some(name.to_string()),
                        (Some(c), _) => Some(c.name.to_string()),
                        _ => None,
                    }
                };
                let core_open = if let Some(name) = pick_container(core_ctx) {
                    match open_demuxer_fast(core_ctx, &name, src, &probe_buf) {
                        Ok((d, dt, cues, layout)) => Some((name, d, dt, cues, layout)),
                        Err(e) if is_would_block_err(&e) => return STEP_NEED_BYTES,
                        Err(_) => None,
                    }
                } else {
                    None
                };
                if let Some(ok) = core_open {
                    ok
                } else {
                    #[cfg(feature = "full")]
                    {
                        let full_ctx = &*FULL_REGISTRY;
                        let src2 = HttpRangeSource::new(Arc::clone(&streaming_io));
                        let Some(container) = pick_container(full_ctx) else {
                            return set_json_error(&mut st, "Unsupported media container");
                        };
                        let (d, dt, cues, layout) =
                            match open_demuxer_fast(full_ctx, &container, src2, &probe_buf) {
                                Ok(ok) => ok,
                                Err(e) if is_would_block_err(&e) => return STEP_NEED_BYTES,
                                Err(e) => {
                                    return set_json_error(
                                        &mut st,
                                        &format!("Demuxer error ({container}): {e}"),
                                    );
                                }
                            };
                        (container, d, dt, cues, layout)
                    }
                    #[cfg(not(feature = "full"))]
                    {
                        return set_needs_full_error(&mut st, "Container requires full codec engine");
                    }
                }
            };

        let mut streams: Vec<StreamInfo> = demuxer.streams().iter().take(256).cloned().collect();
        let mut first_video: Option<u32> = None;
        let mut first_audio: Option<u32> = None;
        let mut tracks_json = String::with_capacity(256);
        tracks_json.push('[');
        let mut track_count = 0usize;
        for s in &mut streams {
            let kind = match s.params.media_type {
                MediaType::Video => {
                    if first_video.is_none() {
                        first_video = Some(s.index);
                        if container == "matroska" || container == "webm" {
                            enrich_mkv_hdr_from_probe(&probe_buf, &mut s.params);
                        }
                    }
                    "video"
                }
                MediaType::Audio => {
                    if first_audio.is_none() {
                        first_audio = Some(s.index);
                    }
                    "audio"
                }
                MediaType::Subtitle => "subtitle",
                _ => continue,
            };
            if track_count > 0 {
                tracks_json.push(',');
            }
            track_count += 1;
            use std::fmt::Write;
            let _ = write!(tracks_json, r#"{{"stream":{},"kind":"{kind}","codec":"#, s.index);
            push_json_str(&mut tracks_json, s.params.codec_id.as_str());
            tracks_json.push_str(r#","language":"#);
            push_json_opt_str(&mut tracks_json, s.params.language.as_deref());
            tracks_json.push_str(r#","width":"#);
            push_json_opt_u32(&mut tracks_json, s.params.width);
            tracks_json.push_str(r#","height":"#);
            push_json_opt_u32(&mut tracks_json, s.params.height);
            tracks_json.push_str(r#","channels":"#);
            push_json_opt_u32(&mut tracks_json, s.params.channels.map(u32::from));
            tracks_json.push_str(r#","sampleRate":"#);
            push_json_opt_u32(&mut tracks_json, s.params.sample_rate);
            tracks_json.push('}');
        }
        tracks_json.push(']');

        let duration_secs = demuxer
            .duration_micros()
            .map(|us| (us.max(0) as f64) / 1_000_000.0)
            .or_else(|| {
                streams
                    .iter()
                    .filter_map(|s| {
                        s.duration.and_then(|d| {
                            if s.time_base.is_valid() {
                                Some(s.time_base.seconds_of(d).max(0.0))
                            } else {
                                None
                            }
                        })
                    })
                    .fold(None::<f64>, |acc, x| Some(acc.map_or(x, |a| a.max(x))))
            })
            .unwrap_or(0.0);

        // Peek before decode-order repair; probing must not drain the reorder queue.
        let peek_packets = VecDeque::new();
        let stream_len = ffi::stream_len();
        let mse_no_kf = first_video
            .and_then(|vi| streams.iter().find(|s| s.index == vi))
            .and_then(|vs| probe_mse_video(vs, None, native_dovi_p5));
        let first_kf_off = seek_cues
            .first()
            .map(|c| c.cluster_off)
            .or_else(|| mkv_layout.as_ref().and_then(|l| l.first_cluster_off));
        let kf_cached = first_kf_off.is_some_and(|off| {
            let probe_end = off.saturating_add(256 * 1024).min(stream_len);
            controller::CACHE.with(|c| c.borrow().has_cached_range(off, probe_end))
        });
        let first_kf_owned = if let Some(vi) = first_video
            && let Some(vs) = streams.iter().find(|s| s.index == vi)
            && matches!(vs.params.codec_id.as_str(), "h264" | "h265" | "hevc" | "av1" | "vp9")
            && (mse_no_kf.is_none() || kf_cached)
        {
            let kf = demuxer.peek_raw_first_keyframe(vi, 64).map(<[u8]>::to_vec);
            if controller::CACHE.with(|c| c.borrow().had_miss()) {
                return STEP_NEED_BYTES;
            }
            kf
        } else {
            None
        };
        let first_kf_bytes = first_kf_owned.as_deref();
        let mse_cfg = if first_kf_bytes.is_some() {
            first_video
                .and_then(|vi| streams.iter().find(|s| s.index == vi))
                .and_then(|vs| probe_mse_video(vs, first_kf_bytes, native_dovi_p5))
        } else {
            mse_no_kf
        };
        let video_color = first_video
            .and_then(|vi| streams.iter().find(|s| s.index == vi))
            .map(|vs| resolve_video_color(&vs.params, first_kf_bytes, None, None));

        let webcodecs_hint = first_video
            .and_then(|vi| streams.iter().find(|s| s.index == vi))
            .and_then(|vs| build_webcodecs_hint(vs, mse_cfg.as_ref(), video_color.unwrap_or_default()));

        let (width, height) = first_video
            .and_then(|vi| streams.iter().find(|s| s.index == vi))
            .map(|s| (s.params.width.unwrap_or(0), s.params.height.unwrap_or(0)))
            .unwrap_or((0, 0));

        // Container chapters in seconds. A chapter whose end equals its start has no stored end; the page
        // infers it from the next start or the duration, the same rule as the native players. Matroska keeps
        // its typed tree off the shared trait, so its flat `chapter:N:start_ms|end_ms|title` keys are the source.
        let typed = demuxer.chapters();
        let mut chapters_json = String::with_capacity(64);
        chapters_json.push('[');
        let mut chap_count = 0usize;
        let mut push_chapter = |title: Option<&str>, start: f64, end: Option<f64>| {
            if chap_count > 0 {
                chapters_json.push(',');
            }
            chap_count += 1;
            chapters_json.push_str(r#"{"title":"#);
            push_json_opt_str(&mut chapters_json, title);
            chapters_json.push_str(r#","start":"#);
            push_json_f64(&mut chapters_json, start);
            chapters_json.push_str(r#","end":"#);
            match end {
                Some(e) => push_json_f64(&mut chapters_json, e),
                None => chapters_json.push_str("null"),
            }
            chapters_json.push('}');
        };
        if !typed.is_empty() {
            for c in typed.iter().take(512) {
                let start = c.start.seconds();
                let end = c.end.seconds();
                push_chapter(c.title.as_deref(), start, (end > start).then_some(end));
            }
        } else {
            let mut flat: Vec<(u32, Option<f64>, Option<f64>, Option<&str>)> = Vec::new();
            for (key, value) in demuxer.metadata() {
                let Some(rest) = key.strip_prefix("chapter:") else { continue };
                let Some((idx, field)) = rest.split_once(':') else { continue };
                let Ok(idx) = idx.parse::<u32>() else { continue };
                let slot = if let Some(pos) = flat.iter().position(|e| e.0 == idx) {
                    &mut flat[pos]
                } else {
                    if flat.len() >= 512 {
                        continue;
                    }
                    flat.push((idx, None, None, None));
                    let last = flat.len() - 1;
                    &mut flat[last]
                };
                match field {
                    "start_ms" => slot.1 = value.parse::<f64>().ok().map(|ms| ms / 1000.0),
                    "end_ms" => slot.2 = value.parse::<f64>().ok().map(|ms| ms / 1000.0),
                    "title" => slot.3 = Some(value.as_str()),
                    _ => {}
                }
            }
            flat.sort_unstable_by_key(|e| e.0);
            for (_, start, end, title) in flat {
                let Some(start) = start else { continue };
                push_chapter(Some(title.unwrap_or("")), start, end.filter(|e| *e > start));
            }
        }
        chapters_json.push(']');
        let (needs_full, upgrade_pack) = if cfg!(feature = "full") {
            (false, None)
        } else {
            let video = first_video.and_then(|vi| streams.iter().find(|s| s.index == vi));
            let video_needs_full = video.is_some_and(|s| {
                mse_cfg.is_none() && webcodecs_hint.is_none() && open_decoder(&s.params).is_none()
            });
            let audio_needs_full = first_audio
                .and_then(|ai| streams.iter().find(|s| s.index == ai))
                .is_some_and(|s| open_decoder(&s.params).is_none());
            let full = video_needs_full || audio_needs_full;
            let pack = full.then(|| {
                match video.and_then(|s| super::video_pack_for_codec(s.params.codec_id.as_str())) {
                    Some(pack) if !audio_needs_full => pack,
                    _ => "full",
                }
            });
            (full, pack)
        };
        let mut manifest = String::with_capacity(512 + tracks_json.len() + chapters_json.len());
        {
            use std::fmt::Write;
            let out_w = mse_cfg.as_ref().map_or(width, |c| c.width);
            let out_h = mse_cfg.as_ref().map_or(height, |c| c.height);
            let _ = write!(
                manifest,
                r#"{{"tier":"{ENGINE_TIER}","needsFull":{needs_full},"upgrade":"#,
            );
            push_json_opt_str(&mut manifest, upgrade_pack);
            manifest.push_str(r#","container":"#);
            push_json_str(&mut manifest, &container);
            manifest.push_str(r#","duration":"#);
            push_json_f64(&mut manifest, duration_secs);
            let _ = write!(manifest, r#","width":{out_w},"height":{out_h},"mseType":"#);
            let mse_mime = mse_cfg.as_ref().map(MseVideoConfig::mime_type);
            push_json_opt_str(&mut manifest, mse_mime.as_deref());
            manifest.push_str(r#","webCodecs":"#);
            match webcodecs_hint.as_deref() {
                Some(h) => manifest.push_str(h),
                None => manifest.push_str("null"),
            }
            manifest.push_str(r#","videoColor":"#);
            match video_color {
                Some(vc) => vc.write_manifest_json(&mut manifest),
                None => manifest.push_str("null"),
            }
            manifest.push_str(r#","rules":"#);
            controller::PlayerController::write_rules_json(&mut manifest, duration_secs);
            manifest.push_str(r#","tracks":"#);
            manifest.push_str(&tracks_json);
            manifest.push_str(r#","chapters":"#);
            manifest.push_str(&chapters_json);
            manifest.push_str(r#","defaultVideo":"#);
            push_json_opt_u32(&mut manifest, first_video);
            manifest.push_str(r#","defaultAudio":"#);
            push_json_opt_u32(&mut manifest, first_audio);
            manifest.push_str(r#","deferredTailOffset":"#);
            match deferred_tail_offset {
                Some(off) => {
                    let _ = write!(manifest, "{off}");
                }
                None => manifest.push_str("null"),
            }
            if matches!(container.as_str(), "matroska" | "webm") {
                if mkv_layout.is_none()
                    && let Some(seg_off) = parse_mkv_segment_data_offset(&probe_buf)
                {
                    let (first_cluster_off, void_slot) =
                        scan_mkv_pre_cluster_layout(&probe_buf, seg_off);
                    mkv_layout = Some(MkvLayout {
                        segment_data_off: seg_off,
                        timecode_scale_ns: 1_000_000,
                        video_track_num: u64::from(first_video.is_some()),
                        seek_track_num: 1,
                        cues_seek_off: None,
                        secondary_seek_head_off: None,
                        first_cluster_off,
                        void_slot,
                    });
                }
                if let Some(mkv) = mkv_layout {
                    let _ = write!(
                        manifest,
                        r#","mkvSegmentDataOff":{},"mkvTimecodeScaleNs":{},"mkvVideoTrackNum":{}"#,
                        mkv.segment_data_off, mkv.timecode_scale_ns, mkv.video_track_num,
                    );
                }
            }
            manifest.push_str(r#","defaultSubtitle":null}"#);
        }
        let has_full_mkv_cues = matches!(container.as_str(), "matroska" | "webm")
            && deferred_tail_offset.is_none()
            && !seek_cues.is_empty();
        controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
        st.json_buf = manifest.into_bytes();
        st.session = Some(WebSession {
            container,
            streaming_io,
            demuxer,
            standby_demuxer: None,
            seek_cues,
            deferred_tail_offset,
            mkv_layout,
            has_full_mkv_cues,
            using_synthetic_cues: false,
            synthetic_cues_dirty: false,
            streams,
            mse_cfg,
            peek_packets,
            out_queue: VecDeque::new(),
            frame_pool: Vec::with_capacity(6),
            mse_seg_buf: None,
            dovi_p5: Default::default(),
            video_idx: first_video,
            seek_idx: first_video,
            audio_idx: first_audio,
            sub_idx: None,
            video_mode: VideoOutputMode::Software,
            video_meta: None,
            audio_meta: None,
            sub_meta: None,
            video_dec: None,
            audio_dec: None,
            sub_dec: None,
            dec_video_idx: None,
            dec_audio_idx: None,
            dec_sub_idx: None,
            dec_video_mode: VideoOutputMode::Software,
            audio_mix: None,
            audio_next_pts: None,
            audio_left: Vec::with_capacity(8192 + 2048),
            audio_right: Vec::with_capacity(8192 + 2048),
            audio_accum_pts: None,
            audio_accum_rate: 0,
            audio_first_flushed: false,
            audio_needs_fade_in: false,
            audio_mse_enabled: false,
            audio_mse_init_rate: 0,
            audio_mse_seq: 0,
            audio_mse_next_sample: None,
            video_next_pts: 0.0,
            video_seeded: false,
            drop_until_keyframe: false,
            resume_floor_pts: None,
            client_clock: 0.0,
            video_hidden: false,
            replaying_hidden_gop: false,
            hidden_skipped_video: false,
            last_emitted_video_pts: None,
            hidden_gops: VecDeque::new(),
            hidden_replay_pkts: VecDeque::new(),
            hidden_wc_gops: VecDeque::new(),
            hidden_gop_bytes: 0,
            mse_gop: Vec::new(),
            mse_seq: 0,
            mse_clock: MseClock::default(),
            mse_started: false,
            seek_target: None,
            audio_seek_target: None,
            preseek_mlp_gop: Vec::new(),
            demux_eof: false,
            flushed_eof: false,
            controller: controller::PlayerController::default(),
        });
        0
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_configure(video_stream: i32, audio_stream: i32, sub_stream: i32, use_mse: i32) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return set_json_error(&mut st, "No open session");
        };
        sess.video_idx = (video_stream >= 0).then_some(video_stream as u32);
        sess.audio_idx = (audio_stream >= 0).then_some(audio_stream as u32);
        sess.sub_idx = (sub_stream >= 0).then_some(sub_stream as u32);
        sess.video_mode = match use_mse {
            MODE_MSE if sess.mse_cfg.is_some() => VideoOutputMode::Mse,
            MODE_WEBCODECS => VideoOutputMode::WebCodecs,
            _ => VideoOutputMode::Software,
        };
        sess.out_queue.clear();
        sess.hidden_gops.clear();
        sess.hidden_replay_pkts.clear();
        sess.replaying_hidden_gop = false;
        sess.hidden_skipped_video = false;
        sess.last_emitted_video_pts = None;
        sess.controller.hidden_replay_pending = false;
        sess.hidden_wc_gops.clear();
        sess.hidden_gop_bytes = 0;
        if sess.video_mode == VideoOutputMode::Mse {
            sess.frame_pool.retain(|b| b.capacity() <= 512 * 1024);
        } else {
            sess.mse_seg_buf = None;
        }
        sess.streaming_io.store(true, Ordering::Relaxed);
        let active = sess.active_stream_indices();
        sess.demuxer.set_active_streams(&active);
        if let Some(standby) = sess.standby_demuxer.as_mut() {
            standby.set_active_streams(&active);
        }
        sess.rebuild_decoders();
        #[cfg(not(feature = "full"))]
        {
            let sw_video_missing = sess.video_mode == VideoOutputMode::Software
                && sess.video_idx.is_some()
                && sess.video_dec.is_none();
            let audio_missing = sess.audio_idx.is_some() && sess.audio_dec.is_none();
            let sub_missing = sess.sub_idx.is_some()
                && sess.sub_dec.is_none()
                && !sess
                    .sub_meta
                    .as_ref()
                    .is_some_and(|(_, cid)| matches!(cid.as_str(), "ass" | "ssa"));
            if sw_video_missing || audio_missing || sub_missing {
                return set_needs_full_error(&mut st, "Selected tracks require full codec engine");
            }
        }
        sess.controller.reset(
            0.0,
            0.0,
            sess.video_idx.is_some(),
            sess.audio_idx.is_some(),
            sess.video_mode,
        );
        if sess.video_mode == VideoOutputMode::Mse
            && let Some(cfg) = sess.mse_cfg.as_ref()
        {
            sess.out_queue.push_back(OutItem::MseInit(cfg.init_segment()));
        }
        0
    })
}

/// Tells the next `pt_open` whether the browser decodes Dolby Vision profile 5 in MSE. With it, profile 5 keeps its
/// `dvcC` record; without it, profile 5 goes out as plain HEVC with per-segment shader parameters.
#[unsafe(no_mangle)]
pub extern "C" fn pt_set_native_dovi_p5(enabled: i32) {
    STATE.with(|cell| cell.borrow_mut().native_dovi_p5 = enabled != 0);
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_set_audio_mse(enabled: i32) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            let next = enabled != 0;
            if sess.audio_mse_enabled != next {
                sess.audio_mse_enabled = next;
                sess.audio_mse_init_rate = 0;
                sess.audio_mse_seq = 0;
                sess.audio_mse_next_sample = None;
            }
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_set_sub_stream(sub_stream: i32, cur_secs: f64) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.sub_backfill_offset = 0;
        st.sub_backfill_len = 0;
        let Some(sess) = st.session.as_mut() else {
            return set_json_error(&mut st, "No open session");
        };
        let prev_sub = sess.sub_idx;
        sess.sub_idx = (sub_stream >= 0).then_some(sub_stream as u32);
        sess.rebuild_sub_decoder();
        #[cfg(not(feature = "full"))]
        {
            let sub_missing = sess.sub_idx.is_some()
                && sess.sub_dec.is_none()
                && !sess
                    .sub_meta
                    .as_ref()
                    .is_some_and(|(_, cid)| matches!(cid.as_str(), "ass" | "ssa"));
            if sub_missing {
                sess.sub_idx = prev_sub;
                sess.rebuild_sub_decoder();
                return set_needs_full_error(&mut st, "Selected subtitle track requires full codec engine");
            }
        }
        let _ = prev_sub;
        let active = sess.active_stream_indices();
        sess.demuxer.set_active_streams(&active);
        if let Some(standby) = sess.standby_demuxer.as_mut() {
            standby.set_active_streams(&active);
        }
        sess.out_queue
            .retain(|item| !matches!(item, OutItem::SubText { .. } | OutItem::SubBitmap { .. }));
        if sess.sub_idx.is_some() && cur_secs.is_finite() && cur_secs >= 0.0 {
            match sess.backfill_subtitles_window((cur_secs - 2.0).max(0.0), cur_secs + 18.0, None) {
                SubBackfillResult::Done(added) => return added.min(i32::MAX as usize) as i32,
                SubBackfillResult::NeedRange { offset, len } => {
                    st.sub_backfill_offset = offset;
                    st.sub_backfill_len = len;
                    return STEP_NEED_BYTES;
                }
            }
        }
        0
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_sub_backfill_offset() -> f64 {
    STATE.with(|cell| cell.borrow().sub_backfill_offset as f64)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_sub_backfill_len() -> u32 {
    STATE.with(|cell| cell.borrow().sub_backfill_len)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_backfill_sub_range(
    sub_stream: i32,
    cur_secs: f64,
    base_offset: f64,
    ptr: *const u8,
    len: usize,
) -> i32 {
    if len == 0 || !cur_secs.is_finite() || cur_secs < 0.0 || !base_offset.is_finite() || base_offset < 0.0 {
        return 0;
    }
    let base = base_offset as u64;
    let extra = if ptr.is_null() {
        ExtraSlice::HostRange { base, len }
    } else {
        let slice = unsafe { core::slice::from_raw_parts(ptr, len) };
        ExtraSlice::Owned { base, data: Arc::from(slice) }
    };
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.sub_backfill_offset = 0;
        st.sub_backfill_len = 0;
        let Some(sess) = st.session.as_mut() else {
            return 0;
        };
        if sub_stream < 0 || sess.sub_idx != Some(sub_stream as u32) {
            return 0;
        }
        match sess.backfill_subtitles_window(
            (cur_secs - 2.0).max(0.0),
            cur_secs + 18.0,
            Some(extra),
        ) {
            SubBackfillResult::Done(added) => added.min(i32::MAX as usize) as i32,
            SubBackfillResult::NeedRange { .. } => 0,
        }
    })
}

fn run_step_inner(st: &mut WasmState, yield_ctx: Option<(bool, bool, u64, f64)>) -> i32 {
    let prev_out = std::mem::take(&mut st.out_buf);
    let Some(sess) = st.session.as_mut() else {
        return set_json_error(st, "No open session");
    };
    controller::CACHE.with(|c| c.borrow_mut().clear_miss());
    if let Some(buf) = prev_out.into_owned_if_unique() {
        sess.recycle_buf(buf);
    }

    // Bound hidden replay so the worker can service new commands.
    const MAX_HIDDEN_REPLAY_PER_STEP: usize = 2;
    let mut safety = 0usize;
    let mut hidden_replayed = 0usize;
    while sess.out_queue.is_empty() && safety < 4096 {
        safety += 1;
        if !sess.hidden_replay_pkts.is_empty() {
            sess.skip_stale_hidden_replay_gops();
            if let Some(pkt) = sess.hidden_replay_pkts.pop_front() {
                sess.replaying_hidden_gop = true;
                sess.handle_video_packet(pkt);
                if sess.hidden_replay_pkts.is_empty() {
                    sess.replaying_hidden_gop = false;
                    sess.controller.hidden_replay_pending = false;
                }
                hidden_replayed += 1;
                if sess.out_queue.is_empty() && hidden_replayed >= MAX_HIDDEN_REPLAY_PER_STEP {
                    break;
                }
                continue;
            }
            sess.replaying_hidden_gop = false;
            sess.controller.hidden_replay_pending = false;
        }
        if sess.demux_eof {
            sess.flush_eof();
            break;
        }
        let next_pkt = if let Some(p) = sess.peek_packets.pop_front() {
            Ok(p)
        } else {
            if let Some((streaming, hidden, stream_len, now_ms)) = yield_ctx {
                let y = controller::CACHE.with(|c| {
                    c.borrow_mut().should_yield_for_next_block(streaming, hidden, stream_len, now_ms)
                });
                if (y & 1) != 0 {
                    st.step_slot.yield_flags = y;
                    st.step_slot.read_req = controller::CACHE.with(|c| c.borrow_mut().take_read_req());
                    return STEP_YIELD_BLOCK;
                }
            }
            sess.demuxer.next_packet()
        };
        match next_pkt {
            Ok(pkt) => {
                if Some(pkt.stream_index) == sess.video_idx {
                    sess.handle_video_packet(pkt);
                } else if Some(pkt.stream_index) == sess.audio_idx {
                    sess.handle_audio_packet(pkt);
                } else if Some(pkt.stream_index) == sess.sub_idx {
                    sess.handle_sub_packet(pkt);
                }
            }
            Err(AvError::Eof) => {
                if controller::CACHE.with(|c| c.borrow().had_miss()) {
                    return STEP_NEED_BYTES;
                }
                sess.demux_eof = true;
                sess.flush_eof();
                break;
            }
            Err(e) => {
                if is_would_block_err(&e) {
                    return STEP_NEED_BYTES;
                }
                return set_json_error(st, &format!("Demux error: {e}"));
            }
        }
    }
    match sess.out_queue.pop_front() {
        // A 4,096-packet slice (or a bounded hidden-GOP catchup slice) is not EOF; yield 9 so the Worker pumps again.
        None => if sess.demux_eof && sess.hidden_replay_pkts.is_empty() { STEP_EOF } else { STEP_YIELD },
        Some(OutItem::MseInit(data)) => {
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = 0.0;
            st.out_dur = 0.0;
            STEP_MSE_INIT
        }
        Some(OutItem::MseSegment { data, start, end, key_ms }) => {
            sess.controller.on_mse_segment(start, end, key_ms);
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = start;
            st.out_dur = end;
            st.out_w = key_ms;
            STEP_MSE_SEGMENT
        }
        Some(OutItem::DoviP5Params(data)) => {
            st.out_buf = OutBytes::Owned(data);
            STEP_DOVI_P5_PARAMS
        }
        Some(OutItem::MseAudioInit { data, rate }) => {
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = 0.0;
            st.out_dur = 0.0;
            st.out_rate = rate;
            STEP_MSE_AUDIO_INIT
        }
        Some(OutItem::MseAudioSegment { data, start, end, rate, frames }) => {
            sess.controller.on_audio_chunk(rate, frames);
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = start;
            st.out_dur = end;
            st.out_rate = rate;
            st.out_samples = frames;
            STEP_MSE_AUDIO_SEGMENT
        }
        Some(OutItem::VideoRgba { data, pts, w, h }) => {
            sess.controller.on_video_frame(pts);
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = pts;
            st.out_w = w;
            st.out_h = h;
            STEP_VIDEO_RGBA
        }
        Some(OutItem::VideoYuv420 { data, pts, w, h, matrix_id, full_range }) => {
            sess.controller.on_video_frame(pts);
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = pts;
            st.out_w = w;
            st.out_h = h;
            st.out_x = i32::from(matrix_id);
            st.out_y = i32::from(full_range);
            STEP_VIDEO_YUV420
        }
        Some(OutItem::VideoPacket { data, pts, dur, keyframe }) => {
            st.out_buf = OutBytes::Shared(data);
            st.out_pts = pts;
            st.out_dur = dur;
            st.out_w = u32::from(keyframe);
            STEP_VIDEO_PACKET
        }
        Some(OutItem::AudioPlanarF32 { data, pts, rate, frames }) => {
            sess.controller.on_audio_chunk(rate, frames);
            st.out_buf = OutBytes::Owned(data);
            st.out_pts = pts;
            st.out_rate = rate;
            st.out_samples = frames;
            STEP_AUDIO_PLANAR_F32
        }
        Some(OutItem::SubText { text, start, end }) => {
            st.out_buf = OutBytes::Owned(text);
            st.out_pts = start;
            st.out_dur = end;
            STEP_SUB_TEXT
        }
        Some(OutItem::SubBitmap { rgba, start, end, x, y, w, h, cw, ch }) => {
            st.out_buf = OutBytes::Owned(rgba);
            st.out_pts = start;
            st.out_dur = end;
            st.out_x = x;
            st.out_y = y;
            st.out_w = w;
            st.out_h = h;
            st.out_cw = cw;
            st.out_ch = ch;
            STEP_SUB_BITMAP
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_step() -> i32 {
    STATE.with(|cell| run_step_inner(&mut cell.borrow_mut(), None))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_step_fast(
    now_wall_ms: f64,
    clock_playing: i32,
    streaming_mode: i32,
    page_hidden: i32,
    stream_len: u64,
    now_perf_ms: f64,
    wc_span_sec: f64,
    wc_in_flight: u32,
) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        // Queued outputs and peeked packets do not need another network block.
        let has_queued = st.session.as_ref().is_some_and(|s| {
            !s.out_queue.is_empty()
                || !s.peek_packets.is_empty()
                || !s.hidden_replay_pkts.is_empty()
        });
        let yield_flags = if has_queued {
            0
        } else {
            controller::CACHE.with(|c| {
                c.borrow_mut().should_yield_for_next_block(
                    streaming_mode != 0,
                    page_hidden != 0,
                    stream_len,
                    now_perf_ms,
                )
            })
        };
        st.step_slot.yield_flags = yield_flags;
        if (yield_flags & 1) != 0 {
            st.step_slot.read_req = 0;
            return STEP_YIELD_BLOCK;
        }
        if clock_playing != 0
            && let Some(sess) = st.session.as_mut()
        {
            sess.client_clock = sess.controller.media_time(now_wall_ms).max(0.0);
        }
        let code = run_step_inner(
            &mut st,
            Some((streaming_mode != 0, page_hidden != 0, stream_len, now_perf_ms)),
        );
        if code == STEP_YIELD_BLOCK || code == STEP_NEED_BYTES {
            return code;
        }
        let read_req = controller::CACHE.with(|c| c.borrow_mut().take_read_req());
        let (max_evict_cap, buffered_ahead) = if let Some(sess) = st.session.as_ref() {
            let cap = if code == STEP_MSE_SEGMENT {
                sess.controller
                    .max_safe_evict_cap(sess.controller.media_time(now_wall_ms), 1.5)
            } else {
                0.0
            };
            let ahead = u32::from(sess.controller.buffered_ahead(now_wall_ms, wc_span_sec, wc_in_flight));
            (cap, ahead)
        } else {
            (0.0, 0)
        };
        st.step_slot = StepSlot {
            pts: st.out_pts,
            dur: st.out_dur,
            max_evict_cap,
            reserved_f64: 0.0,
            ptr: st.out_buf.as_ptr() as usize as u32,
            len: st.out_buf.len() as u32,
            w: st.out_w,
            h: st.out_h,
            x: st.out_x,
            y: st.out_y,
            cw: st.out_cw,
            ch: st.out_ch,
            rate: st.out_rate,
            samples: st.out_samples,
            read_req,
            yield_flags,
            buffered_ahead,
            reserved_u32: 0,
        };
        code
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_close() {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        st.session = None;
        st.out_buf = OutBytes::Owned(Vec::new());
        st.json_buf = Vec::new();
    });
}

#[cfg(all(test, feature = "lite"))]
mod tests;
