use crate::mse::{DoviSignal, P5_CARRIER_NCLX, read_leb128};
use crate::nal::{iter_framed_nals, unescape_rbsp_prefix};
use crate::{NalFraming, OPT_CONTAINER_CLLI, OPT_CONTAINER_DOVI, OPT_CONTAINER_MDCV};
use oxideav_core::CodecParameters;

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0F) as usize] as char);
    }
    out
}

pub(crate) fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_bytes().chunks_exact(2) {
        let nib = |c: u8| match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        };
        out.push((nib(pair[0])? << 4) | nib(pair[1])?);
    }
    Some(out)
}

fn nonzero_clli(bytes: &[u8]) -> Option<[u8; 4]> {
    let arr: [u8; 4] = bytes.get(..4)?.try_into().ok()?;
    (arr != [0, 0, 0, 0]).then_some(arr)
}

pub(super) fn find_fourcc_box<'a>(bytes: &'a [u8], fourcc: &[u8; 4]) -> Option<&'a [u8]> {
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        if &bytes[i + 4..i + 8] == fourcc {
            let size = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
            if size >= 8 && i + size <= bytes.len() {
                return Some(&bytes[i + 8..i + size]);
            }
        }
        i += 1;
    }
    None
}

fn find_dovi_box(bytes: &[u8]) -> Option<&[u8]> {
    let mut i = 0usize;
    while i + 8 <= bytes.len() {
        if &bytes[i + 4..i + 8] == b"dvcC" || &bytes[i + 4..i + 8] == b"dvvC" {
            let size = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
            if size >= 32 && i + size <= bytes.len() {
                return Some(&bytes[i + 8..i + size]);
            } else if bytes.len() >= i + 8 + 24 {
                return Some(&bytes[i + 8..i + 8 + 24]);
            }
        }
        i += 1;
    }
    None
}

pub(crate) fn build_dovi_record(
    profile: u8,
    level: u8,
    rpu: bool,
    el: bool,
    bl: bool,
    compat_id: u8,
) -> [u8; 24] {
    let mut rec = [0u8; 24];
    rec[0] = 1;
    rec[1] = 0;
    let w: u16 = ((u16::from(profile) & 0x7F) << 9)
        | ((u16::from(level) & 0x3F) << 3)
        | (u16::from(rpu) << 2)
        | (u16::from(el) << 1)
        | u16::from(bl);
    rec[2..4].copy_from_slice(&w.to_be_bytes());
    rec[4] = (compat_id & 0x0F) << 4;
    rec
}

fn parse_dovi_record(bytes: &[u8]) -> Option<(u8, u8, u8, [u8; 24])> {
    if bytes.len() < 24 || bytes[0] != 1 {
        return None;
    }
    let w = u16::from_be_bytes([bytes[2], bytes[3]]);
    let profile = ((w >> 9) & 0x7F) as u8;
    let level = ((w >> 3) & 0x3F) as u8;
    let compat_id = (bytes[4] >> 4) & 0x0F;
    let mut record = [0u8; 24];
    record.copy_from_slice(&bytes[..24]);
    Some((profile, level, compat_id, record))
}

fn parse_sei_messages(rbsp: &[u8], mut callback: impl FnMut(u32, &[u8])) {
    let mut pos = 0usize;
    while pos < rbsp.len() && rbsp[pos] != 0x80 {
        let mut payload_type = 0u32;
        while pos < rbsp.len() && rbsp[pos] == 0xFF {
            payload_type = payload_type.saturating_add(255);
            pos += 1;
        }
        if pos >= rbsp.len() {
            break;
        }
        payload_type = payload_type.saturating_add(u32::from(rbsp[pos]));
        pos += 1;
        let mut payload_size = 0usize;
        while pos < rbsp.len() && rbsp[pos] == 0xFF {
            payload_size = payload_size.saturating_add(255);
            pos += 1;
        }
        if pos >= rbsp.len() {
            break;
        }
        payload_size = payload_size.saturating_add(rbsp[pos] as usize);
        pos += 1;
        if pos + payload_size > rbsp.len() {
            break;
        }
        callback(payload_type, &rbsp[pos..pos + payload_size]);
        pos += payload_size;
    }
}

fn parse_hevc_rpu_profile(nal: &[u8]) -> Option<u8> {

    let mut rbsp = unescape_rbsp_prefix(&nal[2..], nal.len());
    while rbsp.last() == Some(&0) {
        rbsp.pop();
    }
    if rbsp.len() < 6 || rbsp[0] != 0x19 || *rbsp.last()? != 0x80 {
        return None;
    }
    let data = &rbsp[1..];
    let mut bit_pos = 0usize;
    let mut read_bits = |count: usize| -> Option<u32> {
        if bit_pos + count > data.len() * 8 {
            return None;
        }
        let mut v = 0u32;
        for _ in 0..count {
            let b = (data[bit_pos / 8] >> (7 - (bit_pos % 8))) & 1;
            v = (v << 1) | u32::from(b);
            bit_pos += 1;
        }
        Some(v)
    };
    let read_ue = |read_bits: &mut dyn FnMut(usize) -> Option<u32>| -> Option<u32> {
        let mut lz = 0usize;
        while read_bits(1)? == 0 {
            lz += 1;
            if lz > 31 {
                return None;
            }
        }
        if lz == 0 {
            Some(0)
        } else {
            Some((1u32 << lz) - 1 + read_bits(lz)?)
        }
    };
    if read_bits(6)? != 2 {
        return None;
    }
    let rpu_format = read_bits(11)?;
    let vdr_rpu_profile = read_bits(4)?;
    let _vdr_rpu_level = read_bits(4)?;
    if read_bits(1)? == 0 {
        return None;
    }
    let _chroma = read_bits(1)?;
    let coef_data_type = read_bits(2)?;
    if coef_data_type == 0 {
        read_ue(&mut read_bits)?;
    }
    let _norm = read_bits(2)?;
    let bl_full = read_bits(1)? != 0;
    if vdr_rpu_profile == 0 && bl_full {
        Some(5)
    } else if vdr_rpu_profile == 1 {
        if (rpu_format & 0x700) == 0 {
            let _bl = read_ue(&mut read_bits)?;
            let _el = read_ue(&mut read_bits)?;
            let _vdr = read_ue(&mut read_bits)?;
            let _srf = read_bits(9)?;
            let disable_residual = read_bits(1)? != 0;
            Some(if !disable_residual { 7 } else { 8 })
        } else {
            Some(8)
        }
    } else {
        None
    }
}

fn av1_mdcv_to_mp4(av1: [u8; 24]) -> [u8; 24] {
    let u16_at = |i: usize| u64::from(u16::from_be_bytes([av1[i], av1[i + 1]]));
    let u32_at = |i: usize| u64::from(u32::from_be_bytes([av1[i], av1[i + 1], av1[i + 2], av1[i + 3]]));
    let chroma = |v: u64| u16::try_from((v * 50_000 + 32_768) / 65_536).unwrap_or(u16::MAX);
    let luminance = |v: u64, scale: u64| u32::try_from((v * 10_000 + scale / 2) / scale).unwrap_or(u32::MAX);
    let mut out = [0u8; 24];
    for (slot, primary) in [1, 2, 0].into_iter().enumerate() {
        out[4 * slot..4 * slot + 2].copy_from_slice(&chroma(u16_at(4 * primary)).to_be_bytes());
        out[4 * slot + 2..4 * slot + 4].copy_from_slice(&chroma(u16_at(4 * primary + 2)).to_be_bytes());
    }
    out[12..14].copy_from_slice(&chroma(u16_at(12)).to_be_bytes());
    out[14..16].copy_from_slice(&chroma(u16_at(14)).to_be_bytes());
    out[16..20].copy_from_slice(&luminance(u32_at(16), 256).to_be_bytes());
    out[20..24].copy_from_slice(&luminance(u32_at(20), 16_384).to_be_bytes());
    out
}

fn extract_av1_hdr_obus(data: &[u8], mdcv: &mut Option<[u8; 24]>, clli: &mut Option<[u8; 4]>) {
    let mut pos = 0usize;
    while pos < data.len() {
        let hdr = data[pos];
        let obu_type = (hdr >> 3) & 0x0F;
        let has_ext = (hdr & 0x04) != 0;
        let has_size = (hdr & 0x02) != 0;
        let hdr_len = 1 + usize::from(has_ext);
        if pos + hdr_len > data.len() {
            break;
        }
        let (payload_len, size_bytes) = if has_size {
            let Some((sz, sb)) = read_leb128(&data[pos + hdr_len..]) else {
                break;
            };
            (sz, sb)
        } else {
            (data.len() - (pos + hdr_len), 0)
        };
        let obu_total = hdr_len + size_bytes + payload_len;
        if pos + obu_total > data.len() {
            break;
        }
        if obu_type == 5 && payload_len >= 2 {
            let obu_payload = &data[pos + hdr_len + size_bytes..pos + obu_total];
            if let Some((meta_type, m_sb)) = read_leb128(obu_payload) {
                let body = &obu_payload[m_sb..];
                match meta_type {
                    1 if body.len() >= 4 && clli.is_none() => *clli = nonzero_clli(&body[..4]),
                    2 if body.len() >= 24 && mdcv.is_none() => {
                        *mdcv = body[..24].try_into().ok().map(av1_mdcv_to_mp4);
                    }
                    _ => {}
                }
            }
        }
        pos += obu_total;
    }
}

pub(super) fn extract_hdr_and_dovi_boxes(
    params: &CodecParameters,
    first_keyframe: Option<&[u8]>,
    framing: NalFraming,
    extra_sei_nals: &[&[u8]],
    colr_nclx: &mut Option<(u8, u8, u8, bool)>,
    native_dovi_p5: bool,
) -> (Option<[u8; 24]>, Option<[u8; 4]>, Option<DoviSignal>) {
    let mut mdcv: Option<[u8; 24]> = None;
    let mut clli: Option<[u8; 4]> = None;
    let extra = &params.extradata;
    let codec_id = params.codec_id.as_str();
    let mut first_rpu = None;
    match codec_id {
        "h264" | "h265" | "hevc" => {
            let hdr_bytes = if codec_id == "h264" { 1usize } else { 2usize };
            let sei_type = if codec_id == "h264" { 6u8 } else { 39u8 };
            let mut scan_sei = |nal: &[u8]| {
                if nal.len() > hdr_bytes {
                    let rbsp = unescape_rbsp_prefix(&nal[hdr_bytes..], nal.len());
                    parse_sei_messages(&rbsp, |ptype, payload| {
                        if ptype == 137 && payload.len() == 24 && mdcv.is_none() {
                            mdcv = payload.try_into().ok();
                        } else if ptype == 144 && payload.len() == 4 && clli.is_none() {
                            clli = nonzero_clli(payload);
                        }
                    });
                }
            };
            for nal in extra_sei_nals {
                scan_sei(nal);
            }
            let extra_annex_b = matches!(framing, NalFraming::AnnexB).then_some(extra.as_slice());
            for (src, in_band) in [(extra_annex_b, false), (first_keyframe, true)] {
                let Some(src) = src else { continue };
                for nal in iter_framed_nals(src, framing) {
                    let nt = if codec_id == "h264" { nal[0] & 0x1F } else { (nal[0] >> 1) & 0x3F };
                    if nt == sei_type {
                        scan_sei(nal);
                    } else if in_band && nt == 62 && nal.len() >= 8 {
                        first_rpu.get_or_insert(nal);
                    }
                }
            }
        }
        "av1" => {
            if extra.len() > 4 && (extra[0] & 0x80) != 0 && (extra[0] & 0x7F) == 1 {
                extract_av1_hdr_obus(&extra[4..], &mut mdcv, &mut clli);
            } else {
                extract_av1_hdr_obus(extra, &mut mdcv, &mut clli);
            }
            if let Some(kf) = first_keyframe {
                extract_av1_hdr_obus(kf, &mut mdcv, &mut clli);
            }
        }
        _ => {}
    }

    if mdcv.is_none() {
        mdcv = params
            .options
            .get(OPT_CONTAINER_MDCV)
            .and_then(|h| hex_decode(h))
            .and_then(|b| b.try_into().ok())
            .or_else(|| find_fourcc_box(extra, b"mdcv").and_then(|b| b.get(..24)?.try_into().ok()));
    }
    if clli.is_none() {
        clli = params
            .options
            .get(OPT_CONTAINER_CLLI)
            .and_then(|h| hex_decode(h))
            .and_then(|b| nonzero_clli(&b))
            .or_else(|| find_fourcc_box(extra, b"clli").and_then(nonzero_clli));
    }

    let mut dovi_config = None;
    if matches!(codec_id, "h265" | "hevc" | "av1") {
        let parsed = match find_dovi_box(extra) {
            Some(record) => parse_dovi_record(record),
            None => params.options.get(OPT_CONTAINER_DOVI)
                .and_then(|h| hex_decode(h))
                .as_deref()
                .and_then(parse_dovi_record),
        };
        let trc = colr_nclx.map(|(_, t, _, _)| t).unwrap_or(0);
        let resolved = match parsed {
            Some((profile, level, compat_id, record)) => {
                let lvl = if level > 0 { level } else { 6 };
                if profile == 7 {
                    Some((8u8, build_dovi_record(8, lvl, true, false, true, 1), 1u8))
                } else {
                    Some((profile, record, compat_id))
                }
            }
            None => match first_rpu.and_then(parse_hevc_rpu_profile) {
                Some(5) => Some((5, build_dovi_record(5, 6, true, false, true, 0), 0)),
                Some(7 | 8) if trc == 18 => Some((8, build_dovi_record(8, 6, true, false, true, 4), 4)),
                Some(7 | 8) => Some((8, build_dovi_record(8, 6, true, false, true, 1), 1)),
                _ => None,
            },
        };
        if let Some((profile, record, compat_id)) = resolved {
            if profile == 5 && !native_dovi_p5 && matches!(codec_id, "h265" | "hevc") {
                *colr_nclx = Some(P5_CARRIER_NCLX);
                dovi_config = Some(DoviSignal::P5Shader);
            } else {
                if profile == 5 || compat_id == 1 {
                    let full = colr_nclx.is_some_and(|(_, _, _, f)| f);
                    *colr_nclx = Some((9, 16, 9, full));
                } else if compat_id == 4 {
                    let full = colr_nclx.is_some_and(|(_, _, _, f)| f);
                    *colr_nclx = Some((9, 18, 9, full));
                }
                let fourcc = if profile > 7 { *b"dvvC" } else { *b"dvcC" };
                dovi_config = Some(DoviSignal::Record(fourcc, record));
            }
        }
    }

    (mdcv, clli, dovi_config)
}
