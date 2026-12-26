//! Dolby Vision profile 5 render parameters for the page's WebGL2 colour pass.
//!
//! Profile 5 has no backward-compatible base layer: the HEVC picture holds reshaped IPT-PQ-c2 codes. Browsers
//! decode it only as plain HEVC, so the MSE init segment drops `dvcC` and the page reverses the reshaping per
//! frame. This module turns each frame's RPU (parsed by `dovi_rpu`) into the flat `f32` layout that the page
//! uploads as shader uniforms. The layout follows libplacebo's `pl_dovi_metadata` (`pl_map_dovi_metadata` in
//! `libav_internal.h`) and FFmpeg's `AVDOVIDataMapping`/`AVDOVIColorMetadata`.

use crate::dovi_rpu::{self, MappingCurvePiece, RpuHeader, RpuMapping, VdrDmPayload};

/// Header floats: nonlinear matrix (9), nonlinear offset (3), linear matrix (9), source min/max PQ,
/// L1 max/avg PQ, input code scale, 3 reserved.
pub const P5_HEADER_LEN: usize = 28;
pub const P5_MAX_PIVOTS: usize = 9;
pub const P5_MAX_PIECES: usize = 8;
pub const P5_MAX_MMR: usize = 48;
/// Per component: pivot count, 9 pivots, 8 piece vec4s, 48 MMR vec4s.
pub const P5_COMP_LEN: usize = 1 + P5_MAX_PIVOTS + P5_MAX_PIECES * 4 + P5_MAX_MMR * 4;
pub const P5_PARAMS_LEN: usize = P5_HEADER_LEN + 3 * P5_COMP_LEN;

/// FFmpeg's `DOVI_MAX_DM_ID`: mapping ids run 0..=15.
const MAX_VDR_ID: usize = 15;

/// Decoder state across frames, as in FFmpeg's `ff_dovi_rpu_parse`: an RPU may reuse a stored mapping by id
/// (`use_prev_vdr_rpu_flag`) or send a compressed DM payload that keeps the previous colour matrices.
#[derive(Default)]
pub struct P5Tracker {
    mappings: [Option<(RpuHeader, RpuMapping)>; MAX_VDR_ID + 1],
    current: usize,
    dm: Option<VdrDmPayload>,
}

impl P5Tracker {
    /// Parses one HEVC `NAL_UNSPEC62` RPU and returns its packed render parameters.
    pub fn frame_params(&mut self, nal: &[u8]) -> Option<Vec<f32>> {
        if nal.len() < 3 || ((nal[0] >> 1) & 0x3F) != 62 {
            return None;
        }
        let parsed = dovi_rpu::parse_rpu_rbsp(&dovi_rpu::unescape_rbsp(&nal[2..]))?;
        if let Some(m) = parsed.mapping {
            let id = usize::try_from(m.vdr_rpu_id).ok().filter(|&id| id <= MAX_VDR_ID)?;
            self.mappings[id] = Some((parsed.header.clone(), m));
            self.current = id;
        } else {
            let prev = usize::try_from(parsed.header.prev_vdr_rpu_id).ok().filter(|&id| id <= MAX_VDR_ID)?;
            self.current = if self.mappings[prev].is_some() { prev } else { 0 };
        }
        if let Some(dm) = parsed.dm_data {
            let dm = match self.dm.take() {
                Some(prev) if dm.compressed => VdrDmPayload {
                    ycc_to_rgb_coef: prev.ycc_to_rgb_coef,
                    ycc_to_rgb_offset: prev.ycc_to_rgb_offset,
                    rgb_to_lms_coef: prev.rgb_to_lms_coef,
                    source_min_pq: prev.source_min_pq,
                    source_max_pq: prev.source_max_pq,
                    ..dm
                },
                _ if dm.compressed => return None,
                _ => dm,
            };
            self.dm = Some(dm);
        }
        let (hdr, mapping) = self.mappings[self.current].as_ref()?;
        Some(pack(hdr, mapping, self.dm.as_ref()?))
    }
}

fn coef(hdr: &RpuHeader, int: i64, frac: u64) -> f32 {
    if hdr.coefficient_data_type == 1 {
        f32::from_bits(frac as u32)
    } else {
        (int as f64 + frac as f64 / (1u64 << hdr.coefficient_log2_denom) as f64) as f32
    }
}

/// Level 1 block: `min_pq`, `max_pq`, `avg_pq`, 12 bits each.
fn level1(dm: &VdrDmPayload) -> Option<(u16, u16)> {
    let b = &dm.cmv29_blocks.iter().find(|b| b.level == 1)?.payload_bytes;
    if b.len() < 5 {
        return None;
    }
    let max_pq = (u16::from(b[1] & 0x0F) << 8) | u16::from(b[2]);
    let avg_pq = (u16::from(b[3]) << 4) | u16::from(b[4] >> 4);
    Some((max_pq, avg_pq))
}

fn pack(hdr: &RpuHeader, mapping: &RpuMapping, dm: &VdrDmPayload) -> Vec<f32> {
    let mut out = vec![0f32; P5_PARAMS_LEN];
    for i in 0..9 {
        out[i] = f32::from(dm.ycc_to_rgb_coef[i]) / 8192.0;
        out[12 + i] = f32::from(dm.rgb_to_lms_coef[i]) / 16384.0;
    }
    for i in 0..3 {
        out[9 + i] = (f64::from(dm.ycc_to_rgb_offset[i]) / f64::from(1u32 << 28)) as f32;
    }
    out[21] = f32::from(dm.source_min_pq) / 4095.0;
    out[22] = f32::from(dm.source_max_pq) / 4095.0;
    if let Some((max_pq, avg_pq)) = level1(dm) {
        out[23] = f32::from(max_pq) / 4095.0;
        out[24] = f32::from(avg_pq) / 4095.0;
    }
    let depth = 1u32 << (hdr.bl_bit_depth_minus8 + 8);
    // The texture holds code / (2^depth - 1); Dolby normalizes codes and pivots by 2^depth.
    out[25] = (depth - 1) as f32 / depth as f32;

    for (c, curve) in mapping.curves.iter().enumerate() {
        let base = P5_HEADER_LEN + c * P5_COMP_LEN;
        let n = curve.pivots.len().min(P5_MAX_PIVOTS);
        out[base] = n as f32;
        // The bitstream codes pivots as deltas.
        let mut pivot = 0u32;
        for (i, &delta) in curve.pivots.iter().take(n).enumerate() {
            pivot = (pivot + u32::from(delta)).min(u32::from(u16::MAX));
            out[base + 1 + i] = pivot as f32 / depth as f32;
        }
        let coeffs = base + 1 + P5_MAX_PIVOTS;
        let mmr = coeffs + P5_MAX_PIECES * 4;
        let mut mmr_idx = 0usize;
        for (i, piece) in curve.pieces.iter().take(P5_MAX_PIECES).enumerate() {
            let at = coeffs + i * 4;
            match piece {
                MappingCurvePiece::Polynomial { coefs_int, coefs_frac, .. } => {
                    for (k, (&ci, &cf)) in coefs_int.iter().zip(coefs_frac).take(3).enumerate() {
                        out[at + k] = coef(hdr, ci, cf);
                    }
                }
                MappingCurvePiece::Mmr { order_minus1, const_int, const_frac, coefs_int, coefs_frac } => {
                    out[at] = coef(hdr, *const_int, *const_frac);
                    out[at + 1] = mmr_idx as f32;
                    out[at + 3] = f32::from(*order_minus1 + 1);
                    for (ri, rf) in coefs_int.iter().zip(coefs_frac) {
                        if mmr_idx + 2 > P5_MAX_MMR {
                            break;
                        }
                        let m = mmr + mmr_idx * 4;
                        for k in 0..3 {
                            out[m + k] = coef(hdr, ri[k], rf[k]);
                        }
                        for k in 0..4 {
                            out[m + 4 + k] = coef(hdr, ri[3 + k], rf[3 + k]);
                        }
                        mmr_idx += 2;
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// First RPU of an early non-black keyframe of a profile 5 sample (bytes only).
    fn fixture_nal() -> Vec<u8> {
        let hex: String = include_str!("../../test/fixtures/dovi-p5-rpu.hex").split_whitespace().collect();
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
    }

    fn close(got: f32, want: f64, what: &str) {
        assert!((f64::from(got) - want).abs() < 1e-6, "{what}: got {got}, want {want}");
    }

    /// Expected values are FFmpeg's decode of the same RPU (`ffprobe -show_frames` side data).
    #[test]
    fn fixture_packs_ffmpeg_decoded_values() {
        let p = P5Tracker::default().frame_params(&fixture_nal()).expect("fixture parses");
        assert_eq!(p.len(), P5_PARAMS_LEN);
        let nl = [8192, 799, 1681, 8192, -933, 1091, 8192, 267, -5545];
        let lin = [17081, -349, -349, -349, 17081, -349, -349, -349, 17081];
        for i in 0..9 {
            close(p[i], f64::from(nl[i]) / 8192.0, "nonlinear");
            close(p[12 + i], f64::from(lin[i]) / 16384.0, "linear");
        }
        close(p[9], 0.0, "offset0");
        close(p[10], 0.5, "offset1");
        close(p[11], 0.5, "offset2");
        close(p[21], 7.0 / 4095.0, "source_min_pq");
        close(p[22], 3079.0 / 4095.0, "source_max_pq");
        close(p[23], 2190.0 / 4095.0, "L1 max_pq");
        close(p[24], 1229.0 / 4095.0, "L1 avg_pq");
        close(p[25], 1023.0 / 1024.0, "code scale");

        let denom = f64::from(1u32 << 23);
        let c0 = P5_HEADER_LEN;
        let pivots = [0, 24, 81, 337, 575, 831, 966, 1018, 1021];
        close(p[c0], 9.0, "comp0 pivots");
        for (i, &v) in pivots.iter().enumerate() {
            close(p[c0 + 1 + i], f64::from(v) / 1024.0, "comp0 pivot");
        }
        let piece0 = c0 + 1 + P5_MAX_PIVOTS;
        close(p[piece0], 7741.0 / denom, "comp0 piece0 c0");
        close(p[piece0 + 1], 15_043_411.0 / denom, "comp0 piece0 c1");
        close(p[piece0 + 2], -191_078_784.0 / denom, "comp0 piece0 c2");
        close(p[piece0 + 4 + 1], 7_635_237.0 / denom, "comp0 piece1 c1");

        for (c, (k0, k1)) in [(1usize, (-2399.0, 9_194_814.0)), (2, (-192_222.0, 9_173_948.0))] {
            let b = P5_HEADER_LEN + c * P5_COMP_LEN;
            close(p[b], 2.0, "pivot count");
            close(p[b + 2], 1023.0 / 1024.0, "upper pivot");
            let pc = b + 1 + P5_MAX_PIVOTS;
            close(p[pc], k0 / denom, "linear piece c0");
            close(p[pc + 1], k1 / denom, "linear piece c1");
            close(p[pc + 2], 0.0, "linear piece c2");
        }
    }
}
