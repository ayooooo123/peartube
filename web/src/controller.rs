mod cache;
pub(crate) use cache::CACHE;

use crate::VideoOutputMode;
use std::cell::RefCell;

pub const STREAM_BLOCK_BYTES: u64 = 2 * 1024 * 1024;
const HEAD_PROBE_KEEP_BYTES: usize = 768 * 1024;
const TAIL_PROBE_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_PARTIAL_BYTES: usize = 6 * 1024 * 1024;
const MAX_PREWARM_BYTES: usize = 6 * 1024 * 1024;

const MAX_TRACKED_KEYFRAMES: usize = 128;
const POST_SEEK_GRACE_MS: f64 = 600.0;

pub const PREFETCH_IN_FLIGHT: usize = 4;
pub const PREFETCH_LOOKAHEAD_BLOCKS: usize = 4;
pub const MAX_CACHE_BLOCKS: usize = 7;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MseTickAction {
    pub(crate) evict_to: f64,
    pub(crate) snap_to: f64,
    pub(crate) playback_rate: f64,
    pub(crate) max_evict_cap: f64,
    pub(crate) exit_rebuffer: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CropRect {
    pub(crate) left: u32,
    pub(crate) top: u32,
    pub(crate) right: u32,
    pub(crate) bottom: u32,
    pub(crate) full: bool,
}

#[derive(Default)]
pub(crate) struct PlayerController {
    pub(crate) has_video: bool,
    pub(crate) has_audio: bool,
    pub(crate) video_mode: VideoOutputMode,
    pub(crate) page_hidden: bool,
    pub(crate) hidden_replay_pending: bool,
    pub(crate) clock_media: f64,
    pub(crate) clock_wall_ms: f64,
    pub(crate) clock_playing: bool,
    pub(crate) last_credit_wall_ms: f64,
    pub(crate) queued_video_sec: f64,
    pub(crate) queued_audio_sec: f64,
    pub(crate) last_video_pts: Option<f64>,
    pub(crate) last_mse_seg_end: f64,
    pub(crate) mse_keyframes: Vec<f64>,
    pub(crate) stream_crop: Option<CropRect>,
    pub(crate) stream_crop_candidate: Option<CropRect>,
    pub(crate) stream_crop_same: u32,
    pub(crate) stream_crop_frames: u32,
    pub(crate) last_sampled_w: u32,
    pub(crate) crop_readbacks: u32,
    pub(crate) post_seek_grace_pending: bool,
    pub(crate) post_seek_grace_until_ms: f64,
    /// Estimated media bytes per second.
    pub(crate) media_bps: f64,
    /// Measured network bytes per second.
    pub(crate) net_bps: f64,
}

impl PlayerController {
    pub(crate) fn write_rules_json(out: &mut String, duration_secs: f64) {
        use std::fmt::Write;
        let long = duration_secs >= 120.0;
        let min_mse = 0.04;
        let min_sw = 2;
        let min_audio = 0.03;
        let rebuf_v = if long { 0.65 } else { 0.30 };
        let rebuf_a = if long { 0.45 } else { 0.20 };
        let _ = write!(
            out,
            r#"{{"minMsePrimeLeadSec":{min_mse},"minSwPrimeFrames":{min_sw},"minAudioPrimeSec":{min_audio},"rebufferVideoSec":{rebuf_v},"rebufferAudioSec":{rebuf_a},"prefetchInFlight":{PREFETCH_IN_FLIGHT},"prefetchLookahead":{PREFETCH_LOOKAHEAD_BLOCKS},"evictTrailBlocks":2}}"#
        );
    }

    pub(crate) fn prefetch_plan(
        base_block: u32,
        total_bytes: u64,
        block_bytes: u32,
    ) -> (u32, u32, u32, u32) {
        let blk_sz = u64::from(block_bytes.max(1));
        let total_blocks = ((total_bytes + blk_sz - 1) / blk_sz) as u32;
        let end_excl = (base_block.saturating_add(PREFETCH_LOOKAHEAD_BLOCKS as u32 + 1)).min(total_blocks);
        let evict_before = base_block.saturating_sub(2);
        (base_block, end_excl, evict_before, PREFETCH_IN_FLIGHT as u32)
    }

    pub(crate) fn reset(
        &mut self,
        start_at: f64,
        wall_ms: f64,
        has_video: bool,
        has_audio: bool,
        video_mode: VideoOutputMode,
    ) {
        let clamped = start_at.max(0.0);
        self.has_video = has_video;
        self.has_audio = has_audio;
        self.video_mode = video_mode;
        self.clock_media = clamped;
        self.clock_wall_ms = wall_ms;
        self.clock_playing = false;
        self.last_credit_wall_ms = wall_ms;
        self.queued_video_sec = 0.0;
        self.queued_audio_sec = 0.0;
        self.last_video_pts = None;
        self.last_mse_seg_end = clamped;
        self.mse_keyframes.clear();
        self.stream_crop = None;
        self.stream_crop_candidate = None;
        self.stream_crop_same = 0;
        self.stream_crop_frames = 0;
        self.crop_readbacks = 0;
        self.post_seek_grace_pending = false;
        self.post_seek_grace_until_ms = 0.0;
        self.hidden_replay_pending = false;
    }

    pub(crate) fn reset_for_seek(
        &mut self,
        start_at: f64,
        wall_ms: f64,
        has_video: bool,
        has_audio: bool,
        video_mode: VideoOutputMode,
    ) {
        self.reset(start_at, wall_ms, has_video, has_audio, video_mode);
        if wall_ms > 0.0 {
            self.post_seek_grace_pending = false;
            self.post_seek_grace_until_ms = wall_ms + POST_SEEK_GRACE_MS;
        } else {
            self.post_seek_grace_pending = true;
            self.post_seek_grace_until_ms = 0.0;
        }
    }

    fn in_post_seek_grace(&mut self) -> bool {
        if self.post_seek_grace_pending {
            return true;
        }
        if self.post_seek_grace_until_ms > 0.0 {
            if self.clock_wall_ms < self.post_seek_grace_until_ms {
                return true;
            }
            self.post_seek_grace_until_ms = 0.0;
        }
        false
    }

    pub(crate) fn media_time(&self, now_wall_ms: f64) -> f64 {
        if !self.clock_playing {
            return self.clock_media;
        }
        let elapsed = ((now_wall_ms - self.clock_wall_ms) / 1000.0).max(0.0);
        self.clock_media + elapsed
    }

    pub(crate) fn register_keyframe(&mut self, key_pts_secs: f64) {
        if !key_pts_secs.is_finite() || key_pts_secs < 0.0 {
            return;
        }
        if self
            .mse_keyframes
            .iter()
            .any(|&kf| (kf - key_pts_secs).abs() < 0.001)
        {
            return;
        }
        self.mse_keyframes.push(key_pts_secs);
        self.mse_keyframes
            .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        if self.mse_keyframes.len() > MAX_TRACKED_KEYFRAMES {
            self.mse_keyframes.remove(0);
        }
    }

    pub(crate) fn on_mse_segment(&mut self, start: f64, end: f64, key_ms: u32) {
        if end > self.last_mse_seg_end {
            self.last_mse_seg_end = end;
        }
        self.queued_video_sec += (end - start).clamp(0.04, 4.0);
        if key_ms != u32::MAX {
            self.register_keyframe(f64::from(key_ms) / 1000.0);
        }
    }

    pub(crate) fn on_video_frame(&mut self, pts: f64) {
        let step = self
            .last_video_pts
            .map_or(1.0 / 30.0, |prev| (pts - prev).clamp(0.01, 0.2));
        self.last_video_pts = Some(pts);
        self.queued_video_sec += step;
    }

    pub(crate) fn on_audio_chunk(&mut self, rate: u32, samples: u32) {
        if rate > 0 && samples > 0 {
            self.queued_audio_sec += f64::from(samples) / f64::from(rate);
        }
    }

    pub(crate) fn set_audio_queued_sec(&mut self, sec: f64) {
        if sec.is_finite() && sec >= 0.0 {
            self.queued_audio_sec = sec;
        }
    }

    pub(crate) fn set_media_bps(&mut self, bps: f64) {
        self.media_bps = if bps.is_finite() && bps > 0.0 { bps } else { 0.0 };
    }

    pub(crate) fn set_net_bps(&mut self, bps: f64) {
        self.net_bps = if bps.is_finite() && bps > 0.0 { bps } else { 0.0 };
    }

    pub(crate) fn mse_max_video_secs(&self) -> f64 {
        if self.media_bps <= 0.0 {
            return 14.0;
        }
        if self.media_bps >= 5_000_000.0 && self.net_bps > self.media_bps * 1.35 {
            (30_000_000.0 / self.media_bps).clamp(3.0, 12.0)
        } else {
            (48_000_000.0 / self.media_bps).clamp(5.0, 14.0)
        }
    }

    pub(crate) fn apply_clock(
        &mut self,
        media_time: f64,
        wall_ms: f64,
        playing: bool,
        video_consumed_sec: f64,
        audio_consumed_sec: f64,
    ) {
        if self.video_mode != VideoOutputMode::Mse && video_consumed_sec > 0.0 {
            self.queued_video_sec = (self.queued_video_sec - video_consumed_sec).max(0.0);
        }
        if audio_consumed_sec > 0.0 {
            self.queued_audio_sec = (self.queued_audio_sec - audio_consumed_sec).max(0.0);
        }
        self.clock_playing = playing;
        if media_time.is_finite() && media_time >= 0.0 {
            self.clock_media = media_time;
        }
        self.clock_wall_ms = wall_ms;
        self.last_credit_wall_ms = wall_ms;
        if self.post_seek_grace_pending && playing && wall_ms > 0.0 {
            self.post_seek_grace_pending = false;
            self.post_seek_grace_until_ms = wall_ms + POST_SEEK_GRACE_MS;
        }
    }

    pub(crate) fn buffered_ahead(
        &self,
        now_wall_ms: f64,
        wc_queued_span_sec: f64,
        wc_in_flight: u32,
    ) -> bool {
        if !self.has_video && !self.has_audio {
            return false;
        }
        let max_video = match self.video_mode {
            VideoOutputMode::Mse => self.mse_max_video_secs(),
            VideoOutputMode::WebCodecs => 5.0,
            VideoOutputMode::Software => 2.5,
        };
        let max_audio = if self.page_hidden {
            6.5
        } else if self.hidden_replay_pending {
            2.0
        } else if self.video_mode == VideoOutputMode::Mse
            && self.media_bps >= 5_000_000.0
            && self.net_bps > self.media_bps * 1.35
        {
            (max_video + 0.5).min(6.0)
        } else {
            6.0
        };
        let since_credit = if self.clock_playing {
            ((now_wall_ms - self.last_credit_wall_ms) / 1000.0).clamp(0.0, 30.0)
        } else {
            0.0
        };
        let video_sec = match self.video_mode {
            VideoOutputMode::Mse => (self.last_mse_seg_end - self.media_time(now_wall_ms)).max(0.0),
            VideoOutputMode::WebCodecs => wc_queued_span_sec + (f64::from(wc_in_flight) / 24.0),
            VideoOutputMode::Software => (self.queued_video_sec - since_credit).max(0.0),
        };
        let audio_sec = (self.queued_audio_sec - since_credit).max(0.0);
        let v_ok = (self.page_hidden && self.video_mode != VideoOutputMode::Mse)
            || !self.has_video
            || video_sec >= max_video;
        let a_ok = !self.has_audio || audio_sec >= max_audio;
        v_ok && a_ok
    }

    /// Computes a W3C MSE Coded Frame Removal safe eviction cutoff `cut` in `[0, b_end)`.
    /// Never removes at or past the active GOP keyframe `active_kf <= now + 0.08`, preventing
    /// `SourceBuffer.remove(0, cut)` from wiping out the GOP currently playing at `now`.
    pub(crate) fn safe_mse_evict_cut(
        &mut self,
        now: f64,
        keep_behind: f64,
        b0: f64,
        b_end: f64,
    ) -> f64 {
        if !b0.is_finite() || !b_end.is_finite() || b_end <= b0 + 0.2 {
            return 0.0;
        }
        let max_safe = self.max_safe_evict_cap(now, keep_behind);
        let cut = (b_end - 0.5).min(now - keep_behind).min(max_safe);
        if cut > b0 + 0.2 {
            self.mse_keyframes.retain(|&kf| kf >= cut - 0.05);
            cut
        } else {
            0.0
        }
    }

    pub(crate) fn max_safe_evict_cap(&self, now: f64, keep_behind: f64) -> f64 {
        let active_kf = self
            .mse_keyframes
            .iter()
            .copied()
            .filter(|&kf| kf <= now + 0.08)
            .fold(None::<f64>, |acc, x| Some(acc.map_or(x, |a| a.max(x))));
        active_kf.map_or_else(|| (now - keep_behind.max(10.0)).max(0.0), |kf| (kf - 0.05).max(0.0))
    }

    pub(crate) fn evaluate_mse_tick(
        &mut self,
        now: f64,
        vt: f64,
        b0: f64,
        b_end: f64,
        ready_state: u32,
        mse_stalled: bool,
        can_hard_sync: bool,
        duration_secs: f64,
        rebuffering: bool,
        mse_buffered_ahead_sec: f64,
        audio_queued_ahead_sec: f64,
        eof: bool,
    ) -> MseTickAction {
        let max_evict_cap = self.max_safe_evict_cap(now, 1.5);
        let (evict_trigger, keep_behind) = if self.media_bps >= 5_000_000.0 {
            (3.0, 1.5)
        } else {
            (6.0, 3.0)
        };
        let evict_to = if b0.is_finite() && now - b0 > evict_trigger {
            self.safe_mse_evict_cut(now, keep_behind, b0, b_end)
        } else {
            0.0
        };
        let long = duration_secs >= 120.0;
        let v_need = if long { 0.65 } else { 0.30 };
        let a_need = if long { 0.45 } else { 0.20 };
        let exit_rebuffer = rebuffering
            && (eof || mse_buffered_ahead_sec >= v_need)
            && (eof || !self.has_audio || audio_queued_ahead_sec >= a_need);
        let drift = vt - now;
        let mut snap_to = -1.0;
        let mut playback_rate = 1.0;
        let in_grace = self.in_post_seek_grace();
        if exit_rebuffer {
            if b0.is_finite() && b_end.is_finite() && now + 0.35 >= b0 && now + 0.15 <= b_end {
                if vt < b0 || drift.abs() > 0.25 {
                    snap_to = now.max(b0 + 0.02);
                }
            }
        } else if !in_grace
            && (drift.abs() > 1.2 || (mse_stalled && drift.abs() > 0.35))
            && can_hard_sync
            && mse_buffered_ahead_sec >= 0.50
        {
            if b0.is_finite() && b_end.is_finite() && now + 0.35 >= b0 && now + 0.50 <= b_end {
                snap_to = now.max(b0 + 0.02);
            }
        } else if !in_grace && ready_state >= 2 {
            playback_rate = if drift > 0.11 {
                0.98
            } else if drift < -0.11 && mse_buffered_ahead_sec >= 0.80 {
                1.02
            } else {
                1.0
            };
        }
        MseTickAction {
            evict_to,
            snap_to,
            playback_rate,
            max_evict_cap,
            exit_rebuffer,
        }
    }

    pub(crate) fn crop_sample_due(&mut self, w: u32) -> bool {
        if w > 0 {
            self.last_sampled_w = w;
        }
        if self.stream_crop_same >= 3 {
            if self.last_sampled_w >= 1280 || self.stream_crop.is_none() {
                return false;
            }
            self.stream_crop_frames = self.stream_crop_frames.wrapping_add(1);
            return self.stream_crop_frames % 30 == 1;
        }
        self.stream_crop_frames = self.stream_crop_frames.wrapping_add(1);
        self.stream_crop_frames % 4 == 1
    }

    pub(crate) fn detect_letterbox(
        u8_buf: &[u8],
        sw: u32,
        sh: u32,
        full_w: u32,
        full_h: u32,
        rgba: bool,
    ) -> Option<CropRect> {
        let w = sw as usize;
        let h = sh as usize;
        let need = if rgba { w.checked_mul(h)?.checked_mul(4)? } else { w.checked_mul(h)? };
        if w == 0 || h == 0 || full_w == 0 || full_h == 0 || u8_buf.len() < need {
            return None;
        }
        let value = |i: usize| -> u8 {
            if rgba {
                let b = i * 4;
                u8_buf[b].max(u8_buf[b + 1]).max(u8_buf[b + 2])
            } else {
                u8_buf[i]
            }
        };
        let mut sum = 0u64;
        let mut n = 0u64;
        let mut y = 0usize;
        while y < h {
            let mut x = 0usize;
            while x < w {
                sum += u64::from(value(y * w + x));
                n += 1;
                x += 16;
            }
            y += 16;
        }
        if n == 0 || (sum as f64) / (n as f64) < 25.0 {
            return None;
        }
        let black_row = |row: usize| -> bool {
            let mut x = 0usize;
            while x < w {
                if value(row * w + x) > 24 {
                    return false;
                }
                x += 8;
            }
            true
        };
        let mut top = 0usize;
        while top < h && black_row(top) {
            top += 1;
        }
        let mut bottom = h - 1;
        while bottom > top && black_row(bottom) {
            bottom -= 1;
        }
        if ((bottom - top + 1) as f64) < (h as f64) * 0.5 {
            return None;
        }
        let black_col = |col: usize| -> bool {
            let mut r = top;
            while r <= bottom {
                if value(r * w + col) > 24 {
                    return false;
                }
                r += 8;
            }
            true
        };
        let mut left = 0usize;
        while left < w && black_col(left) {
            left += 1;
        }
        let mut right = w - 1;
        while right > left && black_col(right) {
            right -= 1;
        }
        if ((right - left + 1) as f64) < (w as f64) * 0.95 {
            return None;
        }
        let full = (top as f64) < (h as f64) * 0.02
            && ((h - 1 - bottom) as f64) < (h as f64) * 0.02
            && (left as f64) < (w as f64) * 0.02
            && ((w - 1 - right) as f64) < (w as f64) * 0.02;
        if full {
            return Some(CropRect {
                left: 0,
                top: 0,
                right: full_w,
                bottom: full_h,
                full: true,
            });
        }
        let scale_y = |v: usize| -> u32 {
            (((v as f64) * (full_h as f64) / (sh as f64)).round() as u32).min(full_h)
        };
        Some(CropRect {
            left: 0,
            top: scale_y(top),
            right: full_w,
            bottom: scale_y(bottom + 1),
            full: false,
        })
    }

    pub(crate) fn probe_letterbox(
        &mut self,
        u8_buf: &[u8],
        sw: u32,
        sh: u32,
        full_w: u32,
        full_h: u32,
        rgba: bool,
    ) -> Option<CropRect> {
        if rgba {
            self.crop_readbacks = self.crop_readbacks.saturating_add(1);
        }
        let c = Self::detect_letterbox(u8_buf, sw, sh, full_w, full_h, rgba)?;
        let tol = (full_h as f64 / 100.0).round().max(2.0) as i64;
        let same = self.stream_crop_candidate.is_some_and(|p| {
            (i64::from(p.left) - i64::from(c.left)).abs() <= tol
                && (i64::from(p.top) - i64::from(c.top)).abs() <= tol
                && (i64::from(p.right) - i64::from(c.right)).abs() <= tol
                && (i64::from(p.bottom) - i64::from(c.bottom)).abs() <= tol
        });
        self.stream_crop_candidate = Some(c);
        self.stream_crop_same = if same { self.stream_crop_same + 1 } else { 1 };
        if self.stream_crop_same < 3 {
            return None;
        }
        let changed = if c.full {
            self.stream_crop.is_some()
        } else {
            self.stream_crop.is_none_or(|cur| {
                (i64::from(cur.top) - i64::from(c.top)).abs() > tol
                    || (i64::from(cur.bottom) - i64::from(c.bottom)).abs() > tol
            })
        };
        if changed {
            self.stream_crop = if c.full { None } else { Some(c) };
            Some(c)
        } else {
            None
        }
    }

    /// Returns `(mode, target_secs)`:
    /// - `0`: resume normal playback (`pendingReturnSnap = false`)
    /// - `1`: MSE segment is mid-append (`pendingReturnSnap = true`)
    /// - `2`: MSE is buffered at `audio_secs`, snap `video.currentTime = target_secs`
    /// - `3`: unbuffered idle MSE or returning from hidden `avi`, `seekTo(target_secs)`
    pub(crate) fn evaluate_return_sync(
        use_mse: bool,
        was_hidden: bool,
        is_avi: bool,
        audio_secs: f64,
        video_secs: f64,
        mse_buffered_at_audio: f64,
        sb_updating: bool,
    ) -> (u32, f64) {
        if use_mse {
            if mse_buffered_at_audio < 0.15 {
                if sb_updating {
                    return (1, audio_secs);
                }
                return (3, audio_secs);
            }
            if (video_secs - audio_secs).abs() > 0.2 {
                return (2, audio_secs);
            }
            return (0, audio_secs);
        }
        if was_hidden && is_avi {
            return (3, audio_secs);
        }
        (0, audio_secs)
    }
}

#[cfg(test)]
mod tests;
