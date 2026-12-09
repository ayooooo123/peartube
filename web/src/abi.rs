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

#[unsafe(no_mangle)]
pub extern "C" fn pt_json_ptr() -> *const u8 {
    STATE.with(|c| c.borrow().json_buf.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_json_len() -> usize {
    STATE.with(|c| c.borrow().json_buf.len())
}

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
            r#"{{"tier":"{tier}","step":{{"needsFull":{STEP_NEEDS_FULL},"eof":{STEP_EOF},"mseInit":{STEP_MSE_INIT},"mseSegment":{STEP_MSE_SEGMENT},"videoRgba":{STEP_VIDEO_RGBA},"audioPlanarF32":{STEP_AUDIO_PLANAR_F32},"subText":{STEP_SUB_TEXT},"subBitmap":{STEP_SUB_BITMAP},"videoYuv420":{STEP_VIDEO_YUV420},"videoPacket":{STEP_VIDEO_PACKET},"yield":{STEP_YIELD},"yieldBlock":{STEP_YIELD_BLOCK}}},"mode":{{"software":{MODE_SOFTWARE},"mse":{MODE_MSE},"webcodecs":{MODE_WEBCODECS}}},"limits":{{"maxHiddenGops":{MAX_HIDDEN_GOPS},"maxGopPkts":{MAX_GOP_PKTS},"prefetchInFlight":{pf_in_flight},"prefetchLookahead":{pf_lookahead},"maxCacheBlocks":{max_cache_blocks}}}}}"#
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

/// Opens a demuxer from `ctx`, configuring Matroska/WebM for `SeekPrecision::Index` so HTTP
/// Range seeks jump directly to the Cue Cluster offset in O(1) without scanning 3-6 MiB forward
/// synchronously and rewinding back to the same offset. For large MKV/WebM streams (>4 MiB),
/// trailing EOF SeekHead targets (Cues/Tags) are deferred during initial open so frame 0 renders
/// with zero tail HTTP roundtrips, and the exact offset is returned for background prefetch.
fn open_demuxer_fast(
    ctx: &RuntimeContext,
    name: &str,
    mut src: HttpRangeSource,
) -> oxideav_core::Result<(Box<decode_order::DecodeOrderDemuxer>, Option<u64>, Vec<SeekCue>)> {
    #[cfg(feature = "lite")]
    if matches!(name, "matroska" | "webm") {
        let streaming = Arc::clone(&src.streaming);
        if src.len > DEFER_TAIL_CUTOFF {
            let defer = Arc::new(DeferTailState::new(DEFER_TAIL_CUTOFF));
            src.defer_tail = Some(Arc::clone(&defer));
            let res = oxideav_mkv::demux::open_typed(Box::new(src), &ctx.codecs);
            defer.active.store(false, Ordering::Relaxed);
            if let Ok(mut mkv) = res
                && !mkv.streams().is_empty()
            {
                let first_v = mkv
                    .streams()
                    .iter()
                    .find(|s| s.params.media_type == MediaType::Video)
                    .map(|s| s.index);
                let cues = mkv_cues_for_stream(&mkv, first_v);
                mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
                let deferred = defer.recorded_offset();
                return Ok((
                    decode_order::wrap(Box::new(mkv) as Box<dyn Demuxer>),
                    deferred,
                    cues,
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
            mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
            return Ok((decode_order::wrap(Box::new(mkv) as Box<dyn Demuxer>), None, cues));
        }
        let mut mkv = oxideav_mkv::demux::open_typed(Box::new(src), &ctx.codecs)?;
        let first_v = mkv
            .streams()
            .iter()
            .find(|s| s.params.media_type == MediaType::Video)
            .map(|s| s.index);
        let cues = mkv_cues_for_stream(&mkv, first_v);
        mkv.set_seek_precision(oxideav_mkv::demux::SeekPrecision::Index);
        return Ok((decode_order::wrap(Box::new(mkv) as Box<dyn Demuxer>), None, cues));
    }
    ctx.containers
        .open_demuxer(name, Box::new(src), &ctx.codecs)
        .map(|d| (decode_order::wrap(d), None, Vec::new()))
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
                Err(e) => return set_json_error(&mut st, &format!("Probe read error: {e}")),
            }
        }
        probe_buf.truncate(read_n);
        if let Err(e) = src.seek(SeekFrom::Start(0)) {
            return set_json_error(&mut st, &format!("Probe rewind error: {e}"));
        }

        // O(1) magic-byte fast path skips scanning 256 KiB across ~40 container probers.
        let mut opened: Option<(String, Box<decode_order::DecodeOrderDemuxer>, Option<u64>, Vec<SeekCue>)> = None;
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
                            Err(_) => break,
                        }
                    }
                    probe_buf.truncate(got);
                    let _ = src.seek(SeekFrom::Start(0));
                }
            }
            if let Ok((d, deferred_tail, cues)) = open_demuxer_fast(core_ctx, fast_name, src) {
                opened = Some((fast_name.to_string(), d, deferred_tail, cues));
            } else {
                #[cfg(feature = "full")]
                {
                    let full_ctx = &*FULL_REGISTRY;
                    let src2 = HttpRangeSource::new(Arc::clone(&streaming_io));
                    if let Ok((d, deferred_tail, cues)) = open_demuxer_fast(full_ctx, fast_name, src2) {
                        opened = Some((fast_name.to_string(), d, deferred_tail, cues));
                    }
                }
                #[cfg(not(feature = "full"))]
                if matches!(fast_name, "avi" | "ogg" | "flv" | "wav" | "flac") {
                    return set_needs_full_error(&mut st, "Container requires full codec engine");
                }
            }
        }

        let (container, mut demuxer, deferred_tail_offset, seek_cues) = if let Some(ok) = opened {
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
            let core_open = pick_container(core_ctx).and_then(|name| {
                open_demuxer_fast(core_ctx, &name, src)
                    .ok()
                    .map(|(d, dt, cues)| (name, d, dt, cues))
            });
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
                    let (d, dt, cues) = match open_demuxer_fast(full_ctx, &container, src2) {
                        Ok(ok) => ok,
                        Err(e) => return set_json_error(&mut st, &format!("Demuxer error ({container}): {e}")),
                    };
                    (container, d, dt, cues)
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

        // Peek up to 64 packets until the first video keyframe so `probe_mse_video` can inspect
        // in-band SPS/PPS, AV1 OBUs, VP9 profile bits, HDR10 SEI 137/144 (`mdcv`/`clli`), and DoVi RPUs (`dvcC`/`dvvC`).
        let mut peek_packets = VecDeque::new();
        if let Some(vi) = first_video
            && let Some(vs) = streams.iter().find(|s| s.index == vi)
            && matches!(vs.params.codec_id.as_str(), "h264" | "h265" | "hevc" | "av1" | "vp9")
        {
            for _ in 0..64 {
                let Ok(pkt) = demuxer.next_packet() else {
                    break;
                };
                let is_vkf = pkt.stream_index == vi && pkt.flags.keyframe;
                peek_packets.push_back(pkt);
                if is_vkf {
                    break;
                }
            }
        }
        let first_kf_bytes = first_video.and_then(|vi| {
            peek_packets
                .iter()
                .find(|p| p.stream_index == vi && p.flags.keyframe)
                .map(|p| p.data.as_slice())
        });
        let mse_cfg = first_video
            .and_then(|vi| streams.iter().find(|s| s.index == vi))
            .and_then(|vs| probe_mse_video(vs, first_kf_bytes));
        let first_kf_bytes = peek_packets.back().map(|p| p.data.as_slice());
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
        let needs_full = if cfg!(feature = "full") {
            false
        } else {
            let video_needs_full = first_video.is_some() && mse_cfg.is_none() && webcodecs_hint.is_none();
            let audio_needs_full = first_audio
                .and_then(|ai| streams.iter().find(|s| s.index == ai))
                .is_some_and(|s| !can_decode(&s.params));
            video_needs_full || audio_needs_full
        };
        let mut manifest = String::with_capacity(512 + tracks_json.len() + chapters_json.len());
        {
            use std::fmt::Write;
            let out_w = mse_cfg.as_ref().map_or(width, |c| c.width);
            let out_h = mse_cfg.as_ref().map_or(height, |c| c.height);
            let _ = write!(manifest, r#"{{"tier":"{ENGINE_TIER}","needsFull":{needs_full},"container":"#);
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
            manifest.push_str(r#","defaultSubtitle":null}"#);
        }
        st.json_buf = manifest.into_bytes();
        st.session = Some(WebSession {
            container,
            streaming_io,
            demuxer,
            standby_demuxer: None,
            seek_cues,
            deferred_tail_offset,
            streams,
            mse_cfg,
            peek_packets,
            out_queue: VecDeque::new(),
            frame_pool: Vec::with_capacity(6),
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
            video_next_pts: 0.0,
            video_seeded: false,
            drop_until_keyframe: false,
            client_clock: 0.0,
            video_hidden: false,
            replaying_hidden_gop: false,
            hidden_gops: VecDeque::new(),
            hidden_wc_gops: VecDeque::new(),
            hidden_gop_bytes: 0,
            mse_gop: Vec::new(),
            mse_seq: 0,
            mse_min_dts: 0,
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
        sess.hidden_wc_gops.clear();
        sess.hidden_gop_bytes = 0;
        if sess.video_mode == VideoOutputMode::Mse {
            sess.frame_pool.retain(|b| b.capacity() <= 512 * 1024);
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

/// Switches or disables the active subtitle track in-place without interrupting video/audio
/// decoding or MSE playback. Returns the number of cache-backfilled subtitle items queued at the
/// front of `out_queue` (`>= 0`), or `STEP_NEEDS_FULL` if `lite` WASM lacks the subtitle decoder.
#[unsafe(no_mangle)]
pub extern "C" fn pt_set_sub_stream(sub_stream: i32, cur_secs: f64) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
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
            let added = sess.backfill_subtitles_from_cache((cur_secs - 2.0).max(0.0), cur_secs + 18.0);
            return added.min(i32::MAX as usize) as i32;
        }
        0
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
        if !sess.seek_cues.is_empty() && sess.deferred_tail_offset.is_none() {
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
                let mut standby = decode_order::wrap(Box::new(mkv) as Box<dyn Demuxer>);
                standby.copy_trust_from(&sess.demuxer);
                sess.standby_demuxer = Some(standby);
                sess.seek_cues = cues;
                sess.deferred_tail_offset = None;
                return sess.seek_cues.len() as i32;
            }
        }
        0
    })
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

#[unsafe(no_mangle)]
pub extern "C" fn pt_seek_ex(target_secs: f64, snap_keyframe: i32, emit_init: i32) -> i32 {
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let Some(sess) = st.session.as_mut() else {
            return set_json_error(&mut st, "No open session");
        };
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
        let ticks = tb.ticks_of(clamped);

        sess.peek_packets.clear();
        sess.out_queue.clear();
        sess.hidden_gops.clear();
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
                        let mut wrapped = decode_order::wrap(Box::new(mkv) as Box<dyn Demuxer>);
                        wrapped.copy_trust_from(&sess.demuxer);
                        sess.demuxer = wrapped;
                        sess.deferred_tail_offset = None;
                    }
                    sess.streaming_io.store(prev_streaming, Ordering::Relaxed);
                }
            }
        }
        let active = sess.active_stream_indices();
        sess.demuxer.set_active_streams(&active);

        let landed_secs = match sess.demuxer.seek_to(seek_stream, ticks) {
            Ok(landed_ticks) => Some(tb.seconds_of(landed_ticks)),
            Err(_) => {
                let _ = sess.demuxer.seek_to(seek_stream, 0);
                None
            }
        };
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
    })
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
    if let Some(buf) = prev_out.into_owned_if_unique() {
        sess.recycle_buf(buf);
    }

    let mut safety = 0usize;
    while sess.out_queue.is_empty() && safety < 4096 {
        safety += 1;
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
                sess.demux_eof = true;
                sess.flush_eof();
                break;
            }
            Err(e) => {
                return set_json_error(st, &format!("Demux error: {e}"));
            }
        }
    }
    match sess.out_queue.pop_front() {
        // A 4,096-packet slice that skipped pre-seek TrueHD or hidden video is not EOF; yield 9 so the Worker pumps again.
        None => if sess.demux_eof { STEP_EOF } else { STEP_YIELD },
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
        let has_queued = st
            .session
            .as_ref()
            .is_some_and(|s| !s.out_queue.is_empty() || !s.peek_packets.is_empty());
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
        if code == STEP_YIELD_BLOCK {
            return STEP_YIELD_BLOCK;
        }
        let read_req = controller::CACHE.with(|c| c.borrow_mut().take_read_req());
        let (max_evict_cap, buffered_ahead) = if let Some(sess) = st.session.as_ref() {
            let cap = if code == STEP_MSE_SEGMENT {
                sess.controller.max_safe_evict_cap(st.out_dur, 1.5)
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
