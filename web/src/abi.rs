//! The C ABI the Worker calls. Raw pointers live here, outside the engine's `#![deny(unsafe_code)]`:
//! every function marshals into and out of `WebSession`, which is safe Rust.
#![allow(unsafe_code)]

use super::*;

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

/// Packs one profile 5 RPU NAL (`ptr..ptr + len`) into the output buffer in the `doviP5Params` step layout,
/// as a one-frame segment at pts 0. Returns the byte length, or 0 if the RPU does not parse.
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
        // Keep every video keyframe on normal streams; thin dense audio-only or all-intra
        // tracks to 0.5 s spacing so cue memory stays tiny.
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

/// The wrappers of every demuxer, as in the player: each HEVC picture becomes one packet with its Dolby Vision
/// metadata, then each packet gets its display time.
fn wrap_demuxer(inner: Box<dyn Demuxer>) -> Box<decode_order::DecodeOrderDemuxer> {
    decode_order::wrap(hevc_packets::wrap(inner))
}

/// Opens a demuxer from `ctx`, configuring Matroska/WebM for `SeekPrecision::Index` so HTTP
/// Range seeks jump directly to the Cue Cluster offset in O(1) without scanning 3-6 MiB forward
/// synchronously and rewinding back to the same offset. For large MKV/WebM streams (>4 MiB),
/// trailing EOF SeekHead targets (Cues/Tags) are deferred during initial open so frame 0 renders
/// with zero tail HTTP roundtrips, and the exact offset is returned for background prefetch.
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
        // Read 4 KiB first for O(1) magic-byte container dispatch; extend to 64 KiB only for
        // Matroska/WebM HDR EBML enrichment or 256 KiB when fallback probing runs.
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

        // O(1) magic-byte fast path skips scanning 256 KiB across ~40 container probers.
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
                            crate::enrich_mkv_hdr_from_probe(&probe_buf, &mut s.params);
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

        // Peek directly from the raw demuxer until the first video keyframe when either MSE
        // config requires in-band SPS/PPS (e.g. Annex-B MPEG-TS) or keyframe 0 / Cluster 0 is
        // already resident in RAM (avoiding a blocking 1 MiB sync XHR on mid-stream cold starts
        // and large front-moov MP4s where extradata already defines the full codec config).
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
                mse_cfg.is_none() && webcodecs_hint.is_none() && !can_decode(&s.params)
            });
            let audio_needs_full = first_audio
                .and_then(|ai| streams.iter().find(|s| s.index == ai))
                .is_some_and(|s| !can_decode(&s.params));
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
        // Release the open-time tail probe now that header/moov/cues have been parsed;
        // deferred MKV tail fetches upload a fresh tail buffer asynchronously later.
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

/// Enables or disables native lossless FLAC fMP4 audio output for MSE dual-SourceBuffer playback.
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

/// Switches or disables the active subtitle track in-place without interrupting video/audio
/// decoding or MSE playback. Returns the number of cache-backfilled subtitle items queued at the
/// front of `out_queue` (`>= 0`), `STEP_NEED_BYTES` (`-3`) when the target cluster was evicted
/// from RAM (with range available via `pt_sub_backfill_offset`/`pt_sub_backfill_len`), or
/// `STEP_NEEDS_FULL` if `lite` WASM lacks the subtitle decoder.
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
        // Drop any stale queued subtitle items from the previously active track.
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

/// Completes an out-of-band subtitle backfill using a byte range fetched asynchronously by the
/// Worker, without mutating `StreamCache`, pausing `<video>`, or disrupting audio playback.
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

/// Pre-parses deferred EOF MKV/WebM Cues from RAM once the Worker's async tail fetch lands,
/// extracting `seek_cues` and parking an index-ready standby demuxer for sub-100ms seeks.
#[unsafe(no_mangle)]
pub extern "C" fn pt_prepare_mkv_cues() -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return 0;
        };
        if sess.has_full_mkv_cues && sess.deferred_tail_offset.is_none() {
            controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
            return sess.seek_cues.len() as i32;
        }
        #[cfg(feature = "lite")]
        if let Some(tail_off) = sess.deferred_tail_offset
            && matches!(sess.container.as_str(), "matroska" | "webm")
        {
            let stream_len = ffi::stream_len();
            let tail_ready =
                controller::CACHE.with(|c| c.borrow().has_tail_covering(tail_off, stream_len));
            if !tail_ready {
                return 0;
            }
            let (prev_read_off, prev_seek_off) = controller::CACHE.with(|c| {
                let cache = c.borrow();
                (cache.last_read_offset, cache.last_seek_offset)
            });
            let prev_streaming = sess.streaming_io.swap(false, Ordering::Relaxed);
            let src = HttpRangeSource::new(Arc::clone(&sess.streaming_io));
            #[cfg(feature = "full")]
            let codecs = &FULL_REGISTRY.codecs;
            #[cfg(not(feature = "full"))]
            let codecs = &CORE_REGISTRY.codecs;
            let open_res = oxideav_mkv::demux::open_typed(Box::new(src), codecs);
            sess.streaming_io.store(prev_streaming, Ordering::Relaxed);
            controller::CACHE.with(|c| {
                let mut cache = c.borrow_mut();
                cache.last_read_offset = prev_read_off;
                cache.last_seek_offset = prev_seek_off;
            });
            if let Ok(mut mkv) = open_res
                && mkv.streams().len() == sess.streams.len()
            {
                let seek_stream = sess.seek_idx.or(sess.video_idx).or(sess.audio_idx);
                let cues = mkv_cues_for_stream(&mkv, seek_stream);
                mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
                let active = sess.active_stream_indices();
                mkv.set_active_streams(&active);
                let mut standby = wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>);
                standby.copy_trust_from(&sess.demuxer);
                sess.standby_demuxer = Some(standby);
                sess.seek_cues = cues;
                sess.deferred_tail_offset = None;
                sess.has_full_mkv_cues = true;
                sess.synthetic_cues_dirty = false;
                controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
                return sess.seek_cues.len() as i32;
            }
            if !controller::CACHE.with(|c| c.borrow().had_miss()) {
                controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
            }
        }
        0
    })
}

/// Injects an externally discovered Matroska/WebM cue `(time_secs, cluster_off)` (e.g. from
/// JS HTTP-Range binary search over a multi-megabyte EOF Cues block) into `sess.seek_cues`
/// (kept sorted & deduplicated). Subsequent `pt_seek_hint` and `pt_seek_ex` calls jump directly
/// to `cluster_off` in O(1) without downloading the full EOF Cues block.
/// Returns the updated `seek_cues` count (`>= 1`) on success, or `0` if ignored/no session.
#[unsafe(no_mangle)]
pub extern "C" fn pt_inject_mkv_cue(time_secs: f64, cluster_off: u64) -> i32 {
    if !time_secs.is_finite() || time_secs < 0.0 {
        return 0;
    }
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return 0;
        };
        if !matches!(sess.container.as_str(), "matroska" | "webm") {
            return 0;
        }
        let Some(layout) = sess.mkv_layout else {
            return 0;
        };
        if cluster_off < layout.segment_data_off {
            return 0;
        }
        insert_seek_cue(
            &mut sess.seek_cues,
            SeekCue {
                time_secs,
                cluster_off,
                rel_pos: 0,
            },
        );
        if !sess.has_full_mkv_cues {
            sess.synthetic_cues_dirty = true;
        }
        sess.seek_cues.len().min(i32::MAX as usize) as i32
    })
}

/// Re-opens `MkvDemuxer` purely from RAM (`head_probe`) with an optional 1-entry synthetic EBML
/// `Cues` overlay (32-70 bytes) at the MKV's SeekHead/Void slot so `MkvDemuxer::seek_to` jumps
/// directly to `cue.cluster_off` in O(1) with zero EOF Cues downloads and zero bisection reads.
#[cfg(feature = "lite")]
fn reopen_mkv_with_synthetic_cue(sess: &mut WebSession, cue: Option<SeekCue>) -> bool {
    if !matches!(sess.container.as_str(), "matroska" | "webm") {
        return false;
    }
    let Some(layout) = sess.mkv_layout else {
        return false;
    };
    let stream_len = ffi::stream_len();
    let overlay_spec = if let Some(c) = cue {
        if c.cluster_off < layout.segment_data_off {
            return false;
        }
        let track_num = if layout.video_track_num > 0 {
            layout.video_track_num
        } else {
            layout.seek_track_num.max(1)
        };
        let cues_elem = build_synthetic_mkv_cues(
            layout.segment_data_off,
            layout.timecode_scale_ns,
            track_num,
            &[c],
        );
        if let Some(cues_off) = layout.cues_seek_off
            && cues_off.saturating_add(cues_elem.len() as u64) <= stream_len
        {
            Some((cues_off, cues_elem))
        } else if let Some(sh2_off) = layout.secondary_seek_head_off {
            let sh2_cues =
                build_synthetic_seekhead_with_cues(layout.segment_data_off, sh2_off, &cues_elem);
            if sh2_off.saturating_add(sh2_cues.len() as u64) <= stream_len {
                Some((sh2_off, sh2_cues))
            } else {
                None
            }
        } else if let Some((void_start, void_len)) = layout.void_slot {
            build_synthetic_void_overlay(void_len, &cues_elem).map(|buf| (void_start, buf))
        } else {
            None
        }
    } else {
        None
    };
    if cue.is_some() && overlay_spec.is_none() {
        return false;
    }

    let (prev_read_off, prev_seek_off) = controller::CACHE.with(|c| {
        let cache = c.borrow();
        (cache.last_read_offset, cache.last_seek_offset)
    });
    let prev_streaming = sess.streaming_io.swap(false, Ordering::Relaxed);
    let mut src = HttpRangeSource::new(Arc::clone(&sess.streaming_io));
    let defer = (src.len > DEFER_TAIL_CUTOFF).then(|| Arc::new(DeferTailState::new(DEFER_TAIL_CUTOFF)));
    if let Some(d) = defer.as_ref() {
        src.defer_tail = Some(Arc::clone(d));
    }
    let overlay = overlay_spec.map(|(start, data)| Arc::new(SyntheticOverlay::new(start, data)));
    if let Some(ov) = overlay.as_ref() {
        src.overlay = Some(Arc::clone(ov));
    }
    #[cfg(feature = "full")]
    let codecs = &FULL_REGISTRY.codecs;
    #[cfg(not(feature = "full"))]
    let codecs = &CORE_REGISTRY.codecs;
    let open_res = oxideav_mkv::demux::open_typed(Box::new(src), codecs);
    if let Some(ov) = overlay.as_ref() {
        ov.active.store(false, Ordering::Relaxed);
    }
    if let Some(d) = defer.as_ref() {
        d.active.store(false, Ordering::Relaxed);
    }
    sess.streaming_io.store(prev_streaming, Ordering::Relaxed);
    controller::CACHE.with(|c| {
        let mut cache = c.borrow_mut();
        cache.last_read_offset = prev_read_off;
        cache.last_seek_offset = prev_seek_off;
    });

    if let Ok(mut mkv) = open_res
        && mkv.streams().len() == sess.streams.len()
    {
        if cue.is_some() && mkv.cue_points().is_empty() {
            return false;
        }
        mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
        let active = sess.active_stream_indices();
        mkv.set_active_streams(&active);
        let mut wrapped = wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>);
        wrapped.copy_trust_from(&sess.demuxer);
        sess.demuxer = wrapped;
        sess.using_synthetic_cues = cue.is_some();
        sess.synthetic_cues_dirty = false;
        return true;
    }
    false
}

/// Looks up the nearest preceding MKV Cue for `target_secs` in O(log N) so the Worker can
/// async-prewarm the exact target Cluster bytes before committing a seek.
/// Returns 1 on hit (`out_pts = cue.time_secs`, `out_dur = cue.cluster_off`, `out_w = rel_pos`),
/// or 0 when no cues are indexed.
#[unsafe(no_mangle)]
pub extern "C" fn pt_seek_hint(target_secs: f64) -> i32 {
    if !target_secs.is_finite() {
        return 0;
    }
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(cue) = st.session.as_ref().and_then(|sess| {
            if sess.seek_cues.is_empty() {
                return None;
            }
            let limit = target_secs.max(0.0) + 0.05;
            let idx = sess.seek_cues.partition_point(|c| c.time_secs <= limit);
            Some(sess.seek_cues[idx.saturating_sub(1)])
        }) else {
            return 0;
        };
        st.out_pts = cue.time_secs;
        st.out_dur = cue.cluster_off as f64;
        st.out_w = cue.rel_pos.min(u32::MAX as u64) as u32;
        1
    })
}

fn seek_session_inner(
    st: &mut WasmState,
    target_secs: f64,
    direct_cue: Option<SeekCue>,
    snap_keyframe: i32,
    emit_init: i32,
) -> i32 {
    let Some(sess) = st.session.as_mut() else {
        return set_json_error(st, "No open session");
    };
    controller::CACHE.with(|c| c.borrow_mut().clear_miss());
    let clamped = if target_secs.is_finite() {
        target_secs.max(0.0)
    } else {
        0.0
    };
    let seek_stream = sess.seek_idx.or(sess.video_idx).or(sess.audio_idx).unwrap_or(0);
    let tb = sess
        .stream_info(seek_stream)
        .map(|s| s.time_base)
        .filter(|tb| tb.is_valid())
        .unwrap_or_else(|| TimeBase::new(1, 1000));

    sess.peek_packets.clear();
    sess.out_queue.clear();
    sess.hidden_gops.clear();
    sess.hidden_replay_pkts.clear();
    sess.replaying_hidden_gop = false;
    sess.hidden_skipped_video = false;
    sess.last_emitted_video_pts = None;
    sess.controller.hidden_replay_pending = false;
    sess.hidden_wc_gops.clear();
    sess.hidden_gop_bytes = 0;
    sess.demux_eof = false;
    sess.flushed_eof = false;
    controller::CACHE.with(|c| {
        c.borrow_mut().last_seek_offset = -1;
    });

    // Swap in pre-parsed standby MKV demuxer (0 ms) or fall back to RAM tail upgrade (~15 ms),
    // and always re-apply active stream filtering so inactive audio/subtitle tracks are skipped.
    if let Some(mut d) = sess.standby_demuxer.take() {
        d.copy_trust_from(&sess.demuxer);
        sess.demuxer = d;
        sess.has_full_mkv_cues = true;
        sess.using_synthetic_cues = false;
        sess.synthetic_cues_dirty = false;
    } else {
        #[cfg(feature = "lite")]
        if let Some(tail_off) = sess.deferred_tail_offset
            && matches!(sess.container.as_str(), "matroska" | "webm")
        {
            let stream_len = ffi::stream_len();
            let tail_ready =
                controller::CACHE.with(|c| c.borrow().has_tail_covering(tail_off, stream_len));
            if tail_ready {
                let prev_streaming = sess.streaming_io.swap(false, Ordering::Relaxed);
                let src = HttpRangeSource::new(Arc::clone(&sess.streaming_io));
                #[cfg(feature = "full")]
                let codecs = &FULL_REGISTRY.codecs;
                #[cfg(not(feature = "full"))]
                let codecs = &CORE_REGISTRY.codecs;
                if let Ok(mut mkv) = oxideav_mkv::demux::open_typed(Box::new(src), codecs)
                    && mkv.streams().len() == sess.streams.len()
                {
                    sess.seek_cues = mkv_cues_for_stream(&mkv, Some(seek_stream));
                    mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
                    let mut wrapped = wrap_demuxer(Box::new(mkv) as Box<dyn Demuxer>);
                    wrapped.copy_trust_from(&sess.demuxer);
                    sess.demuxer = wrapped;
                    sess.deferred_tail_offset = None;
                    sess.has_full_mkv_cues = true;
                    sess.using_synthetic_cues = false;
                    sess.synthetic_cues_dirty = false;
                    controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
                } else if !controller::CACHE.with(|c| c.borrow().had_miss()) {
                    controller::CACHE.with(|c| c.borrow_mut().clear_tail_probe());
                }
                sess.streaming_io.store(prev_streaming, Ordering::Relaxed);
                if controller::CACHE.with(|c| c.borrow().had_miss()) {
                    return STEP_NEED_BYTES;
                }
            }
        }
    }

    // Direct cluster-offset seek path for MKV/WebM when full EOF Cues are not loaded (or when
    // an explicit cluster hint is supplied via `pt_seek_cluster_off` / `pt_inject_mkv_cue`).
    let mut seek_secs = clamped;
    let mut known_cluster_off: Option<u64> = None;
    #[cfg(feature = "lite")]
    if matches!(sess.container.as_str(), "matroska" | "webm") {
        if let Some(cue) = direct_cue {
            insert_seek_cue(&mut sess.seek_cues, cue);
            known_cluster_off = Some(cue.cluster_off);
            if !sess.has_full_mkv_cues && reopen_mkv_with_synthetic_cue(sess, Some(cue)) {
                seek_secs = cue.time_secs;
            }
        } else if !sess.has_full_mkv_cues {
            let matched = if clamped <= 0.1
                && let Some(first_off) = sess.mkv_layout.and_then(|l| l.first_cluster_off)
            {
                Some(SeekCue {
                    time_secs: 0.0,
                    cluster_off: first_off,
                    rel_pos: 0,
                })
            } else if !sess.seek_cues.is_empty() {
                let limit = clamped + 0.05;
                let idx = sess.seek_cues.partition_point(|c| c.time_secs <= limit);
                idx.checked_sub(1)
                    .map(|i| sess.seek_cues[i])
                    .filter(|c| (clamped - c.time_secs) <= 30.0)
            } else {
                None
            };
            if let Some(cue) = matched {
                if reopen_mkv_with_synthetic_cue(sess, Some(cue)) {
                    seek_secs = cue.time_secs;
                    known_cluster_off = Some(cue.cluster_off);
                }
            } else if sess.using_synthetic_cues {
                // Drop stale single-cue synthetic index so cueless bisection handles unindexed targets.
                let _ = reopen_mkv_with_synthetic_cue(sess, None);
            }
        } else if !sess.seek_cues.is_empty() {
            let limit = clamped + 0.05;
            let idx = sess.seek_cues.partition_point(|c| c.time_secs <= limit);
            known_cluster_off = Some(sess.seek_cues[idx.saturating_sub(1)].cluster_off);
        }
    } else if !sess.seek_cues.is_empty() {
        let limit = clamped + 0.05;
        let idx = sess.seek_cues.partition_point(|c| c.time_secs <= limit);
        known_cluster_off = Some(sess.seek_cues[idx.saturating_sub(1)].cluster_off);
    }
    #[cfg(not(feature = "lite"))]
    {
        let _ = direct_cue;
        if !sess.seek_cues.is_empty() {
            let limit = clamped + 0.05;
            let idx = sess.seek_cues.partition_point(|c| c.time_secs <= limit);
            known_cluster_off = Some(sess.seek_cues[idx.saturating_sub(1)].cluster_off);
        }
    }

    let active = sess.active_stream_indices();
    sess.demuxer.set_active_streams(&active);

    let ticks = tb.ticks_of(seek_secs);
    let landed_secs = match sess.demuxer.seek_to(seek_stream, ticks) {
        Ok(landed_ticks) => Some(tb.seconds_of(landed_ticks)),
        Err(e) if is_would_block_err(&e) => {
            return STEP_NEED_BYTES;
        }
        Err(_) => {
            known_cluster_off = None;
            match sess.demuxer.seek_to(seek_stream, 0) {
                Ok(_) => None,
                Err(e) if is_would_block_err(&e) => return STEP_NEED_BYTES,
                Err(_) => None,
            }
        }
    };
    if controller::CACHE.with(|c| c.borrow().had_miss()) {
        return STEP_NEED_BYTES;
    }
    let effective = if snap_keyframe != 0
        && let Some(ls) = landed_secs
        && ls.is_finite()
        && ls >= 0.0
    {
        ls
    } else {
        clamped
    };
    sess.client_clock = effective;
    sess.seek_target = Some(effective);
    sess.audio_seek_target = Some(effective);

    controller::CACHE.with(|c| {
        let mut cache = c.borrow_mut();
        // `oxideav_mkv::bufio::BufInput::seek(Start)` defers calling `inner.seek()` until the
        // first read; propagate the exact Cue Cluster offset immediately so `pt_cache_seek_offset`
        // and `should_yield_for_next_block` anchor at `cluster_off` before the first `pt_step`.
        if cache.last_seek_offset < 0
            && let Some(off) = known_cluster_off
        {
            cache.last_seek_offset = off as i64;
        }
        if cache.last_seek_offset >= 0 {
            cache.last_read_offset = cache.last_seek_offset;
            cache.waiting_for_block = -1;
        }
    });
    sess.reset_decoders_for_seek();
    sess.audio_needs_fade_in = true;
    sess.controller.reset_for_seek(
        effective,
        0.0,
        sess.video_idx.is_some(),
        sess.audio_idx.is_some(),
        sess.video_mode,
    );
    if emit_init != 0
        && sess.video_mode == VideoOutputMode::Mse
        && let Some(cfg) = sess.mse_cfg.as_ref()
    {
        sess.out_queue.push_back(OutItem::MseInit(cfg.init_segment()));
    }
    st.out_pts = effective;
    0
}

/// Seeks directly to a known MKV/WebM Cluster byte offset `cluster_off` (with timestamp
/// `cue_time_secs`) without downloading the EOF `Cues` block. Injects `(cue_time_secs, cluster_off)`
/// into `seek_cues`, jumps the demuxer directly to `cluster_off` in O(1), and sets `pt_out_pts()`
/// to the effective landed time. Falls back to normal `pt_seek_ex` for non-MKV containers or
/// invalid offsets. Returns `0` on success, `-1` on error.
#[unsafe(no_mangle)]
pub extern "C" fn pt_seek_cluster_off(
    target_secs: f64,
    cluster_off: u64,
    cue_time_secs: f64,
    snap_keyframe: i32,
    emit_init: i32,
) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let direct = st.session.as_ref().and_then(|sess| {
            let layout = sess.mkv_layout?;
            if matches!(sess.container.as_str(), "matroska" | "webm")
                && cue_time_secs.is_finite()
                && cue_time_secs >= 0.0
                && cluster_off >= layout.segment_data_off
            {
                Some(SeekCue {
                    time_secs: cue_time_secs,
                    cluster_off,
                    rel_pos: 0,
                })
            } else {
                None
            }
        });
        seek_session_inner(&mut st, target_secs, direct, snap_keyframe, emit_init)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_seek_ex(target_secs: f64, snap_keyframe: i32, emit_init: i32) -> i32 {
    STATE.with(|cell| seek_session_inner(&mut cell.borrow_mut(), target_secs, None, snap_keyframe, emit_init))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_seek(target_secs: f64) -> i32 {
    pt_seek_ex(target_secs, 0, 1)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_set_clock(clock_secs: f64) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.client_clock = clock_secs.max(0.0);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_set_hidden(hidden: i32) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            let h = hidden != 0;
            sess.controller.page_hidden = h;
            sess.set_hidden(h);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_set_audio_queued(sec: f64) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.controller.set_audio_queued_sec(sec);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_set_media_bps(bps: f64) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.controller.set_media_bps(bps);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_set_net_bps(bps: f64) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.controller.set_net_bps(bps);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_apply_clock(
    time_secs: f64,
    wall_ms: f64,
    playing: i32,
    video_sec: f64,
    audio_sec: f64,
) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.controller
                .apply_clock(time_secs, wall_ms, playing != 0, video_sec, audio_sec);
            sess.client_clock = sess.controller.media_time(wall_ms);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_media_time(wall_ms: f64) -> f64 {
    STATE.with(|cell| {
        cell.borrow()
            .session
            .as_ref()
            .map_or(0.0, |s| s.controller.media_time(wall_ms))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_buffered_ahead(
    wall_ms: f64,
    wc_span_sec: f64,
    wc_in_flight: u32,
) -> i32 {
    STATE.with(|cell| {
        cell.borrow()
            .session
            .as_ref()
            .map_or(0, |s| i32::from(s.controller.buffered_ahead(wall_ms, wc_span_sec, wc_in_flight)))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_on_video_frame(pts_secs: f64) {
    STATE.with(|cell| {
        if let Some(sess) = cell.borrow_mut().session.as_mut() {
            sess.controller.on_video_frame(pts_secs);
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_evict_cut(
    now_secs: f64,
    keep_behind_secs: f64,
    b0_secs: f64,
    b_end_secs: f64,
) -> f64 {
    STATE.with(|cell| {
        cell.borrow_mut()
            .session
            .as_mut()
            .map_or(0.0, |s| s.controller.safe_mse_evict_cut(now_secs, keep_behind_secs, b0_secs, b_end_secs))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_max_evict_cap(now_secs: f64, keep_behind_secs: f64) -> f64 {
    STATE.with(|cell| {
        cell.borrow()
            .session
            .as_ref()
            .map_or(0.0, |s| s.controller.max_safe_evict_cap(now_secs, keep_behind_secs))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_prefetch_plan(base_block: u32, total_bytes: u64, block_bytes: u32) -> u64 {
    let (_start_b, end_b, evict_b, _max_f) =
        controller::PlayerController::prefetch_plan(base_block, total_bytes, block_bytes);
    (u64::from(end_b) << 32) | u64::from(evict_b)
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_crop_due(w: u32) -> i32 {
    STATE.with(|cell| {
        cell.borrow_mut()
            .session
            .as_mut()
            .map_or(0, |s| i32::from(s.controller.crop_sample_due(w)))
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_ctrl_probe_crop(
    ptr: *const u8,
    len: usize,
    sw: u32,
    sh: u32,
    full_w: u32,
    full_h: u32,
    rgba: i32,
) -> i32 {
    if ptr.is_null() || len == 0 {
        return 0;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return 0;
        };
        let Some(c) = sess.controller.probe_letterbox(slice, sw, sh, full_w, full_h, rgba != 0) else {
            return 0;
        };
        st.out_x = c.left as i32;
        st.out_y = c.top as i32;
        st.out_w = c.right;
        st.out_h = c.bottom;
        st.out_cw = u32::from(c.full);
        1
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_crop_stats() -> u64 {
    STATE.with(|cell| {
        cell.borrow()
            .session
            .as_ref()
            .map_or(0, |s| {
                (u64::from(s.controller.crop_readbacks) << 32)
                    | u64::from(s.controller.stream_crop_same)
            })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_mse_tick(
    now_secs: f64,
    vt_secs: f64,
    b0_secs: f64,
    b_end_secs: f64,
    ready_state: u32,
    mse_stalled: i32,
    can_hard_sync: i32,
    duration_secs: f64,
    rebuffering: i32,
    mse_buffered_ahead_sec: f64,
    audio_queued_ahead_sec: f64,
    eof: i32,
) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return 0;
        };
        let act = sess.controller.evaluate_mse_tick(
            now_secs,
            vt_secs,
            b0_secs,
            b_end_secs,
            ready_state,
            mse_stalled != 0,
            can_hard_sync != 0,
            duration_secs,
            rebuffering != 0,
            mse_buffered_ahead_sec,
            audio_queued_ahead_sec,
            eof != 0,
        );
        st.out_pts = act.evict_to;
        st.out_dur = act.snap_to;
        st.out_w = (act.playback_rate * 1000.0).round() as u32;
        st.out_h = (act.max_evict_cap * 1000.0).round() as u32;
        st.out_x = i32::from(act.exit_rebuffer);
        1
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_ctrl_return_sync(
    use_mse: i32,
    was_hidden: i32,
    is_avi: i32,
    audio_secs: f64,
    video_secs: f64,
    mse_buffered_at_audio: f64,
    sb_updating: i32,
) -> u32 {
    let (mode, _target) = controller::PlayerController::evaluate_return_sync(
        use_mse != 0,
        was_hidden != 0,
        is_avi != 0,
        audio_secs,
        video_secs,
        mse_buffered_at_audio,
        sb_updating != 0,
    );
    mode
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_all() {
    controller::CACHE.with(|c| c.borrow_mut().clear_all());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_reset_stream() {
    controller::CACHE.with(|c| c.borrow_mut().reset_stream_state());
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_head(ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_head_bytes(slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_tail(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_tail_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_tail(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_tail_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_tail(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_tail_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_prewarm(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_prewarm_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_prewarm(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_prewarm_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_partial(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_partial_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_partial(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_partial_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_bytes() -> u32 {
    controller::CACHE.with(|c| c.borrow().total_bytes())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_miss_offset() -> u64 {
    controller::CACHE.with(|c| c.borrow().miss_offset())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_miss_len() -> u32 {
    controller::CACHE.with(|c| c.borrow().miss_len())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_seek_offset() -> i64 {
    controller::CACHE.with(|c| c.borrow().last_seek_offset)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_set_partial(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().set_partial_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_append_partial(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().append_partial_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_set_prewarm(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        controller::CACHE.with(|c| c.borrow_mut().clear_prewarm());
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().set_prewarm_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_prewarm() {
    controller::CACHE.with(|c| c.borrow_mut().clear_prewarm());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_promote_prewarm() -> i32 {
    controller::CACHE.with(|c| i32::from(c.borrow_mut().promote_prewarm()))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_prewarm_end() -> u64 {
    controller::CACHE.with(|c| c.borrow().prewarm_end())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_block(idx: u32, ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len == 0 {
        return -1;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_block_bytes(idx, slice))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_block(idx: u32, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_block_slot(idx, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_block(idx: u32, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_block_slot(idx, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_chunk(idx: u32, write_off: usize, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_chunk_slot(idx, write_off, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_chunk(idx: u32, new_valid_len: usize, complete: i32) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_chunk_slot(idx, new_valid_len, complete != 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_block_state(idx: u32) -> u32 {
    controller::CACHE.with(|c| c.borrow().block_state(idx))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_set_stream_len(stream_len: u64) {
    controller::CACHE.with(|c| c.borrow_mut().set_stream_len(stream_len));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_set_inflight(idx: u32, active: i32) {
    controller::CACHE.with(|c| c.borrow_mut().set_worker_inflight(idx, active != 0));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_inflight() {
    controller::CACHE.with(|c| c.borrow_mut().clear_worker_inflight());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_take_read_req() -> u32 {
    controller::CACHE.with(|c| c.borrow_mut().take_read_req())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_block_count() -> u32 {
    controller::CACHE.with(|c| c.borrow().block_count())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_read_cached(
    offset: u64,
    dst_ptr: *mut u8,
    len: usize,
    streaming_mode: i32,
) -> usize {
    if dst_ptr.is_null() || len == 0 {
        return 0;
    }
    let dst = unsafe { std::slice::from_raw_parts_mut(dst_ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().read_cached(offset, dst, streaming_mode != 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_should_yield(
    streaming_mode: i32,
    page_hidden: i32,
    stream_len: u64,
    now_ms: f64,
) -> u32 {
    controller::CACHE.with(|c| {
        c.borrow_mut()
            .should_yield_for_next_block(streaming_mode != 0, page_hidden != 0, stream_len, now_ms)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_next_hidden_block(stream_len: u64) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().next_hidden_prefetch_block(stream_len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_hidden_done(idx: u32) {
    controller::CACHE.with(|c| c.borrow_mut().hidden_done(idx));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_hidden_clear() {
    controller::CACHE.with(|c| c.borrow_mut().hidden_clear());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_last_posted_block() -> i32 {
    controller::CACHE.with(|c| c.borrow().last_posted_block)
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

    // Cap pre-clock hidden GOP reference frames decoded per step so returning to a software-decoded
    // stream (e.g. 1080p VC-1/HEVC) yields every ~25-40 ms instead of freezing the worker for seconds.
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

/// Fused Worker pump step: checks block-yield, advances media clock, decodes/muxes one item,
/// drains pending cache read request, computes buffered-ahead + MSE evict cap, and writes all
/// outputs into `StepSlot` in one FFI call instead of ~15 separate calls.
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
        // Always drain already-queued outputs (such as post-seek MseInit) or already-peeked
        // startup packets before checking read-ahead yield so MSE receives init + frame 0 in <1 ms.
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
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn build_cluster(timecode_ms: u64, track_num: u64, payload: &[u8]) -> Vec<u8> {
        let mut c_body = Vec::new();
        ebml_uint(&mut c_body, 0xE7, timecode_ms); // Cluster Timestamp
        let mut sb = Vec::with_capacity(4 + payload.len());
        sb.push(0x80 | (track_num as u8)); // 1-byte VINT track number
        sb.extend_from_slice(&0i16.to_be_bytes()); // relative timestamp 0
        sb.push(0x80); // keyframe flag
        sb.extend_from_slice(payload);
        ebml_bytes(&mut c_body, 0xA3, &sb); // SimpleBlock
        let mut out = Vec::new();
        ebml_bytes(&mut out, 0x1F43_B675, &c_body); // Cluster
        out
    }

    /// One block or sample: time in ms, keyframe mark, and synthetic NAL units (type, payload byte).
    type HevcUnit = (i64, bool, Vec<(u8, u8)>);

    /// A Matroska file with one HEVC track and one cluster, one `SimpleBlock` per unit.
    fn build_hevc_mkv(units: &[HevcUnit]) -> Vec<u8> {
        let mut ebml = Vec::new();
        ebml_uint(&mut ebml, 0x4286, 1); // EBMLVersion
        ebml_uint(&mut ebml, 0x42F7, 1); // EBMLReadVersion
        ebml_uint(&mut ebml, 0x42F2, 4); // EBMLMaxIDLength
        ebml_uint(&mut ebml, 0x42F3, 8); // EBMLMaxSizeLength
        ebml_bytes(&mut ebml, 0x4282, b"matroska");
        ebml_uint(&mut ebml, 0x4287, 4); // DocTypeVersion
        ebml_uint(&mut ebml, 0x4285, 2); // DocTypeReadVersion

        let mut info = Vec::new();
        ebml_uint(&mut info, 0x2AD7B1, 1_000_000); // TimestampScale: 1 ms

        // An hvcC record without parameter set arrays: Main 10, level 5.0, 4-byte NAL lengths.
        let mut hvcc = vec![1u8, 0x02, 0x20, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 150];
        hvcc.extend_from_slice(&[0xF0, 0, 0xFC, 0xFD, 0xFA, 0xFA, 0, 0, 0x03, 0]);
        let mut video = Vec::new();
        ebml_uint(&mut video, 0xB0, 3840); // PixelWidth
        ebml_uint(&mut video, 0xBA, 2160); // PixelHeight
        let mut entry = Vec::new();
        ebml_uint(&mut entry, 0xD7, 1); // TrackNumber
        ebml_uint(&mut entry, 0x73C5, 1); // TrackUID
        ebml_uint(&mut entry, 0x83, 1); // TrackType = video
        ebml_bytes(&mut entry, 0x86, b"V_MPEGH/ISO/HEVC"); // CodecID
        ebml_bytes(&mut entry, 0x63A2, &hvcc); // CodecPrivate
        ebml_bytes(&mut entry, 0xE0, &video);
        let mut tracks = Vec::new();
        ebml_bytes(&mut tracks, 0xAE, &entry);

        let mut cluster = Vec::new();
        ebml_uint(&mut cluster, 0xE7, 0); // Cluster Timestamp
        for (ms, key, nals) in units {
            let mut block = vec![0x81]; // track 1
            block.extend_from_slice(&(*ms as i16).to_be_bytes());
            block.push(if *key { 0x80 } else { 0 });
            for &(kind, payload) in nals {
                block.extend_from_slice(&4u32.to_be_bytes());
                block.extend_from_slice(&[kind << 1, 1, payload, 0x80]);
            }
            ebml_bytes(&mut cluster, 0xA3, &block);
        }

        let mut segment = Vec::new();
        ebml_bytes(&mut segment, 0x1549_A966, &info);
        ebml_bytes(&mut segment, 0x1654_AE6B, &tracks);
        ebml_bytes(&mut segment, 0x1F43_B675, &cluster);
        let mut file = Vec::new();
        ebml_bytes(&mut file, 0x1A45_DFA3, &ebml);
        ebml_bytes(&mut file, 0x1853_8067, &segment);
        file
    }

    /// The NAL units of a sample with 4-byte lengths, which must fill it.
    fn hevc_sample_nals(sample: &[u8]) -> Vec<(u8, u8)> {
        let mut nals = Vec::new();
        let mut rest = sample;
        while !rest.is_empty() {
            let len = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
            nals.push(((rest[4] >> 1) & 0x3F, rest[6]));
            rest = &rest[4 + len..];
        }
        nals
    }

    /// The samples of one fMP4 segment, read from its `tfdt`, `trun` and `mdat`.
    fn fmp4_samples(seg: &[u8]) -> Vec<HevcUnit> {
        let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
        let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
        let tfdt = find(b"tfdt") + 4;
        let mut dts = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
        let trun = find(b"trun") + 4;
        let mut data = find(b"mdat");
        let mut out = Vec::new();
        for i in 0..u32_at(trun) as usize {
            let at = trun + 8 + i * 16;
            let size = u32_at(at + 4) as usize;
            let pts = dts + i64::from(u32_at(at + 12) as i32);
            out.push((pts / 90, u32_at(at + 8) == 0x0200_0000, hevc_sample_nals(&seg[data..data + size])));
            dts += i64::from(u32_at(at));
            data += size;
        }
        assert_eq!(data, seg.len(), "the samples fill the mdat box");
        out
    }

    /// Plays a Matroska file with these blocks through the ABI. Returns what the browser gets.
    fn browser_gets(units: &[HevcUnit], mode: i32) -> Vec<HevcUnit> {
        let mut got = Vec::new();
        play_through_abi(units, mode, |step, out| match step {
            STEP_MSE_SEGMENT => got.extend(fmp4_samples(out)),
            STEP_VIDEO_PACKET => got.push((
                (pt_out_pts() * 1_000.0).round() as i64,
                pt_out_w() != 0,
                hevc_sample_nals(out),
            )),
            _ => {}
        });
        got
    }

    /// Plays a Matroska file with these blocks through the ABI and hands each output to `each`.
    fn play_through_abi(units: &[HevcUnit], mode: i32, mut each: impl FnMut(i32, &[u8])) {
        let file = build_hevc_mkv(units);
        let len = file.len() as u64;
        pt_cache_clear_all();
        pt_cache_set_stream_len(len);
        unsafe { pt_cache_put_head(file.as_ptr(), file.len()) };
        ffi::test_host::install(len, move |offset, dst| {
            let from = (offset as usize).min(file.len());
            let n = dst.len().min(file.len() - from);
            dst[..n].copy_from_slice(&file[from..from + n]);
            n as isize
        });
        let ext = b"mkv";
        assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
        assert_eq!(pt_configure(0, -1, -1, mode), 0);
        let mut ended = false;
        for _ in 0..1_000 {
            let step = pt_step();
            match step {
                STEP_EOF => {
                    ended = true;
                    break;
                }
                STEP_MSE_SEGMENT | STEP_VIDEO_PACKET => {
                    each(step, unsafe { std::slice::from_raw_parts(pt_out_ptr(), pt_out_len()) })
                }
                STEP_MSE_INIT | STEP_YIELD | STEP_YIELD_BLOCK => {}
                other => panic!("step {other}"),
            }
        }
        assert!(ended, "the file ends");
        pt_close();
        pt_cache_clear_all();
        ffi::test_host::clear();
    }

    /// Each sample of one fMP4 segment as (decode time, presentation time) in 90 kHz ticks.
    fn fmp4_sample_times(seg: &[u8]) -> Vec<(i64, i64)> {
        let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
        let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
        let tfdt = find(b"tfdt") + 4;
        let mut dts = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
        let trun = find(b"trun") + 4;
        let mut times = Vec::new();
        for i in 0..u32_at(trun) as usize {
            let at = trun + 8 + i * 16;
            times.push((dts, dts + i64::from(u32_at(at + 12) as i32)));
            dts += i64::from(u32_at(at));
        }
        times
    }

    /// A B-pyramid stream (decode order I, then P+4, B+2, b+1, b+3 per mini-GOP) at 24000/1001 fps
    /// with millisecond Matroska times, as an H.264 Blu-ray remux carries it. Every picture must
    /// decode no later than it shows: a browser handed a later decode time removes buffered
    /// pictures as overlaps, splits the buffered range and freezes the picture at the gap.
    #[test]
    fn browser_decodes_every_reordered_picture_before_it_shows() {
        let ms = |frame: i64| (frame * 1001 + 12) / 24;
        let mut blocks: Vec<HevcUnit> = Vec::new();
        for gop in 0..3i64 {
            let first = gop * 21;
            blocks.push((ms(first), true, vec![(32, 1), (33, 2), (34, 3), (19, gop as u8)]));
            for mini in 0..5 {
                let base = first + mini * 4;
                for step in [4, 2, 1, 3] {
                    blocks.push((ms(base + step), false, vec![(1, (base + step) as u8)]));
                }
            }
        }
        let mut samples = Vec::new();
        play_through_abi(&blocks, MODE_MSE, |step, out| {
            if step == STEP_MSE_SEGMENT {
                samples.extend(fmp4_sample_times(out));
            }
        });
        assert_eq!(samples.len(), blocks.len(), "every picture reaches the browser");
        for pair in samples.windows(2) {
            assert!(pair[0].0 < pair[1].0, "decode times rise: {pair:?}");
        }
        for &(dts, pts) in &samples {
            assert!(dts <= pts, "picture at {pts} decodes later, at {dts}");
        }
        let mut shown: Vec<i64> = samples.iter().map(|&(_, pts)| pts / 90).collect();
        shown.sort_unstable();
        let mut expected: Vec<i64> = blocks.iter().map(|b| b.0).collect();
        expected.sort_unstable();
        assert_eq!(shown, expected, "presentation times are unchanged");
    }

    /// One fMP4 segment as its base decode time and each sample's (decode time, presentation
    /// time, duration) in 90 kHz ticks.
    fn fmp4_segment_clock(seg: &[u8]) -> (i64, Vec<(i64, i64, i64)>) {
        let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
        let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
        let tfdt = find(b"tfdt") + 4;
        let base = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
        let trun = find(b"trun") + 4;
        let mut dts = base;
        let mut samples = Vec::new();
        for i in 0..u32_at(trun) as usize {
            let at = trun + 8 + i * 16;
            let dur = i64::from(u32_at(at));
            samples.push((dts, dts + i64::from(u32_at(at + 12) as i32), dur));
            dts += dur;
        }
        (base, samples)
    }

    /// Plays `blocks` (millisecond times, the first a keyframe at 0) through the ABI in MSE mode
    /// and checks the decode clock a browser needs to keep every picture buffered: the stream
    /// starts decoding at 0, no segment leaves a decode gap after the previous one wider than the
    /// millisecond rounding of the block times (a browser treats a wide gap as a discontinuity
    /// and drops pictures up to the next keyframe), decode times rise, no picture decodes after
    /// it shows, and every presentation time is the block's own.
    fn assert_browser_decode_clock(blocks: &[HevcUnit]) {
        let mut segs = Vec::new();
        play_through_abi(blocks, MODE_MSE, |step, out| {
            if step == STEP_MSE_SEGMENT {
                segs.push(fmp4_segment_clock(out));
            }
        });
        assert!(segs.len() > 2, "the stream spans several segments, got {}", segs.len());
        assert_eq!(segs[0].0, 0, "the stream starts decoding at 0");
        for (k, pair) in segs.windows(2).enumerate() {
            let (base, samples) = &pair[0];
            let end = base + samples.iter().map(|s| s.2).sum::<i64>();
            assert!(pair[1].0 < end + 90, "segment {} starts decoding at {}, after segment {k} ends at {end}", k + 1, pair[1].0);
        }
        let samples: Vec<(i64, i64, i64)> = segs.iter().flat_map(|s| s.1.iter().copied()).collect();
        assert_eq!(samples.len(), blocks.len(), "every picture reaches the browser");
        for pair in samples.windows(2) {
            assert!(pair[0].0 < pair[1].0, "decode times rise: {pair:?}");
        }
        for (k, (_, seg)) in segs.iter().enumerate() {
            for &(dts, pts, _) in seg {
                assert!(dts <= pts, "segment {k}: picture at {pts} decodes later, at {dts}");
            }
        }
        let mut shown: Vec<i64> = samples.iter().map(|s| s.1).collect();
        shown.sort_unstable();
        let mut expected: Vec<i64> = blocks.iter().map(|b| b.0 * 90).collect();
        expected.sort_unstable();
        assert_eq!(shown, expected, "presentation times are exactly the blocks' times");
    }

    /// Matroska millisecond time of frame `frame` at 24000/1001 fps.
    fn ms_24p(frame: i64) -> i64 {
        (frame * 1001 + 12) / 24
    }

    fn keyframe_24p(frame: i64) -> HevcUnit {
        (ms_24p(frame), true, vec![(32, 1), (33, 2), (34, 3), (19, frame as u8)])
    }

    fn picture_24p(frame: i64) -> HevcUnit {
        (ms_24p(frame), false, vec![(1, frame as u8)])
    }

    /// The Blu-ray B-pyramid (I, then P+4, B+2, b+1, b+3 per mini-GOP) keeps an exact, gap-free
    /// decode clock across every segment.
    #[test]
    fn browser_decode_clock_holds_across_b_pyramid_segments() {
        let mut blocks = Vec::new();
        for gop in 0..3i64 {
            let first = gop * 21;
            blocks.push(keyframe_24p(first));
            for mini in 0..5 {
                for step in [4, 2, 1, 3] {
                    blocks.push(picture_24p(first + mini * 4 + step));
                }
            }
        }
        assert_browser_decode_clock(&blocks);
    }

    /// An adaptive encoder starts without reordering (I P P P), then reorders one picture (P B),
    /// then switches to a B-pyramid, then back to I P P P. The lead decode times need grows twice
    /// after the first segment and then is no longer needed; no picture may decode after it shows.
    #[test]
    fn browser_decode_clock_holds_when_reordering_grows_mid_stream() {
        let mut blocks = vec![keyframe_24p(0)];
        let mut f = 0i64;
        for _ in 0..40 {
            f += 1;
            blocks.push(picture_24p(f));
        }
        for _ in 0..20 {
            blocks.push(picture_24p(f + 2));
            blocks.push(picture_24p(f + 1));
            f += 2;
        }
        for _ in 0..20 {
            for step in [4, 2, 1, 3] {
                blocks.push(picture_24p(f + step));
            }
            f += 4;
        }
        for _ in 0..20 {
            f += 1;
            blocks.push(picture_24p(f));
        }
        assert_browser_decode_clock(&blocks);
    }

    /// Segments built one after another, without lookahead: an I P P P segment, then a P B
    /// segment whose B shows at the first presentation time after the first segment. The second
    /// segment starts decoding after the first segment's last picture and no later than the first
    /// segment ends, and its B decodes no later than it shows.
    #[test]
    fn fmp4_segment_after_lead_growth_decodes_its_b_picture_in_time() {
        let pkt = |pts_90k: i64, sync: bool| crate::GopPacket { pts_90k, sync, data_4byte: vec![0, 0, 0, 1, 0x65] };
        let mut clock = crate::MseClock::default();
        let first: Vec<_> = (0..4).map(|i| pkt(i * 3750, i == 0)).collect();
        let (seg1, ..) = crate::build_fmp4_segment(1, &first, &[], 3750, &mut clock).unwrap();
        let (base1, samples1) = fmp4_segment_clock(&seg1);
        assert_eq!(base1, 0);
        assert_eq!(samples1.iter().map(|s| s.1).collect::<Vec<_>>(), [0, 3750, 7500, 11250]);
        let end1 = base1 + samples1.iter().map(|s| s.2).sum::<i64>();
        let second = [pkt(5 * 3750, false), pkt(4 * 3750, false)];
        let (seg2, start2, end2) = crate::build_fmp4_segment(2, &second, &[], 3750, &mut clock).unwrap();
        let (base2, samples2) = fmp4_segment_clock(&seg2);
        assert!(base2 > samples1[3].0 && base2 <= end1, "the second segment starts decoding at {base2}, within ({}, {end1}]", samples1[3].0);
        assert_eq!(samples2.iter().map(|s| s.1).collect::<Vec<_>>(), [5 * 3750, 4 * 3750]);
        for &(dts, pts, _) in samples1.iter().chain(&samples2) {
            assert!(dts <= pts, "picture at {pts} decodes later, at {dts}");
        }
        assert!(samples1[3].0 < samples2[0].0 && samples2[0].0 < samples2[1].0, "decode times rise");
        assert_eq!((start2, end2), (4.0 * 3750.0 / 90_000.0, 6.0 * 3750.0 / 90_000.0));
    }

    /// At the end of each group the last picture has no RPU, and a block without a picture has it.
    /// The NAL types and times come from a device log; the payloads are synthetic.
    #[test]
    fn browser_gets_every_dolby_vision_picture_with_its_rpu() {
        let blocks: Vec<HevcUnit> = vec![
            (0, true, vec![(32, 1), (33, 2), (34, 3), (39, 4), (21, 5), (62, 6)]),
            (42, false, vec![(39, 7), (1, 8), (62, 9)]),
            (83, false, vec![(39, 10), (1, 11)]),
            (125, false, vec![(32, 1), (33, 2), (34, 3), (62, 12)]),
            (125, true, vec![(32, 1), (33, 2), (34, 3), (39, 13), (21, 14), (62, 15)]),
            (167, false, vec![(39, 16), (1, 17)]),
            (208, false, vec![(32, 1), (33, 2), (34, 3), (62, 18)]),
            (208, true, vec![(32, 1), (33, 2), (34, 3), (39, 19), (21, 20), (62, 21)]),
        ];
        let pictures: Vec<HevcUnit> = vec![
            (0, true, vec![(32, 1), (33, 2), (34, 3), (39, 4), (21, 5), (62, 6)]),
            (42, false, vec![(39, 7), (1, 8), (62, 9)]),
            (83, false, vec![(39, 10), (1, 11), (62, 12)]),
            (125, true, vec![(32, 1), (33, 2), (34, 3), (39, 13), (21, 14), (62, 15)]),
            (167, false, vec![(39, 16), (1, 17), (62, 18)]),
            (208, true, vec![(32, 1), (33, 2), (34, 3), (39, 19), (21, 20), (62, 21)]),
        ];
        let got = [MODE_MSE, MODE_WEBCODECS].map(|mode| browser_gets(&blocks, mode));
        assert_eq!(got, [pictures.clone(), pictures], "MSE, then WebCodecs");
    }

    /// The same without Dolby Vision: parameter sets in a block of their own go into the next picture.
    #[test]
    fn browser_never_gets_a_sample_without_a_picture() {
        let blocks: Vec<HevcUnit> = vec![
            (0, true, vec![(32, 1), (33, 2), (34, 3), (19, 4)]),
            (42, false, vec![(1, 5)]),
            (83, false, vec![(32, 6), (33, 7), (34, 8)]),
            (83, true, vec![(39, 9), (19, 10)]),
            (125, false, vec![(1, 11)]),
        ];
        let pictures: Vec<HevcUnit> = vec![
            (0, true, vec![(32, 1), (33, 2), (34, 3), (19, 4)]),
            (42, false, vec![(1, 5)]),
            (83, true, vec![(32, 6), (33, 7), (34, 8), (39, 9), (19, 10)]),
            (125, false, vec![(1, 11)]),
        ];
        let got = [MODE_MSE, MODE_WEBCODECS].map(|mode| browser_gets(&blocks, mode));
        assert_eq!(got, [pictures.clone(), pictures], "MSE, then WebCodecs");
    }

    /// Builds the front header + Cluster 0 of a virtual 10 GiB MKV whose `SeekHead` points to a
    /// deferred EOF `Cues` (or secondary `SeekHead`) at `tail_abs_off` without writing the tail.
    fn build_virtual_large_mkv_head(
        total_len: u64,
        tail_target_id: u32,
        tail_abs_off: u64,
        video_track_num: u64,
        timecode_scale_ns: u64,
    ) -> (Vec<u8>, u64) {
        let mut ebml_body = Vec::new();
        ebml_uint(&mut ebml_body, 0x4286, 1); // EBMLVersion
        ebml_uint(&mut ebml_body, 0x42F7, 1); // EBMLReadVersion
        ebml_uint(&mut ebml_body, 0x42F2, 4); // EBMLMaxIDLength
        ebml_uint(&mut ebml_body, 0x42F3, 8); // EBMLMaxSizeLength
        ebml_bytes(&mut ebml_body, 0x4282, b"matroska");
        ebml_uint(&mut ebml_body, 0x4287, 4); // DocTypeVersion
        ebml_uint(&mut ebml_body, 0x4285, 2); // DocTypeReadVersion

        let mut head = Vec::new();
        ebml_bytes(&mut head, 0x1A45_DFA3, &ebml_body);
        // Segment header with fixed 8-byte VINT size covering `total_len`.
        head.extend_from_slice(&0x1853_8067u32.to_be_bytes());
        let seg_data_off = (head.len() + 8) as u64;
        let seg_size = total_len - seg_data_off;
        let seg_size_vint = seg_size | (1u64 << 56);
        head.extend_from_slice(&seg_size_vint.to_be_bytes());
        assert_eq!(head.len() as u64, seg_data_off);

        // SeekHead referencing `tail_target_id` at `tail_abs_off - seg_data_off`.
        let mut seek_body = Vec::new();
        ebml_bytes(&mut seek_body, 0x53AB, &tail_target_id.to_be_bytes());
        ebml_uint(&mut seek_body, 0x53AC, tail_abs_off - seg_data_off);
        let mut sh_body = Vec::new();
        ebml_bytes(&mut sh_body, 0x4DBB, &seek_body);
        ebml_bytes(&mut head, 0x114D_9B74, &sh_body);

        // Info with explicit TimestampScale and Duration (600_000 ticks = 600s when 1ms scale).
        let mut info_body = Vec::new();
        ebml_uint(&mut info_body, 0x2AD7B1, timecode_scale_ns);
        ebml_bytes(&mut info_body, 0x4489, &600_000.0f64.to_be_bytes());
        ebml_bytes(&mut head, 0x1549_A966, &info_body);

        // Tracks: primary video track using `video_track_num` (e.g. TrackNumber = 2).
        let mut vid_body = Vec::new();
        ebml_uint(&mut vid_body, 0xB0, 3840); // PixelWidth
        ebml_uint(&mut vid_body, 0xBA, 2160); // PixelHeight
        let mut te_body = Vec::new();
        ebml_uint(&mut te_body, 0xD7, video_track_num); // TrackNumber
        ebml_uint(&mut te_body, 0x73C5, 1234); // TrackUID
        ebml_uint(&mut te_body, 0x83, 1); // TrackType = video
        ebml_bytes(&mut te_body, 0x86, b"V_VP9"); // CodecID
        ebml_bytes(&mut te_body, 0xE0, &vid_body);
        let mut tracks_body = Vec::new();
        ebml_bytes(&mut tracks_body, 0xAE, &te_body);
        ebml_bytes(&mut head, 0x1654_AE6B, &tracks_body);

        // Cluster 0 at t = 0 ms, padded to 64 KiB like a real initial block-0 head fetch.
        head.extend_from_slice(&build_cluster(0, video_track_num, &[0x82, 0x49, 0x83, 0x42, 0x00, 0x11]));
        if head.len() < 64 * 1024 {
            let pad = (64 * 1024) - head.len();
            let mut void_body = vec![0u8; pad.saturating_sub(4)];
            ebml_bytes(&mut head, 0xEC, &void_body);
            void_body.clear();
            head.resize(64 * 1024, 0);
        }
        (head, seg_data_off)
    }

    #[test]
    fn fast_open_emits_mkv_layout_and_direct_cluster_seek_skips_eof_cues() {
        let total_len: u64 = 10 * 1024 * 1024 * 1024; // 10 GiB virtual MKV
        let tail_cues_off: u64 = total_len - (7 * 1024 * 1024); // 7 MiB EOF Cues
        let target_cluster_off: u64 = 5 * 1024 * 1024 * 1024; // 5 GiB cluster
        let video_track_num = 2u64;
        let ts_scale_ns = 1_000_000u64;

        let (head, expected_seg_off) = build_virtual_large_mkv_head(
            total_len,
            MKV_ID_CUES,
            tail_cues_off,
            video_track_num,
            ts_scale_ns,
        );
        let target_payload = [0x82, 0x49, 0x83, 0x42, 0xDE, 0xAD, 0xBE, 0xEF];
        let target_cluster = build_cluster(300_000, video_track_num, &target_payload);

        let host_reads = Arc::new(AtomicUsize::new(0));
        let host_reads_c = Arc::clone(&host_reads);
        ffi::test_host::install(total_len, move |_offset, _dst| {
            host_reads_c.fetch_add(1, Ordering::Relaxed);
            -1
        });

        pt_cache_clear_all();
        pt_cache_set_stream_len(total_len);
        unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };

        let ext = b"mkv";
        let rc = unsafe { pt_open(ext.as_ptr(), ext.len()) };
        assert_eq!(rc, 0, "pt_open must succeed from head bytes with 0 tail reads");

        let manifest = unsafe {
            let slice = std::slice::from_raw_parts(pt_json_ptr(), pt_json_len());
            std::str::from_utf8(slice).unwrap().to_string()
        };
        assert!(
            manifest.contains(&format!(r#""mkvSegmentDataOff":{expected_seg_off}"#)),
            "manifest missing exact mkvSegmentDataOff: {manifest}"
        );
        assert!(
            manifest.contains(&format!(r#""mkvTimecodeScaleNs":{ts_scale_ns}"#)),
            "manifest missing mkvTimecodeScaleNs: {manifest}"
        );
        assert!(
            manifest.contains(&format!(r#""mkvVideoTrackNum":{video_track_num}"#)),
            "manifest missing mkvVideoTrackNum: {manifest}"
        );
        assert!(
            manifest.contains(&format!(r#""deferredTailOffset":{tail_cues_off}"#)),
            "manifest missing deferredTailOffset: {manifest}"
        );
        assert_eq!(parse_mkv_segment_data_offset(&head), Some(expected_seg_off));
        assert_eq!(host_reads.load(Ordering::Relaxed), 0);

        // Prewarm the target Cluster at 5 GiB into StreamCache (as Worker's prewarm/stream does).
        unsafe {
            pt_cache_set_partial(target_cluster_off, target_cluster.as_ptr(), target_cluster.len());
        }

        // 1. Direct cluster-offset seek via `pt_seek_cluster_off` without downloading 7 MiB Cues.
        let seek_rc = pt_seek_cluster_off(300.5, target_cluster_off, 300.0, 1, 0);
        assert_eq!(seek_rc, 0);
        assert!((pt_out_pts() - 300.0).abs() < 1e-3, "snapped pts={}", pt_out_pts());
        assert_eq!(pt_cache_seek_offset(), target_cluster_off as i64);
        assert_eq!(host_reads.load(Ordering::Relaxed), 0);

        // Verify the demuxer actually reads the exact packet at 5 GiB (`t = 300.0s`).
        STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            let sess = st.session.as_mut().unwrap();
            let pkt = sess.demuxer.next_packet().expect("demux packet at 5 GiB");
            assert_eq!(pkt.data, target_payload);
            assert_eq!(pkt.pts, Some(300_000));
        });

        // 2. Also verify `pt_inject_mkv_cue` + `pt_seek_hint` + `pt_seek_ex` on a second cluster at 7 GiB.
        let cluster2_off: u64 = 7 * 1024 * 1024 * 1024;
        let payload2 = [0x82, 0x49, 0x83, 0x42, 0xCA, 0xFE, 0xBA, 0xBE];
        let cluster2 = build_cluster(420_000, video_track_num, &payload2);
        unsafe {
            pt_cache_set_partial(cluster2_off, cluster2.as_ptr(), cluster2.len());
        }
        assert_eq!(pt_inject_mkv_cue(420.0, cluster2_off), 2);
        // Duplicate injection deduplicates cleanly.
        assert_eq!(pt_inject_mkv_cue(420.0, cluster2_off), 2);
        assert_eq!(pt_seek_hint(421.0), 1);
        assert!((pt_out_pts() - 420.0).abs() < 1e-6);
        assert_eq!(pt_out_dur() as u64, cluster2_off);

        assert_eq!(pt_seek_ex(421.0, 1, 0), 0);
        assert!((pt_out_pts() - 420.0).abs() < 1e-3);
        assert_eq!(pt_cache_seek_offset(), cluster2_off as i64);
        STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            let sess = st.session.as_mut().unwrap();
            let pkt = sess.demuxer.next_packet().expect("demux packet at 7 GiB");
            assert_eq!(pkt.data, payload2);
            assert_eq!(pkt.pts, Some(420_000));
        });
        assert_eq!(host_reads.load(Ordering::Relaxed), 0, "zero network reads during entire test");

        pt_close();
        pt_cache_clear_all();
        ffi::test_host::clear();
    }

    #[test]
    fn direct_cluster_seek_works_with_deferred_secondary_seekhead() {
        let total_len: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB virtual MKV
        let sh2_off: u64 = total_len - (4 * 1024 * 1024); // Deferred secondary SeekHead at EOF
        let target_cluster_off: u64 = 3 * 1024 * 1024 * 1024;
        let (head, _) = build_virtual_large_mkv_head(total_len, MKV_ID_SEEK_HEAD, sh2_off, 1, 1_000_000);
        let payload = [0x82, 0x49, 0x83, 0x42, 0x12, 0x34, 0x56, 0x78];
        let cluster = build_cluster(180_000, 1, &payload);

        let host_reads = Arc::new(AtomicUsize::new(0));
        let host_reads_c = Arc::clone(&host_reads);
        ffi::test_host::install(total_len, move |_offset, _| {
            host_reads_c.fetch_add(1, Ordering::Relaxed);
            -1
        });
        pt_cache_clear_all();
        pt_cache_set_stream_len(total_len);
        unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };

        let ext = b"mkv";
        assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
        unsafe { pt_cache_set_partial(target_cluster_off, cluster.as_ptr(), cluster.len()) };
        assert_eq!(pt_seek_cluster_off(180.0, target_cluster_off, 180.0, 1, 0), 0);
        assert_eq!(pt_cache_seek_offset(), target_cluster_off as i64);
        assert_eq!(host_reads.load(Ordering::Relaxed), 0);
        STATE.with(|cell| {
            let mut st = cell.borrow_mut();
            let sess = st.session.as_mut().unwrap();
            let pkt = sess.demuxer.next_packet().expect("demux packet at 3 GiB via secondary SeekHead");
            assert_eq!(pkt.data, payload);
            assert_eq!(pkt.pts, Some(180_000));
        });

        pt_close();
        pt_cache_clear_all();
        ffi::test_host::clear();
    }

    #[test]
    fn host_would_block_surfaces_step_need_bytes_cleanly_across_open_seek_and_step() {
        // Verify ABI JSON exposes needBytes: -3 and maxCacheBlocks: 7.
        let abi_len = pt_abi_json();
        let abi_json = unsafe {
            std::str::from_utf8(std::slice::from_raw_parts(pt_json_ptr(), abi_len))
                .unwrap()
                .to_string()
        };
        assert!(abi_json.contains(r#""needBytes":-3"#), "abi={abi_json}");
        assert!(abi_json.contains(r#""maxCacheBlocks":7"#), "abi={abi_json}");

        let total_len: u64 = 10 * 1024 * 1024 * 1024;
        let tail_cues_off: u64 = total_len - (4 * 1024 * 1024);
        let (head, _) = build_virtual_large_mkv_head(total_len, MKV_ID_CUES, tail_cues_off, 1, 1_000_000);

        // Install an async host reader that always returns HOST_WOULD_BLOCK (-2) on cache miss.
        ffi::test_host::install(total_len, |_offset, _dst| ffi::HOST_WOULD_BLOCK);
        pt_cache_clear_all();
        pt_cache_set_stream_len(total_len);

        // 1. pt_open with empty cache -> STEP_NEED_BYTES (-3) with miss at offset 0.
        let ext = b"mkv";
        let rc_open_miss = unsafe { pt_open(ext.as_ptr(), ext.len()) };
        assert_eq!(rc_open_miss, STEP_NEED_BYTES);
        assert_eq!(pt_cache_miss_offset(), 0);
        assert!(pt_cache_miss_len() > 0);

        // Populate head bytes and retry pt_open -> succeeds!
        unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };
        assert!(pt_cache_bytes() >= head.len() as u32);
        assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
        assert_eq!(pt_configure(0, -1, -1, MODE_WEBCODECS), 0);

        // 2. First pt_step consumes Cluster 0's cached packet, then hitting uncached bytes past 64 KiB
        //    returns STEP_NEED_BYTES without marking EOF or corrupting the session!
        let step1 = pt_step();
        assert_eq!(step1, STEP_VIDEO_PACKET);
        let step2 = pt_step();
        assert_eq!(step2, STEP_NEED_BYTES);
        assert!(pt_cache_miss_offset() >= head.len() as u64);
        assert!(pt_cache_miss_len() > 0);
        // Session is still intact (not EOF): pt_step_fast also surfaces STEP_NEED_BYTES cleanly.
        let step_fast = pt_step_fast(1000.0, 1, 0, 0, total_len, 1000.0, 0.0, 0);
        assert_eq!(step_fast, STEP_NEED_BYTES);

        // 3. pt_seek_ex without target bytes in cache (cueless bisection triggers miss) -> STEP_NEED_BYTES.
        let seek_miss = pt_seek_ex(300.0, 1, 0);
        assert_eq!(seek_miss, STEP_NEED_BYTES);
        assert!(pt_cache_miss_len() > 0);

        // Once the target cluster is populated via zero-copy alloc/commit partial + direct seek,
        // the session resumes cleanly with zero corruption!
        let target_off: u64 = 4 * 1024 * 1024 * 1024;
        let payload = [0x82, 0x49, 0x83, 0x42, 0xAA, 0xBB, 0xCC, 0xDD];
        let cluster = build_cluster(300_000, 1, &payload);
        let p_ptr = pt_cache_alloc_partial(target_off, cluster.len());
        assert!(!p_ptr.is_null());
        unsafe { std::ptr::copy_nonoverlapping(cluster.as_ptr(), p_ptr, cluster.len()) };
        assert_eq!(pt_cache_commit_partial(target_off, cluster.len()), cluster.len() as i32);
        assert_eq!(pt_seek_cluster_off(300.0, target_off, 300.0, 1, 0), 0);
        let step_after = pt_step();
        assert_eq!(step_after, STEP_VIDEO_PACKET);
        let out_bytes = unsafe { std::slice::from_raw_parts(pt_out_ptr(), pt_out_len()) };
        assert_eq!(out_bytes, &payload);

        pt_close();
        pt_cache_clear_all();
        ffi::test_host::clear();
    }
}
