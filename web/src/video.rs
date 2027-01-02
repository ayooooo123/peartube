use crate::{NalFraming, VideoCodecKind, nal};
use crate::nal::split_annexb_nals;

pub(super) fn pack_plane_10_to_8(plane: &oxideav_core::VideoPlane, cols: usize, rows: usize, dst: &mut Vec<u8>) {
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
            crate::ffi::pack_u16_to_u8(src_row, dst_row, r);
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

pub(super) fn pack_plane_8(plane: &oxideav_core::VideoPlane, cols: usize, rows: usize, dst: &mut Vec<u8>) -> bool {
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

pub(super) fn subsample_422_chroma(plane: &oxideav_core::VideoPlane, cwu: usize, hu: usize, chu: usize, dst: &mut Vec<u8>) -> bool {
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
            crate::ffi::average_rows(row0, row1, drow);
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

pub(super) fn subsample_444_chroma(plane: &oxideav_core::VideoPlane, wu: usize, hu: usize, cwu: usize, chu: usize, dst: &mut Vec<u8>) -> bool {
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
            crate::ffi::subsample_444_row_simd(row0, row1, drow);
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SwVideoPace {
    Decode,
    DropDisposable,
    SkipToKeyframe,
}

// Never skip a reference picture without also skipping its dependants.
pub(super) fn sw_video_pace(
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
pub(super) fn shown_after_resume(floor: &mut Option<f64>, pts: f64) -> bool {
    match *floor {
        Some(f) if pts + 0.001 < f => false,
        Some(_) => {
            *floor = None;
            true
        }
        None => true,
    }
}

pub(super) fn is_disposable(data: &[u8], framing: NalFraming, codec: VideoCodecKind) -> bool {
    let header_size = match codec {
        VideoCodecKind::H264 => 1,
        VideoCodecKind::Hevc => 2,
        _ => return false,
    };
    let mut saw_vcl = false;
    let mut disposable = |nal: &[u8]| {
        if codec == VideoCodecKind::H264 {
            let kind = nal[0] & 0x1f;
            if (1..=5).contains(&kind) {
                saw_vcl = true;
                return kind != 5 && nal[0] & 0x60 == 0;
            }
        } else {
            let kind = (nal[0] >> 1) & 0x3f;
            if kind < 32 {
                saw_vcl = true;
                // HEVC non-reference VCL types are even, from TRAIL_N through RSV_VCL_N14.
                return kind <= 14 && kind & 1 == 0;
            }
        }
        true
    };
    let all_disposable = match framing {
        NalFraming::LengthPrefixed(w @ 1..=4) => nal::length_prefixed(data, usize::from(w))
            .all(|unit| unit.is_ok_and(|n| n.len() >= header_size && disposable(n))),
        NalFraming::AnnexB => split_annexb_nals(data).filter(|n| n.len() >= header_size).all(disposable),
        _ => false,
    };
    all_disposable && saw_vcl
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skipping_requires_a_picture_and_no_reference_or_malformed_units() {
        let h264 = |data: &[u8]| is_disposable(data, NalFraming::LengthPrefixed(1), VideoCodecKind::H264);
        assert!(h264(&[1, 6, 1, 1]));
        assert!(!h264(&[1, 6]));
        assert!(!h264(&[1, 1, 1, 0x21]));
        assert!(!h264(&[1, 1, 3, 1]));
        let hevc = |data: &[u8]| is_disposable(data, NalFraming::AnnexB, VideoCodecKind::Hevc);
        assert!(hevc(&[0, 0, 1, 28, 1]));
        assert!(!hevc(&[0, 0, 1, 28, 1, 0, 0, 1, 2, 1]));
    }
}
