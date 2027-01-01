use crate::mkv::{SeekCue, build_synthetic_mkv_cues, build_synthetic_seekhead_with_cues,
                 build_synthetic_void_overlay};
use crate::range_source::{DEFER_TAIL_CUTOFF, DeferTailState, ExtraSlice, HttpRangeSource, SyntheticOverlay};
use crate::registry::*;
use crate::{OutItem, WebSession, controller};
use oxideav_core::{Demuxer, Frame, Packet, Segment, SubtitleCue, TimeBase, VideoFrame};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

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
        let Some((first, last)) = crate::ffi::find_nonzero_alpha_bounds(row)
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

impl WebSession {
    pub(super) fn rebuild_sub_decoder(&mut self) {
        self.sub_dec = None;
        self.sub_meta = None;
        self.dec_sub_idx = self.sub_idx;
        if let Some(si) = self.sub_idx
            && let Some(s) = self.stream_info(si)
        {
            // Bitmap coordinates use the video canvas; cap it at 1080p to bound PGS memory.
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
            self.sub_meta = Some((s.time_base, params.codec_id.as_str().to_owned()));
            self.sub_dec = open_decoder(&params);
        }
    }

    pub(super) fn backfill_subtitles_window(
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
            // A synthetic Cue lets cache-only backfill seek without fetching the entire index.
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
            let has_extra_slice = extra_slice.is_some();
            src.extra_slice = extra_slice;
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
                self.out_queue.rotate_right(added);
            }
            self.streaming_io.store(prev_streaming, Ordering::Relaxed);
            controller::CACHE.with(|c| {
                let mut cache = c.borrow_mut();
                cache.last_read_offset = prev_read_off;
                cache.last_seek_offset = prev_seek_off;
                cache.last_posted_block = prev_posted;
            });
            if added == 0 && !has_extra_slice {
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

    pub(super) fn handle_sub_packet(&mut self, pkt: Packet) {
        let Some((tb, ref codec_id)) = self.sub_meta else { return };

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

        if let Some(dec) = self.sub_dec.as_mut() {
            if dec.send_packet(&pkt).is_err() {
                return;
            }
            loop {
                match dec.receive_frame() {
                    Ok(Frame::Subtitle(cue)) => {
                        if let Some(item) = make_subtitle_cue(&cue, pkt_start, pkt_dur) {
                            self.out_queue.push_back(item);
                        }
                    }
                    Ok(Frame::Video(vf)) => {
                        let dur = vf
                            .display_duration()
                            .map(|d| d.as_secs_f64())
                            .or(pkt_dur)
                            .unwrap_or(5.0);
                        if let Some((x, y, w, h, cw, ch, rgba)) = extract_visible_rgba(&vf) {
                            self.out_queue.push_back(OutItem::SubBitmap {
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

    }
}
