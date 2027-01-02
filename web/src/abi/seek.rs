use super::*;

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

/// The worker supplies the absolute byte offset of a Matroska cluster.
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
                // A synthetic index is valid for only one seek.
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
