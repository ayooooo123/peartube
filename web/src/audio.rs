use crate::{OutItem, VideoOutputMode, WebSession, ffi, flac_fmp4};
use oxideav_core::{ChannelLayout, ChannelPosition, Frame, Packet, SampleFormat, TimeBase};

pub(super) struct StereoMix {
    channels: usize,
    gains: [[f32; 2]; 64],
}

impl StereoMix {
    pub(super) fn new(layout: ChannelLayout) -> Self {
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

    pub(super) fn append_frame_planar(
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

impl WebSession {
    pub(super) fn flush_audio_accum(&mut self) {
        let frames = self.audio_left.len().min(self.audio_right.len());
        if frames > 0
            && let Some(pts) = self.audio_accum_pts.take()
        {
            let rate = self.audio_accum_rate;
            if self.audio_mse_enabled && self.video_mode == VideoOutputMode::Mse && rate > 0 {
                if frames < flac_fmp4::FLAC_MIN_BLOCK_SAMPLES {
                    if !self.demux_eof {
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
        let end_secs = pts_secs + frames as f64 / f64::from(rate);
        self.audio_next_pts = Some(end_secs);
        if let Some(target) = self.seek_target
            && end_secs < target - 0.02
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

    pub(super) fn decode_one_audio_packet(&mut self, pkt: Packet) {
        let Some(dec) = self.audio_dec.as_mut() else { return };
        let Some(am) = self.audio_meta.as_ref() else { return };
        let tb = am.time_base;
        let mut pkt_pts = pkt.pts.or(pkt.dts);
        if dec.send_packet(&pkt).is_err() {
            return;
        }
        while let Some(dec) = self.audio_dec.as_mut() {
            match dec.receive_frame() {
                Ok(Frame::Audio(af)) if af.samples > 0 => {
                    let out_fmt = dec.output_audio_format();
                    self.emit_decoded_audio_frame(&af, out_fmt, tb, &mut pkt_pts);
                }
                Ok(_) => continue,
                Err(_) => break,
            }
        }
    }
}
