use super::*;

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
