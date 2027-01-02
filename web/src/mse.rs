use crate::hdr::{extract_hdr_and_dovi_boxes, find_fourcc_box};
use crate::nal::{split_annexb_nals, unescape_rbsp_prefix};
use crate::{GopPacket, MseClock, NalFraming, VIDEO_TIMESCALE, VideoCodecKind,
            build_fmp4_segment_into, dovi_rpu, resolve_video_color};
use oxideav_core::{PixelFormat, StreamInfo};

/// The byte stream MSE gets: fragmented MP4, or WebM for VP8, which browsers accept only in WebM.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum MseContainer {
    Fmp4,
    WebM(&'static str),
}

pub(super) struct MseVideoConfig {
    pub(super) kind: VideoCodecKind,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) framing: NalFraming,
    pub(super) container: MseContainer,
    pub(super) config_box_fourcc: [u8; 4],
    pub(super) sample_entry_fourcc: [u8; 4],
    pub(super) config_payload: Vec<u8>,
    pub(super) codec_string: String,
    pub(super) frame_ticks_90k: i64,
    pub(super) colr_nclx: Option<(u8, u8, u8, bool)>,
    pub(super) mdcv: Option<[u8; 24]>,
    pub(super) clli: Option<[u8; 4]>,
    pub(super) dovi_config: Option<DoviSignal>,
    pub(super) pasp: Option<(u32, u32)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DoviSignal {
    Record([u8; 4], [u8; 24]),
    /// Profile 5 goes to MSE as plain HEVC. Browsers have no profile 5 decoder, and Chromium rejects a
    /// `dvcC` stream in an `hvc1` SourceBuffer. The page reverses the IPT-PQ-c2 reshaping from per-frame RPUs.
    P5Shader,
}

/// `colr` for profile 5 samples: BT.601 full range is a known matrix the page inverts to recover the raw
/// IPT codes. Chromium ignores matrix 0 (GBR), and BT.601 clips the fewest IPT codes of the YCbCr matrices.
pub(super) const P5_CARRIER_NCLX: (u8, u8, u8, bool) = (1, 13, 6, true);

impl MseVideoConfig {
    pub(super) fn is_dovi_p5(&self) -> bool {
        self.dovi_config == Some(DoviSignal::P5Shader)
    }
    pub(super) fn mime_type(&self) -> String {
        let base = match self.container {
            MseContainer::Fmp4 => "video/mp4",
            MseContainer::WebM(_) => "video/webm",
        };
        format!("{base}; codecs=\"{}\"", self.codec_string)
    }

    pub(super) fn init_segment(&self) -> Vec<u8> {
        match self.container {
            MseContainer::Fmp4 => build_fmp4_init(self),
            MseContainer::WebM(codec_id) => build_webm_init(self, codec_id),
        }
    }

    pub(super) fn media_segment_into(
        &self,
        seq: u32,
        gop: &[GopPacket],
        lookahead: &[GopPacket],
        clock: &mut MseClock,
        out: Vec<u8>,
    ) -> Option<(Vec<u8>, f64, f64)> {
        match self.container {
            MseContainer::Fmp4 => build_fmp4_segment_into(seq, gop, lookahead, self.frame_ticks_90k, clock, out),
            MseContainer::WebM(_) => build_webm_clusters(gop, lookahead, self.frame_ticks_90k),
        }
    }
}

fn keep_hevc_nal(nal: &[u8]) -> bool {
    if nal.len() < 2 {
        return false;
    }
    let nal_type = (nal[0] >> 1) & 0x3F;
    let layer_id = ((nal[0] & 1) << 5) | (nal[1] >> 3);
    nal_type != 63 && (layer_id == 0 || nal_type == 62)
}

fn push_hevc_fmp4_nal(out: &mut Vec<u8>, nal: &[u8]) {
    if !keep_hevc_nal(nal) {
        return;
    }
    if ((nal[0] >> 1) & 0x3F) == 62
        && let Some(rewritten) = dovi_rpu::rewrite_p7_rpu_nal_to_p81(nal)
    {
        out.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
        out.extend_from_slice(&rewritten);
        return;
    }
    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
    out.extend_from_slice(nal);
}

pub(super) fn to_fmp4_sample_bytes(mut data: Vec<u8>, framing: NalFraming, kind: VideoCodecKind) -> Vec<u8> {
    match framing {
        NalFraming::RawPassthrough => data,
        NalFraming::LengthPrefixed(4) if kind == VideoCodecKind::H264 => data,
        NalFraming::LengthPrefixed(4) if kind == VideoCodecKind::Hevc => {
            let mut pos = 0usize;
            let mut all_valid = true;
            while pos + 4 <= data.len() {
                let len = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
                if len == 0 || pos + 4 + len > data.len() {
                    all_valid = pos == data.len();
                    break;
                }
                let nal = &data[pos + 4..pos + 4 + len];
                if !keep_hevc_nal(nal) || dovi_rpu::is_p7_rpu_nal_header_fast(nal) {
                    all_valid = false;
                    break;
                }
                pos += 4 + len;
            }
            if all_valid && pos == data.len() {
                return data;
            }
            // Keep the untouched prefix; compact only after the first changed NAL.
            let mut write_pos = pos;
            let mut read_pos = pos;
            while read_pos + 4 <= data.len() {
                let len = u32::from_be_bytes([
                    data[read_pos],
                    data[read_pos + 1],
                    data[read_pos + 2],
                    data[read_pos + 3],
                ]) as usize;
                if len == 0 || read_pos + 4 + len > data.len() {
                    break;
                }
                let next_read = read_pos + 4 + len;
                let nal = &data[read_pos + 4..next_read];
                if !keep_hevc_nal(nal) {
                    read_pos = next_read;
                    continue;
                }
                if ((nal[0] >> 1) & 0x3F) == 62
                    && let Some(rewritten) = dovi_rpu::rewrite_p7_rpu_nal_to_p81(nal)
                {
                    let new_total = 4 + rewritten.len();
                    if write_pos + new_total <= next_read {
                        data[write_pos..write_pos + 4]
                            .copy_from_slice(&(rewritten.len() as u32).to_be_bytes());
                        data[write_pos + 4..write_pos + new_total].copy_from_slice(&rewritten);
                        write_pos += new_total;
                        read_pos = next_read;
                        continue;
                    }
                    if next_read == data.len() {
                        data.truncate(write_pos);
                        data.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
                        data.extend_from_slice(&rewritten);
                        return data;
                    }
                    // Rare fallback: rewritten RPU grew larger than freed space and more NALs follow.
                    let mut out = Vec::with_capacity(data.len() + rewritten.len());
                    out.extend_from_slice(&data[..write_pos]);
                    out.extend_from_slice(&(rewritten.len() as u32).to_be_bytes());
                    out.extend_from_slice(&rewritten);
                    let mut rpos = next_read;
                    while rpos + 4 <= data.len() {
                        let rlen = u32::from_be_bytes([
                            data[rpos],
                            data[rpos + 1],
                            data[rpos + 2],
                            data[rpos + 3],
                        ]) as usize;
                        if rlen == 0 || rpos + 4 + rlen > data.len() {
                            break;
                        }
                        push_hevc_fmp4_nal(&mut out, &data[rpos + 4..rpos + 4 + rlen]);
                        rpos += 4 + rlen;
                    }
                    return out;
                }
                if write_pos != read_pos {
                    data.copy_within(read_pos..next_read, write_pos);
                }
                write_pos += 4 + len;
                read_pos = next_read;
            }
            data.truncate(write_pos);
            data
        }
        NalFraming::LengthPrefixed(w) => {
            let width = w as usize;
            let mut out = Vec::with_capacity(data.len() + 16);
            let mut pos = 0usize;
            while pos + width <= data.len() {
                let mut len = 0usize;
                for &b in &data[pos..pos + width] {
                    len = (len << 8) | (b as usize);
                }
                pos += width;
                if len == 0 || pos + len > data.len() {
                    break;
                }
                let nal = &data[pos..pos + len];
                pos += len;
                if kind == VideoCodecKind::Hevc {
                    push_hevc_fmp4_nal(&mut out, nal);
                } else {
                    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    out.extend_from_slice(nal);
                }
            }
            out
        }
        NalFraming::AnnexB => {
            let mut out = Vec::with_capacity(data.len() + 16);
            for nal in split_annexb_nals(&data) {
                if kind == VideoCodecKind::Hevc {
                    push_hevc_fmp4_nal(&mut out, nal);
                } else {
                    out.extend_from_slice(&(nal.len() as u32).to_be_bytes());
                    out.extend_from_slice(nal);
                }
            }
            out
        }
    }
}

pub(super) fn read_leb128(buf: &[u8]) -> Option<(usize, usize)> {
    let mut val = 0usize;
    for (i, &b) in buf.iter().take(8).enumerate() {
        val |= ((b & 0x7F) as usize) << (i * 7);
        if (b & 0x80) == 0 {
            return Some((val, i + 1));
        }
    }
    None
}

fn build_av1_config(stream: &StreamInfo, first_keyframe: Option<&[u8]>) -> Option<(Vec<u8>, String)> {
    let extra = &stream.params.extradata;
    let is_10bit = matches!(stream.params.pixel_format, Some(PixelFormat::Yuv420P10Le));
    if extra.len() >= 4 && (extra[0] & 0x80) != 0 && (extra[0] & 0x7F) == 1 {
        let profile = (extra[1] >> 5) & 0x07;
        let level = extra[1] & 0x1F;
        let tier = if (extra[2] & 0x80) != 0 { 'H' } else { 'M' };
        let high_bd = (extra[2] & 0x40) != 0;
        let twelve_bd = (extra[2] & 0x20) != 0;
        let bit_depth = if profile == 2 && high_bd && twelve_bd {
            12
        } else if high_bd || is_10bit {
            10
        } else {
            8
        };
        let codec_string = format!("av01.{profile}.{level:02}{tier}.{bit_depth:02}");
        return Some((extra.clone(), codec_string));
    }

    for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
        let mut pos = 0usize;
        while pos < src.len() {
            let hdr = src[pos];
            let obu_type = (hdr >> 3) & 0x0F;
            let has_ext = (hdr & 0x04) != 0;
            let has_size = (hdr & 0x02) != 0;
            let hdr_len = 1 + usize::from(has_ext);
            if pos + hdr_len > src.len() {
                break;
            }
            let (payload_len, size_bytes) = if has_size {
                let Some((sz, sb)) = read_leb128(&src[pos + hdr_len..]) else {
                    break;
                };
                (sz, sb)
            } else {
                (src.len() - (pos + hdr_len), 0)
            };
            let obu_total = hdr_len + size_bytes + payload_len;
            if pos + obu_total > src.len() {
                break;
            }
            if obu_type == 1 && payload_len >= 2 {
                let p = &src[pos + hdr_len + size_bytes..pos + obu_total];
                let profile = (p[0] >> 5) & 0x07;
                let reduced = (p[0] & 0x08) != 0;
                let level = if reduced { p[0] & 0x1F } else { ((p[0] & 0x07) << 2) | (p[1] >> 6) };
                let high_bd = is_10bit;
                let bit_depth = if high_bd { 10 } else { 8 };
                let flags = (u8::from(high_bd) << 6) | 0x0C; // 4:2:0 subsampling x=1,y=1
                let mut rec = Vec::with_capacity(4 + obu_total);
                rec.extend_from_slice(&[0x81, (profile << 5) | (level & 0x1F), flags, 0x00]);
                rec.extend_from_slice(&src[pos..pos + obu_total]);
                let codec_string = format!("av01.{profile}.{level:02}M.{bit_depth:02}");
                return Some((rec, codec_string));
            }
            pos += obu_total;
        }
    }
    None
}

fn build_vp9_config(stream: &StreamInfo, first_keyframe: Option<&[u8]>, w: u32, h: u32) -> (Vec<u8>, String) {
    let mut profile: u8 = if matches!(stream.params.pixel_format, Some(PixelFormat::Yuv420P10Le)) {
        2
    } else {
        0
    };
    let mut bit_depth: u8 = if profile >= 2 { 10 } else { 8 };
    if let Some(kf) = first_keyframe
        && kf.len() >= 5
        && (kf[0] >> 6) == 2
    {
        let p_low = (kf[0] >> 5) & 1;
        let p_high = (kf[0] >> 4) & 1;
        let parsed_prof = (p_high << 1) | p_low;
        profile = parsed_prof;
        if parsed_prof < 2 {
            bit_depth = 8;
        } else if bit_depth < 10 {
            bit_depth = 10;
        }
    }
    let pixels = (w as u64) * (h as u64);
    let level: u8 = if pixels <= 1280 * 720 {
        31
    } else if pixels <= 1920 * 1080 {
        41
    } else if pixels <= 2560 * 1440 {
        50
    } else {
        51
    };
    let color = resolve_video_color(&stream.params, first_keyframe, None, None);
    let (prim_iso, trc_iso, mat_iso, full_range) = color.exact_nclx().unwrap_or((1, 1, 1, false));
    let mut vpcc = Vec::with_capacity(12);
    vpcc.extend_from_slice(&[1, 0, 0, 0]); // FullBox version=1, flags=0
    vpcc.push(profile);
    vpcc.push(level);
    vpcc.push((bit_depth << 4) | 0x02 | u8::from(full_range));
    vpcc.extend_from_slice(&[prim_iso, trc_iso, mat_iso, 0, 0]);
    let codec_string = format!("vp09.{profile:02}.{level:02}.{bit_depth:02}");
    (vpcc, codec_string)
}

fn hevc_codec_string_from_ptl(ptl12: &[u8]) -> String {
    let space = match (ptl12[0] >> 6) & 3 {
        1 => "A",
        2 => "B",
        3 => "C",
        _ => "",
    };
    let tier = if (ptl12[0] & 0x20) != 0 { "H" } else { "L" };
    let profile = ptl12[0] & 0x1F;
    let compat = u32::from_be_bytes([ptl12[1], ptl12[2], ptl12[3], ptl12[4]]).reverse_bits();
    let level = ptl12[11];
    let mut constraints = &ptl12[5..11];
    while let Some((&0, rest)) = constraints.split_last() {
        constraints = rest;
    }
    let mut codec_string = format!("hvc1.{space}{profile}.{compat:x}.{tier}{level}");
    for &b in constraints {
        codec_string.push_str(&format!(".{b:X}"));
    }
    codec_string
}

pub(super) fn probe_mse_video(stream: &StreamInfo, first_keyframe: Option<&[u8]>, native_dovi_p5: bool) -> Option<MseVideoConfig> {
    let params = &stream.params;
    let w = params.width.unwrap_or(0);
    let h = params.height.unwrap_or(0);
    if w == 0 || h == 0 {
        return None;
    }
    let fps = params
        .frame_rate
        .map(|r| if r.den > 0 { r.num as f64 / r.den as f64 } else { 0.0 })
        .filter(|&f| f > 1.0 && f < 240.0)
        .unwrap_or(24.0);
    let frame_ticks_90k = ((VIDEO_TIMESCALE as f64) / fps).round().max(1.0) as i64;
    let extra = &params.extradata;
    let mut colr_nclx = resolve_video_color(params, first_keyframe, None, None).exact_nclx();
    let pasp = find_fourcc_box(extra, b"pasp").and_then(|b| {
        let hs = u32::from_be_bytes(b.get(0..4)?.try_into().ok()?);
        let vs = u32::from_be_bytes(b.get(4..8)?.try_into().ok()?);
        (hs > 0 && vs > 0 && hs != vs).then_some((hs, vs))
    });

    match params.codec_id.as_str() {
        "h264" => {
            if extra.len() >= 7 && extra[0] == 1 {
                let len_size = (extra[4] & 3) + 1;
                let framing = NalFraming::LengthPrefixed(len_size);
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let mut rec = extra.clone();
                rec[4] |= 0x03;
                let codec_string = format!("avc1.{:02x}{:02x}{:02x}", extra[1], extra[2], extra[3]);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::H264,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"avcC",
                    sample_entry_fourcc: *b"avc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            } else {
                let mut sps: Option<&[u8]> = None;
                let mut pps: Option<&[u8]> = None;
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        match nal[0] & 0x1F {
                            7 if nal.len() >= 4 && sps.is_none() => sps = Some(nal),
                            8 if pps.is_none() => pps = Some(nal),
                            _ => {}
                        }
                    }
                }
                let (sps, pps) = (sps?, pps?);
                let framing = NalFraming::AnnexB;
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let codec_string = format!("avc1.{:02x}{:02x}{:02x}", sps[1], sps[2], sps[3]);
                let mut rec = Vec::with_capacity(11 + sps.len() + pps.len());
                rec.extend_from_slice(&[1, sps[1], sps[2], sps[3], 0xFF, 0xE1]);
                rec.extend_from_slice(&(sps.len() as u16).to_be_bytes());
                rec.extend_from_slice(sps);
                rec.push(1);
                rec.extend_from_slice(&(pps.len() as u16).to_be_bytes());
                rec.extend_from_slice(pps);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::H264,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"avcC",
                    sample_entry_fourcc: *b"avc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            }
        }
        "h265" | "hevc" => {
            if extra.len() >= 23 && extra[0] == 1 {
                let len_size = (extra[21] & 3) + 1;
                let framing = NalFraming::LengthPrefixed(len_size);
                let mut rec = Vec::with_capacity(23 + 256);
                rec.extend_from_slice(&extra[..23]);
                rec[21] |= 0x03;
                rec[22] = 0;
                // Strip SEI (39/40) and Dolby Vision RPU/EL arrays from hvcC so VideoToolbox accepts 4K UHD remuxes,
                // while capturing Prefix SEI (39) to populate the sample entry's `mdcv` and `clli` boxes.
                let num_arrays = extra[22] as usize;
                let mut pos = 23usize;
                let mut extra_sei_nals = Vec::new();
                for _ in 0..num_arrays {
                    if pos + 3 > extra.len() {
                        break;
                    }
                    let nal_type = extra[pos] & 0x3F;
                    let count = u16::from_be_bytes([extra[pos + 1], extra[pos + 2]]) as usize;
                    pos += 3;
                    let array_start = rec.len();
                    let mut kept = 0u16;
                    for _ in 0..count {
                        if pos + 2 > extra.len() {
                            break;
                        }
                        let nlen = u16::from_be_bytes([extra[pos], extra[pos + 1]]) as usize;
                        pos += 2;
                        if pos + nlen > extra.len() {
                            break;
                        }
                        if matches!(nal_type, 32..=34) {
                            if kept == 0 {
                                rec.extend_from_slice(&[0x80 | nal_type, 0, 0]);
                                rec[22] += 1;
                            }
                            rec.extend_from_slice(&extra[pos - 2..pos + nlen]);
                            kept += 1;
                        } else if nal_type == 39 {
                            extra_sei_nals.push(&extra[pos..pos + nlen]);
                        }
                        pos += nlen;
                    }
                    if kept != 0 {
                        rec[array_start + 1..array_start + 3].copy_from_slice(&kept.to_be_bytes());
                    }
                }
                let (mdcv, clli, dovi_config) = extract_hdr_and_dovi_boxes(
                    params,
                    first_keyframe,
                    framing,
                    &extra_sei_nals,
                    &mut colr_nclx,
                    native_dovi_p5,
                );

                let codec_string = hevc_codec_string_from_ptl(&extra[1..13]);
                Some(MseVideoConfig {
                    kind: VideoCodecKind::Hevc,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"hvcC",
                    sample_entry_fourcc: *b"hvc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            } else {
                let mut vps: Option<&[u8]> = None;
                let mut sps: Option<&[u8]> = None;
                let mut pps: Option<&[u8]> = None;
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() < 2 {
                            continue;
                        }
                        match (nal[0] >> 1) & 0x3F {
                            32 if vps.is_none() => vps = Some(nal),
                            33 if sps.is_none() => sps = Some(nal),
                            34 if pps.is_none() => pps = Some(nal),
                            _ => {}
                        }
                    }
                }
                let (vps, sps, pps) = (vps?, sps?, pps?);
                let framing = NalFraming::AnnexB;
                let (mdcv, clli, dovi_config) =
                    extract_hdr_and_dovi_boxes(params, first_keyframe, framing, &[], &mut colr_nclx, native_dovi_p5);
                let sps_rbsp = unescape_rbsp_prefix(sps, 20);
                if sps_rbsp.len() < 15 {
                    return None;
                }
                let ptl12 = &sps_rbsp[3..15];
                let codec_string = hevc_codec_string_from_ptl(ptl12);
                let is_10bit = matches!(params.pixel_format, Some(PixelFormat::Yuv420P10Le));
                let bd_minus8 = if is_10bit { 2u8 } else { 0u8 };
                let mut rec = Vec::with_capacity(23 + vps.len() + sps.len() + pps.len() + 24);
                rec.push(1);
                rec.extend_from_slice(ptl12);
                rec.extend_from_slice(&[0xF0, 0x00, 0xFC, 0xFD, 0xF8 | bd_minus8, 0xF8 | bd_minus8, 0x00, 0x00, 0x03, 0x03]);
                for (nal_type, nal) in [(32u8, vps), (33u8, sps), (34u8, pps)] {
                    rec.push(0x80 | nal_type);
                    rec.extend_from_slice(&1u16.to_be_bytes());
                    rec.extend_from_slice(&(nal.len() as u16).to_be_bytes());
                    rec.extend_from_slice(nal);
                }
                Some(MseVideoConfig {
                    kind: VideoCodecKind::Hevc,
                    width: w,
                    height: h,
                    framing,
                    container: MseContainer::Fmp4,
                    config_box_fourcc: *b"hvcC",
                    sample_entry_fourcc: *b"hvc1",
                    config_payload: rec,
                    codec_string,
                    frame_ticks_90k,
                    colr_nclx,
                    mdcv,
                    clli,
                    dovi_config,
                    pasp,
                })
            }
        }
        "av1" => {
            let (av1c, codec_string) = build_av1_config(stream, first_keyframe)?;
            let (mdcv, clli, dovi_config) = extract_hdr_and_dovi_boxes(
                params,
                first_keyframe,
                NalFraming::RawPassthrough,
                &[],
                &mut colr_nclx,
                native_dovi_p5,
            );
            Some(MseVideoConfig {
                kind: VideoCodecKind::Av1,
                width: w,
                height: h,
                framing: NalFraming::RawPassthrough,
                container: MseContainer::Fmp4,
                config_box_fourcc: *b"av1C",
                sample_entry_fourcc: *b"av01",
                config_payload: av1c,
                codec_string,
                frame_ticks_90k,
                colr_nclx,
                mdcv,
                clli,
                dovi_config,
                pasp,
            })
        }
        "vp9" => {
            if extra.is_empty() && first_keyframe.is_none() {
                return None;
            }
            let (vpcc, codec_string) = build_vp9_config(stream, first_keyframe, w, h);
            let (mdcv, clli, _) = extract_hdr_and_dovi_boxes(
                params,
                first_keyframe,
                NalFraming::RawPassthrough,
                &[],
                &mut colr_nclx,
                native_dovi_p5,
            );
            Some(MseVideoConfig {
                kind: VideoCodecKind::Vp9,
                width: w,
                height: h,
                framing: NalFraming::RawPassthrough,
                container: MseContainer::Fmp4,
                config_box_fourcc: *b"vpcC",
                sample_entry_fourcc: *b"vp09",
                config_payload: vpcc,
                codec_string,
                frame_ticks_90k,
                colr_nclx,
                mdcv,
                clli,
                dovi_config: None,
                pasp,
            })
        }
        // Browsers take VP8 through MSE only in WebM (Chromium refuses `vp08` in MP4), and the
        // page needs no secure context for MSE, unlike WebCodecs.
        "vp8" => Some(MseVideoConfig {
            kind: VideoCodecKind::Vp8,
            width: w,
            height: h,
            framing: NalFraming::RawPassthrough,
            container: MseContainer::WebM("V_VP8"),
            config_box_fourcc: [0; 4],
            sample_entry_fourcc: [0; 4],
            config_payload: Vec::new(),
            codec_string: "vp8".to_string(),
            frame_ticks_90k,
            colr_nclx: None,
            mdcv: None,
            clli: None,
            dovi_config: None,
            pasp: None,
        }),
        _ => None,
    }
}

pub(super) fn wrap_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let size = (8 + payload.len()) as u32;
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&size.to_be_bytes());
    out.extend_from_slice(fourcc);
    out.extend_from_slice(payload);
    out
}

pub(super) fn build_fmp4_init(cfg: &MseVideoConfig) -> Vec<u8> {
    let mut ftyp_body = Vec::with_capacity(24);
    ftyp_body.extend_from_slice(b"iso6");
    ftyp_body.extend_from_slice(&1u32.to_be_bytes());
    ftyp_body.extend_from_slice(b"iso6cmfciso5mp41");
    let ftyp = wrap_box(b"ftyp", &ftyp_body);

    let mut mvhd = Vec::with_capacity(96);
    mvhd.extend_from_slice(&[0u8; 12]);
    mvhd.extend_from_slice(&1000u32.to_be_bytes());
    mvhd.extend_from_slice(&0u32.to_be_bytes());
    mvhd.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    mvhd.extend_from_slice(&0x0100u16.to_be_bytes());
    mvhd.extend_from_slice(&[0u8; 10]);
    for m in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        mvhd.extend_from_slice(&m.to_be_bytes());
    }
    mvhd.extend_from_slice(&[0u8; 24]);
    mvhd.extend_from_slice(&2u32.to_be_bytes());

    let mut tkhd = Vec::with_capacity(84);
    tkhd.extend_from_slice(&[0, 0, 0, 3]);
    tkhd.extend_from_slice(&[0u8; 8]);
    tkhd.extend_from_slice(&1u32.to_be_bytes());
    tkhd.extend_from_slice(&[0u8; 24]);
    for m in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        tkhd.extend_from_slice(&m.to_be_bytes());
    }
    tkhd.extend_from_slice(&(cfg.width << 16).to_be_bytes());
    tkhd.extend_from_slice(&(cfg.height << 16).to_be_bytes());

    let mut vse = Vec::with_capacity(86 + cfg.config_payload.len());
    vse.extend_from_slice(&[0u8; 6]);
    vse.extend_from_slice(&1u16.to_be_bytes());
    vse.extend_from_slice(&[0u8; 16]);
    vse.extend_from_slice(&(cfg.width as u16).to_be_bytes());
    vse.extend_from_slice(&(cfg.height as u16).to_be_bytes());
    vse.extend_from_slice(&0x0048_0000u32.to_be_bytes());
    vse.extend_from_slice(&0x0048_0000u32.to_be_bytes());
    vse.extend_from_slice(&0u32.to_be_bytes());
    vse.extend_from_slice(&1u16.to_be_bytes());
    vse.extend_from_slice(&[0u8; 32]);
    vse.extend_from_slice(&0x0018u16.to_be_bytes());
    vse.extend_from_slice(&0xFFFFu16.to_be_bytes());
    vse.extend_from_slice(&wrap_box(&cfg.config_box_fourcc, &cfg.config_payload));
    if let Some(DoviSignal::Record(dovi_fourcc, dovi_rec)) = &cfg.dovi_config {
        vse.extend_from_slice(&wrap_box(dovi_fourcc, dovi_rec));
    }
    if let Some((prim, trc, mat, full)) = cfg.colr_nclx {
        let mut colr = Vec::with_capacity(11);
        colr.extend_from_slice(b"nclx");
        colr.extend_from_slice(&u16::from(prim).to_be_bytes());
        colr.extend_from_slice(&u16::from(trc).to_be_bytes());
        colr.extend_from_slice(&u16::from(mat).to_be_bytes());
        colr.push(if full { 0x80 } else { 0x00 });
        vse.extend_from_slice(&wrap_box(b"colr", &colr));
    }
    if let Some(mdcv) = &cfg.mdcv {
        vse.extend_from_slice(&wrap_box(b"mdcv", mdcv));
    }
    if let Some(clli) = &cfg.clli {
        vse.extend_from_slice(&wrap_box(b"clli", clli));
    }
    if let Some((sar_w, sar_h)) = cfg.pasp {
        let mut pasp_body = [0u8; 8];
        pasp_body[0..4].copy_from_slice(&sar_w.to_be_bytes());
        pasp_body[4..8].copy_from_slice(&sar_h.to_be_bytes());
        vse.extend_from_slice(&wrap_box(b"pasp", &pasp_body));
    }
    let sample_entry = wrap_box(&cfg.sample_entry_fourcc, &vse);

    let mut stsd_body = Vec::with_capacity(8 + sample_entry.len());
    stsd_body.extend_from_slice(&[0, 0, 0, 0]);
    stsd_body.extend_from_slice(&1u32.to_be_bytes());
    stsd_body.extend_from_slice(&sample_entry);
    let mut stbl_body = Vec::new();
    stbl_body.extend_from_slice(&wrap_box(b"stsd", &stsd_body));
    stbl_body.extend_from_slice(&wrap_box(b"stts", &[0u8; 8]));
    stbl_body.extend_from_slice(&wrap_box(b"stsc", &[0u8; 8]));
    stbl_body.extend_from_slice(&wrap_box(b"stsz", &[0u8; 12]));
    stbl_body.extend_from_slice(&wrap_box(b"stco", &[0u8; 8]));

    let url_box = wrap_box(b"url ", &[0, 0, 0, 1]);
    let mut dref_body = vec![0, 0, 0, 0, 0, 0, 0, 1];
    dref_body.extend_from_slice(&url_box);
    let mut minf_body = Vec::new();
    minf_body.extend_from_slice(&wrap_box(b"vmhd", &[0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]));
    minf_body.extend_from_slice(&wrap_box(b"dinf", &wrap_box(b"dref", &dref_body)));
    minf_body.extend_from_slice(&wrap_box(b"stbl", &stbl_body));

    let mut mdhd = Vec::with_capacity(24);
    mdhd.extend_from_slice(&[0u8; 12]);
    mdhd.extend_from_slice(&VIDEO_TIMESCALE.to_be_bytes());
    mdhd.extend_from_slice(&0u32.to_be_bytes());
    mdhd.extend_from_slice(&21956u16.to_be_bytes());
    mdhd.extend_from_slice(&0u16.to_be_bytes());

    let mut hdlr = Vec::with_capacity(37);
    hdlr.extend_from_slice(&[0u8; 8]);
    hdlr.extend_from_slice(b"vide");
    hdlr.extend_from_slice(&[0u8; 12]);
    hdlr.extend_from_slice(b"VideoHandler\0");

    let mut mdia_body = Vec::new();
    mdia_body.extend_from_slice(&wrap_box(b"mdhd", &mdhd));
    mdia_body.extend_from_slice(&wrap_box(b"hdlr", &hdlr));
    mdia_body.extend_from_slice(&wrap_box(b"minf", &minf_body));

    let mut trak_body = Vec::new();
    trak_body.extend_from_slice(&wrap_box(b"tkhd", &tkhd));
    trak_body.extend_from_slice(&wrap_box(b"mdia", &mdia_body));

    let mut trex = Vec::with_capacity(24);
    trex.extend_from_slice(&[0, 0, 0, 0]);
    trex.extend_from_slice(&1u32.to_be_bytes());
    trex.extend_from_slice(&1u32.to_be_bytes());
    trex.extend_from_slice(&[0u8; 12]);

    let mut moov_body = Vec::new();
    moov_body.extend_from_slice(&wrap_box(b"mvhd", &mvhd));
    moov_body.extend_from_slice(&wrap_box(b"trak", &trak_body));
    moov_body.extend_from_slice(&wrap_box(b"mvex", &wrap_box(b"trex", &trex)));

    let moov = wrap_box(b"moov", &moov_body);
    let mut init = Vec::with_capacity(ftyp.len() + moov.len());
    init.extend_from_slice(&ftyp);
    init.extend_from_slice(&moov);
    init
}

pub(super) fn ebml_id(out: &mut Vec<u8>, id: u32) {
    let bytes = id.to_be_bytes();
    let skip = bytes.iter().position(|&b| b != 0).unwrap_or(3);
    out.extend_from_slice(&bytes[skip..]);
}

/// The shortest EBML size; each width's all-ones value is reserved for "unknown size".
fn ebml_size(out: &mut Vec<u8>, size: u64) {
    let mut width = 1usize;
    while width < 8 && size >= (1u64 << (7 * width)) - 1 {
        width += 1;
    }
    let marked = size | (1u64 << (7 * width));
    out.extend_from_slice(&marked.to_be_bytes()[8 - width..]);
}

pub(super) fn ebml_bytes(out: &mut Vec<u8>, id: u32, payload: &[u8]) {
    ebml_id(out, id);
    ebml_size(out, payload.len() as u64);
    out.extend_from_slice(payload);
}

pub(super) fn ebml_uint(out: &mut Vec<u8>, id: u32, value: u64) {
    let bytes = value.to_be_bytes();
    let skip = bytes.iter().position(|&b| b != 0).unwrap_or(7);
    ebml_bytes(out, id, &bytes[skip..]);
}

fn build_webm_init(cfg: &MseVideoConfig, codec_id: &str) -> Vec<u8> {
    let mut header = Vec::with_capacity(40);
    ebml_uint(&mut header, 0x4286, 1); // EBMLVersion
    ebml_uint(&mut header, 0x42F7, 1); // EBMLReadVersion
    ebml_uint(&mut header, 0x42F2, 4); // EBMLMaxIDLength
    ebml_uint(&mut header, 0x42F3, 8); // EBMLMaxSizeLength
    ebml_bytes(&mut header, 0x4282, b"webm"); // DocType
    ebml_uint(&mut header, 0x4287, 2); // DocTypeVersion
    ebml_uint(&mut header, 0x4285, 2); // DocTypeReadVersion

    let mut info = Vec::with_capacity(32);
    ebml_uint(&mut info, 0x2AD7B1, 1_000_000); // TimestampScale: 1 ms
    ebml_bytes(&mut info, 0x4D80, b"peartube"); // MuxingApp
    ebml_bytes(&mut info, 0x5741, b"peartube"); // WritingApp

    let mut video = Vec::with_capacity(12);
    ebml_uint(&mut video, 0xB0, u64::from(cfg.width)); // PixelWidth
    ebml_uint(&mut video, 0xBA, u64::from(cfg.height)); // PixelHeight
    let mut entry = Vec::with_capacity(48);
    ebml_uint(&mut entry, 0xD7, 1); // TrackNumber
    ebml_uint(&mut entry, 0x73C5, 1); // TrackUID
    ebml_uint(&mut entry, 0x83, 1); // TrackType: video
    ebml_uint(&mut entry, 0x9C, 0); // FlagLacing
    ebml_bytes(&mut entry, 0x86, codec_id.as_bytes()); // CodecID
    // No DefaultDuration: the frame rate is often a guess and VP8 may be variable-rate, and a
    // declared duration overrides the one the browser takes from the next block's timestamp.
    ebml_bytes(&mut entry, 0xE0, &video); // Video
    let mut tracks = Vec::with_capacity(entry.len() + 4);
    ebml_bytes(&mut tracks, 0xAE, &entry); // TrackEntry

    let mut out = Vec::with_capacity(160);
    ebml_bytes(&mut out, 0x1A45_DFA3, &header); // EBML
    ebml_id(&mut out, 0x1853_8067); // Segment
    out.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    ebml_bytes(&mut out, 0x1549_A966, &info); // Info
    ebml_bytes(&mut out, 0x1654_AE6B, &tracks); // Tracks
    out
}

fn close_webm_element(out: &mut [u8], size_at: usize) {
    let size = (out.len() - size_at - 8) as u64;
    out[size_at..size_at + 8].copy_from_slice(&(size | (1u64 << 56)).to_be_bytes());
}

/// Packets as SimpleBlocks in presentation order. A block holds its time as a signed 16-bit
/// millisecond offset from its Cluster, so a new Cluster starts whenever that would not fit.
fn build_webm_clusters(gop: &[GopPacket], lookahead: &[GopPacket], frame_90k: i64) -> Option<(Vec<u8>, f64, f64)> {
    let (first, last) = (gop.first()?, gop.last()?);
    let ticks_per_ms = i64::from(VIDEO_TIMESCALE / 1000);
    let payload_bytes: usize = gop.iter().map(|p| p.data_4byte.len() + 16).sum();
    let mut out = Vec::with_capacity(payload_bytes + 32);
    let mut cluster: Option<(usize, i64)> = None;
    for pkt in gop {
        let ms = pkt.pts_90k.max(0) / ticks_per_ms;
        let offset = match cluster {
            Some((_, base)) if (0..=i64::from(i16::MAX)).contains(&(ms - base)) => ms - base,
            _ => {
                if let Some((size_at, _)) = cluster {
                    close_webm_element(&mut out, size_at);
                }
                ebml_id(&mut out, 0x1F43_B675); // Cluster
                cluster = Some((out.len(), ms));
                out.extend_from_slice(&[0; 8]);
                ebml_uint(&mut out, 0xE7, ms as u64); // Timestamp
                0
            }
        };
        ebml_id(&mut out, 0xA3); // SimpleBlock
        ebml_size(&mut out, (4 + pkt.data_4byte.len()) as u64);
        out.push(0x81); // track 1
        out.extend_from_slice(&(offset as i16).to_be_bytes());
        out.push(if pkt.sync { 0x80 } else { 0 });
        out.extend_from_slice(&pkt.data_4byte);
    }
    if let Some((size_at, _)) = cluster {
        close_webm_element(&mut out, size_at);
    }
    let end_90k = lookahead
        .first()
        .map(|p| p.pts_90k)
        .filter(|&n| n > last.pts_90k)
        .unwrap_or(last.pts_90k + frame_90k.max(1));
    let secs = |ticks: i64| ticks.max(0) as f64 / f64::from(VIDEO_TIMESCALE);
    Some((out, secs(first.pts_90k), secs(end_90k)))
}
