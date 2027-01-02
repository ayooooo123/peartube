use crate::hdr::hex_encode;
use crate::mse::{ebml_bytes, ebml_uint};
use crate::{OPT_CONTAINER_CLLI, OPT_CONTAINER_DOVI, OPT_CONTAINER_MDCV};
use oxideav_core::CodecParameters;

fn read_ebml_id(buf: &[u8]) -> Option<(u32, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 4 || buf.len() < len {
        return None;
    }
    let mut id = 0u32;
    for &b in &buf[..len] {
        id = (id << 8) | u32::from(b);
    }
    Some((id, len))
}

fn read_ebml_size(buf: &[u8]) -> Option<(usize, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 8 || buf.len() < len {
        return None;
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut sz = u64::from(b0 & mask);
    let mut all_ones = (b0 & mask) == mask;
    for &b in &buf[1..len] {
        sz = (sz << 8) | u64::from(b);
        all_ones &= b == 0xFF;
    }
    if all_ones {
        return Some((buf.len() - len, len));
    }
    Some((sz as usize, len))
}

fn read_ebml_size_known(buf: &[u8]) -> Option<(usize, usize)> {
    let b0 = *buf.first()?;
    let len = b0.leading_zeros() as usize + 1;
    if len > 8 || buf.len() < len {
        return None;
    }
    let mask = if len == 8 { 0u8 } else { (1u8 << (8 - len)) - 1 };
    let mut sz = u64::from(b0 & mask);
    let mut all_ones = (b0 & mask) == mask;
    for &b in &buf[1..len] {
        sz = (sz << 8) | u64::from(b);
        all_ones &= b == 0xFF;
    }
    if all_ones {
        return None;
    }
    usize::try_from(sz).ok().map(|s| (s, len))
}

pub(crate) fn parse_mkv_segment_data_offset(buf: &[u8]) -> Option<u64> {
    let (ebml_id, id_len) = read_ebml_id(buf)?;
    if ebml_id != 0x1A45_DFA3 {
        return None;
    }
    let (ebml_sz, sz_len) = read_ebml_size_known(&buf[id_len..])?;
    let mut pos = id_len.checked_add(sz_len)?.checked_add(ebml_sz)?;
    while pos < buf.len() {
        let (id, el_id_len) = read_ebml_id(&buf[pos..])?;
        let sz_slice = buf.get(pos + el_id_len..)?;
        let b0 = *sz_slice.first()?;
        let el_sz_len = b0.leading_zeros() as usize + 1;
        if el_sz_len > 8 || sz_slice.len() < el_sz_len {
            return None;
        }
        let body_start = pos.checked_add(el_id_len)?.checked_add(el_sz_len)?;
        if id == 0x1853_8067 {
            return Some(body_start as u64);
        }
        let (el_sz, _) = read_ebml_size_known(sz_slice)?;
        pos = body_start.checked_add(el_sz)?;
    }
    None
}

pub(crate) fn scan_mkv_pre_cluster_layout(
    buf: &[u8],
    segment_data_off: u64,
) -> (Option<u64>, Option<(u64, u64)>) {
    let Ok(mut pos) = usize::try_from(segment_data_off) else {
        return (None, None);
    };
    let mut first_cluster = None;
    let mut void_slot: Option<(u64, u64)> = None;
    while pos < buf.len() {
        let Some((id, id_len)) = read_ebml_id(&buf[pos..]) else {
            break;
        };
        if id == 0x1F43_B675 {
            first_cluster = Some(pos as u64);
            break;
        }
        let Some((sz, sz_len)) = read_ebml_size_known(&buf[pos + id_len..]) else {
            break;
        };
        let Some(total) = id_len.checked_add(sz_len).and_then(|h| h.checked_add(sz)) else {
            break;
        };
        if id == 0xEC && total >= 64 && void_slot.is_none() {
            void_slot = Some((pos as u64, total as u64));
        }
        let Some(next) = pos.checked_add(total) else {
            break;
        };
        pos = next;
    }
    (first_cluster, void_slot)
}

fn read_ebml_uint(buf: &[u8]) -> u64 {
    let mut v = 0u64;
    for &b in buf.iter().take(8) {
        v = (v << 8) | u64::from(b);
    }
    v
}

fn read_ebml_float(buf: &[u8]) -> Option<f64> {
    match buf.len() {
        4 => Some(f64::from(f32::from_be_bytes(buf.try_into().ok()?))),
        8 => Some(f64::from_be_bytes(buf.try_into().ok()?)),
        _ => None,
    }
}

pub(crate) fn enrich_mkv_hdr_from_probe(probe_buf: &[u8], params: &mut CodecParameters) {
    fn walk_mastering(buf: &[u8]) -> Option<[u8; 24]> {
        let mut pos = 0usize;
        let (mut rx, mut ry, mut gx, mut gy, mut bx, mut by, mut wx, mut wy, mut lmax, mut lmin) =
            (None, None, None, None, None, None, None, None, None, None);
        while pos < buf.len() {
            let (id, id_len) = read_ebml_id(&buf[pos..])?;
            let (sz, sz_len) = read_ebml_size(&buf[pos + id_len..])?;
            let hdr = id_len + sz_len;
            if pos + hdr + sz > buf.len() {
                break;
            }
            let body = &buf[pos + hdr..pos + hdr + sz];
            match id {
                0x55D1 => rx = read_ebml_float(body),
                0x55D2 => ry = read_ebml_float(body),
                0x55D3 => gx = read_ebml_float(body),
                0x55D4 => gy = read_ebml_float(body),
                0x55D5 => bx = read_ebml_float(body),
                0x55D6 => by = read_ebml_float(body),
                0x55D7 => wx = read_ebml_float(body),
                0x55D8 => wy = read_ebml_float(body),
                0x55D9 => lmax = read_ebml_float(body),
                0x55DA => lmin = read_ebml_float(body),
                _ => {}
            }
            pos += hdr + sz;
        }
        let q_c = |v: f64| -> Option<u16> {
            (v.is_finite() && (0.0..=1.0).contains(&v)).then(|| (v * 50_000.0).round().clamp(0.0, 50_000.0) as u16)
        };
        let q_l = |v: f64| -> Option<u32> {
            (v.is_finite() && v >= 0.0).then(|| (v * 10_000.0).round().clamp(0.0, u32::MAX as f64) as u32)
        };
        let coords = [
            q_c(gx?)?,
            q_c(gy?)?,
            q_c(bx?)?,
            q_c(by?)?,
            q_c(rx?)?,
            q_c(ry?)?,
            q_c(wx?)?,
            q_c(wy?)?,
        ];
        let mut out = [0u8; 24];
        for (idx, c) in coords.into_iter().enumerate() {
            out[idx * 2..idx * 2 + 2].copy_from_slice(&c.to_be_bytes());
        }
        out[16..20].copy_from_slice(&q_l(lmax?)?.to_be_bytes());
        out[20..24].copy_from_slice(&q_l(lmin?)?.to_be_bytes());
        Some(out)
    }

    fn walk_ebml(buf: &[u8], depth: u8, params: &mut CodecParameters) {
        if depth > 6 {
            return;
        }
        let mut pos = 0usize;
        while pos < buf.len() {
            let Some((id, id_len)) = read_ebml_id(&buf[pos..]) else {
                break;
            };
            let Some((sz, sz_len)) = read_ebml_size(&buf[pos + id_len..]) else {
                break;
            };
            let hdr = id_len + sz_len;
            let end = (pos + hdr).saturating_add(sz).min(buf.len());
            let body = &buf[pos + hdr..end];
            match id {
                // Segment (0x18538067), Tracks (0x1654AE6B), TrackEntry (0xAE), Video (0xE0)
                0x1853_8067 | 0x1654_AE6B | 0xAE | 0xE0 => walk_ebml(body, depth + 1, params),
                // BlockAdditionMapping (0x41E4)
                0x41E4 => {
                    let mut bpos = 0usize;
                    let mut add_type = 0u64;
                    let mut extra: Option<&[u8]> = None;
                    while bpos < body.len() {
                        let Some((bid, bl1)) = read_ebml_id(&body[bpos..]) else { break };
                        let Some((bsz, bl2)) = read_ebml_size(&body[bpos + bl1..]) else { break };
                        let bh = bl1 + bl2;
                        if bpos + bh + bsz > body.len() {
                            break;
                        }
                        let bbody = &body[bpos + bh..bpos + bh + bsz];
                        if bid == 0x41E7 {
                            add_type = read_ebml_uint(bbody);
                        } else if bid == 0x41ED {
                            extra = Some(bbody);
                        }
                        bpos += bh + bsz;
                    }
                    if (add_type == 0x6476_6343 || add_type == 0x6476_7643)
                        && let Some(rec) = extra
                        && rec.len() >= 24
                        && params.options.get(OPT_CONTAINER_DOVI).is_none()
                    {
                        params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&rec[..24]));
                    }
                }
                // Colour (0x55B0)
                0x55B0 => {
                    let mut cpos = 0usize;
                    let mut max_cll = 0u16;
                    let mut max_fall = 0u16;
                    while cpos < body.len() {
                        let Some((cid, cl1)) = read_ebml_id(&body[cpos..]) else { break };
                        let Some((csz, cl2)) = read_ebml_size(&body[cpos + cl1..]) else { break };
                        let ch = cl1 + cl2;
                        if cpos + ch + csz > body.len() {
                            break;
                        }
                        let cbody = &body[cpos + ch..cpos + ch + csz];
                        match cid {
                            0x55BC => max_cll = read_ebml_uint(cbody).min(u16::MAX as u64) as u16,
                            0x55BD => max_fall = read_ebml_uint(cbody).min(u16::MAX as u64) as u16,
                            0x55D0 if params.options.get(OPT_CONTAINER_MDCV).is_none() => {
                                if let Some(mdcv) = walk_mastering(cbody) {
                                    params.options.insert(OPT_CONTAINER_MDCV, hex_encode(&mdcv));
                                }
                            }
                            _ => {}
                        }
                        cpos += ch + csz;
                    }
                    if (max_cll > 0 || max_fall > 0) && params.options.get(OPT_CONTAINER_CLLI).is_none() {
                        let mut clli = [0u8; 4];
                        clli[0..2].copy_from_slice(&max_cll.to_be_bytes());
                        clli[2..4].copy_from_slice(&max_fall.to_be_bytes());
                        params.options.insert(OPT_CONTAINER_CLLI, hex_encode(&clli));
                    }
                }
                0x1F43_B675 => break,
                _ => {}
            }
            if id == 0x1853_8067 {
                break;
            }
            pos = end;
        }
    }

    walk_ebml(probe_buf, 0, params);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MkvLayout {
    pub(crate) segment_data_off: u64,
    pub(crate) timecode_scale_ns: u64,
    pub(crate) video_track_num: u64,
    pub(crate) seek_track_num: u64,
    pub(crate) cues_seek_off: Option<u64>,
    pub(crate) secondary_seek_head_off: Option<u64>,
    pub(crate) first_cluster_off: Option<u64>,
    pub(crate) void_slot: Option<(u64, u64)>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SeekCue {
    pub(crate) time_secs: f64,
    pub(crate) cluster_off: u64,
    pub(crate) rel_pos: u64,
}

pub(crate) fn insert_seek_cue(cues: &mut Vec<SeekCue>, cue: SeekCue) {
    if !cue.time_secs.is_finite() || cue.time_secs < 0.0 {
        return;
    }
    let idx = cues.partition_point(|c| {
        c.time_secs
            .total_cmp(&cue.time_secs)
            .then_with(|| c.cluster_off.cmp(&cue.cluster_off))
            .is_lt()
    });
    if let Some(prev) = idx.checked_sub(1).and_then(|i| cues.get_mut(i))
        && (prev.time_secs - cue.time_secs).abs() < 1e-6
    {
        *prev = cue;
        return;
    }
    if let Some(cur) = cues.get_mut(idx)
        && (cur.time_secs - cue.time_secs).abs() < 1e-6
    {
        *cur = cue;
        return;
    }
    cues.insert(idx, cue);
}

pub(crate) fn build_synthetic_mkv_cues(
    segment_data_off: u64,
    timecode_scale_ns: u64,
    track_num: u64,
    cues: &[SeekCue],
) -> Vec<u8> {
    let scale_ns = timecode_scale_ns.max(1) as f64;
    let tn = track_num.max(1);
    let mut body = Vec::with_capacity(cues.len() * 32);
    for cue in cues {
        if !cue.time_secs.is_finite() || cue.time_secs < 0.0 || cue.cluster_off < segment_data_off {
            continue;
        }
        let ticks = (cue.time_secs * 1_000_000_000.0 / scale_ns).round().max(0.0) as u64;
        let rel_cluster_off = cue.cluster_off - segment_data_off;
        let mut tp_body = Vec::with_capacity(20);
        ebml_uint(&mut tp_body, 0xF7, tn);
        ebml_uint(&mut tp_body, 0xF1, rel_cluster_off);
        if cue.rel_pos > 0 {
            ebml_uint(&mut tp_body, 0xF0, cue.rel_pos);
        }
        let mut cp_body = Vec::with_capacity(12 + tp_body.len());
        ebml_uint(&mut cp_body, 0xB3, ticks);
        ebml_bytes(&mut cp_body, 0xB7, &tp_body);
        ebml_bytes(&mut body, 0xBB, &cp_body);
    }
    let mut out = Vec::with_capacity(8 + body.len());
    ebml_bytes(&mut out, 0x1C53_BB6B, &body);
    out
}

/// Encodes a secondary `SeekHead` (`0x114D9B74`) pointing immediately to an adjacent `Cues`
/// element, for MKVs whose front SeekHead delegates `Cues` to a deferred EOF SeekHead.
pub(crate) fn build_synthetic_seekhead_with_cues(
    segment_data_off: u64,
    sh2_abs_off: u64,
    cues_elem: &[u8],
) -> Vec<u8> {
    let sh2_rel = sh2_abs_off.saturating_sub(segment_data_off);
    let mut sh_bytes = Vec::new();
    let mut est_sh_len = 24u64;
    for _ in 0..4 {
        let mut seek_body = Vec::with_capacity(18);
        ebml_bytes(&mut seek_body, 0x53AB, &0x1C53_BB6Bu32.to_be_bytes());
        ebml_uint(&mut seek_body, 0x53AC, sh2_rel.saturating_add(est_sh_len));
        let mut sh_body = Vec::with_capacity(4 + seek_body.len());
        ebml_bytes(&mut sh_body, 0x4DBB, &seek_body);
        sh_bytes.clear();
        ebml_bytes(&mut sh_bytes, 0x114D_9B74, &sh_body);
        if sh_bytes.len() as u64 == est_sh_len {
            break;
        }
        est_sh_len = sh_bytes.len() as u64;
    }
    let mut out = Vec::with_capacity(sh_bytes.len() + cues_elem.len());
    out.extend_from_slice(&sh_bytes);
    out.extend_from_slice(cues_elem);
    out
}

/// Packs `cues_elem` + trailing `Void` padding to match an existing pre-cluster `Void` slot's
/// exact byte length without shifting any downstream Segment/Cluster offsets.
pub(crate) fn build_synthetic_void_overlay(void_len: u64, cues_elem: &[u8]) -> Option<Vec<u8>> {
    let target = usize::try_from(void_len).ok()?;
    if cues_elem.len() > target {
        return None;
    }
    let rem = target - cues_elem.len();
    if rem == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(target);
    out.extend_from_slice(cues_elem);
    if rem >= 2 {
        let mut vint_len = 1usize;
        while vint_len < 8 {
            let payload = rem - 1 - vint_len;
            let max_for_width = (1usize << (7 * vint_len)).saturating_sub(2);
            if payload <= max_for_width {
                break;
            }
            vint_len += 1;
        }
        let payload = rem.checked_sub(1 + vint_len)?;
        out.push(0xEC);
        let marked = (payload as u64) | (1u64 << (7 * vint_len));
        out.extend_from_slice(&marked.to_be_bytes()[8 - vint_len..]);
        out.resize(target, 0);
    }
    (out.len() == target).then_some(out)
}

#[cfg(feature = "lite")]
pub(crate) fn extract_mkv_seek_cues(
    mkv: &oxideav_mkv::demux::MkvDemuxer,
    target_track_num: Option<u64>,
) -> Vec<SeekCue> {
    let Some(seg) = mkv.segments().first() else {
        return Vec::new();
    };
    let data_off = seg.data_offset();
    let ts_scale_ns = seg.timestamp_scale_ns().max(1);
    let collect = |filter_track: Option<u64>| -> Vec<SeekCue> {
        let mut out = Vec::new();
        for cp in mkv.cue_points() {
            let time_secs = (cp.time as f64) * (ts_scale_ns as f64) / 1_000_000_000.0;
            if !time_secs.is_finite() || time_secs < 0.0 {
                continue;
            }
            let tp = match filter_track {
                Some(tn) => cp
                    .track_positions
                    .iter()
                    .find(|p| p.track == tn && p.cluster_position.is_some()),
                None => cp.track_positions.iter().find(|p| p.cluster_position.is_some()),
            };
            if let Some(p) = tp
                && let Some(cpos) = p.cluster_position
            {
                out.push(SeekCue {
                    time_secs,
                    cluster_off: data_off.saturating_add(cpos),
                    rel_pos: p.relative_position.unwrap_or(0),
                });
            }
        }
        out
    };
    let mut cues = collect(target_track_num);
    if cues.is_empty() && target_track_num.is_some() {
        cues = collect(None);
    }
    cues.sort_unstable_by(|a, b| {
        a.time_secs
            .total_cmp(&b.time_secs)
            .then_with(|| a.cluster_off.cmp(&b.cluster_off))
    });
    cues.dedup_by(|b, a| (a.time_secs - b.time_secs).abs() < 1e-6 && a.cluster_off == b.cluster_off);
    cues
}
