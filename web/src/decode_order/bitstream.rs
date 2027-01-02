use crate::nal;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Framing {
    /// Start codes (MPEG-TS, raw streams).
    AnnexB,
    /// Big-endian lengths of this many bytes (MP4, Matroska).
    Length(usize),
}

pub(super) fn h264_framing(extradata: &[u8]) -> Framing {
    match extradata {
        [1, _, _, _, size, ..] => Framing::Length(usize::from(size & 3) + 1),
        _ => Framing::AnnexB,
    }
}

pub(super) fn hevc_framing(extradata: &[u8]) -> Framing {
    if extradata.len() < 23 || extradata.starts_with(&[0, 0, 1]) || extradata.starts_with(&[0, 0, 0, 1]) {
        Framing::AnnexB
    } else {
        Framing::Length(usize::from(extradata[21] & 3) + 1)
    }
}

fn nals(data: &[u8], framing: Framing) -> impl Iterator<Item = &[u8]> {
    let (annex, prefixed, width) = match framing {
        Framing::AnnexB => (data, &[][..], 0),
        Framing::Length(width) => (&[][..], data, width),
    };
    nal::annex_b(annex).chain(nal::length_prefixed(prefixed, width).map(|unit| unit.unwrap_or_else(|prefix| prefix)))
}

fn rbsp(payload: &[u8]) -> Vec<u8> {
    nal::unescape_rbsp_prefix(payload, payload.len())
}

pub(super) struct ParsedSlice {
    pub(super) poc: i32,
    pub(super) is_new_poc_period: bool,
    pub(super) reorder_n: usize,
}

pub(super) fn load_hevc_extradata(
    extradata: &[u8],
    sps_map: &mut HashMap<u8, oxideav_h265::sps::SeqParameterSet>,
    pps_map: &mut HashMap<u8, oxideav_h265::pps::PicParameterSet>,
) {
    if extradata.is_empty() {
        return;
    }
    let framing = hevc_framing(extradata);
    if let Framing::Length(_) = framing {
        if let Ok(rec) = oxideav_h265::hvcc::parse_hvcc(extradata) {
            for u in rec.nal_units {
                if u.header.nal_unit_type == 33 {
                    if let Ok(sps) = oxideav_h265::sps::SeqParameterSet::parse(&u.rbsp) {
                        sps_map.insert(sps.sps_id, sps);
                    }
                } else if u.header.nal_unit_type == 34 {
                    if let Ok(pps) = oxideav_h265::pps::PicParameterSet::parse(&u.rbsp) {
                        pps_map.insert(pps.pps_id, pps);
                    }
                }
            }
            return;
        }
    }
    for nal in nals(extradata, framing) {
        if nal.len() >= 2 {
            if let Ok(h) = oxideav_h265::nal::NalHeader::parse(nal) {
                let rbsp = rbsp(&nal[2..]);
                if h.nal_unit_type == 33 {
                    if let Ok(sps) = oxideav_h265::sps::SeqParameterSet::parse(&rbsp) {
                        sps_map.insert(sps.sps_id, sps);
                    }
                } else if h.nal_unit_type == 34 {
                    if let Ok(pps) = oxideav_h265::pps::PicParameterSet::parse(&rbsp) {
                        pps_map.insert(pps.pps_id, pps);
                    }
                }
            }
        }
    }
}

pub(super) fn load_h264_extradata(
    extradata: &[u8],
    sps_map: &mut HashMap<u32, oxideav_h264::sps::Sps>,
    pps_map: &mut HashMap<u32, oxideav_h264::pps::Pps>,
) {
    if extradata.is_empty() {
        return;
    }
    let framing = h264_framing(extradata);
    if extradata.len() >= 7 && extradata[0] == 1 {
        let num_sps = (extradata[5] & 0x1f) as usize;
        let mut pos = 6;
        for _ in 0..num_sps {
            if pos + 2 > extradata.len() {
                break;
            }
            let len = u16::from_be_bytes([extradata[pos], extradata[pos + 1]]) as usize;
            pos += 2;
            if pos + len > extradata.len() {
                break;
            }
            let nal = &extradata[pos..pos + len];
            pos += len;
            if !nal.is_empty() {
                let rbsp = rbsp(&nal[1..]);
                if let Ok(sps) = oxideav_h264::sps::Sps::parse(&rbsp) {
                    sps_map.insert(sps.seq_parameter_set_id, sps);
                }
            }
        }
        if pos < extradata.len() {
            let num_pps = extradata[pos] as usize;
            pos += 1;
            for _ in 0..num_pps {
                if pos + 2 > extradata.len() {
                    break;
                }
                let len = u16::from_be_bytes([extradata[pos], extradata[pos + 1]]) as usize;
                pos += 2;
                if pos + len > extradata.len() {
                    break;
                }
                let nal = &extradata[pos..pos + len];
                pos += len;
                if !nal.is_empty() {
                    let rbsp = rbsp(&nal[1..]);
                    if let Ok(pps) = oxideav_h264::pps::Pps::parse(&rbsp) {
                        pps_map.insert(pps.pic_parameter_set_id, pps);
                    }
                }
            }
        }
        return;
    }
    for nal in nals(extradata, framing) {
        if !nal.is_empty() {
            let nal_type = nal[0] & 0x1f;
            let rbsp = rbsp(&nal[1..]);
            if nal_type == 7 {
                if let Ok(sps) = oxideav_h264::sps::Sps::parse(&rbsp) {
                    sps_map.insert(sps.seq_parameter_set_id, sps);
                }
            } else if nal_type == 8 {
                if let Ok(pps) = oxideav_h264::pps::Pps::parse(&rbsp) {
                    pps_map.insert(pps.pic_parameter_set_id, pps);
                }
            }
        }
    }
}

pub(super) fn parse_hevc_packet(
    packet_data: &[u8],
    framing: Framing,
    sps_map: &mut HashMap<u8, oxideav_h265::sps::SeqParameterSet>,
    pps_map: &mut HashMap<u8, oxideav_h265::pps::PicParameterSet>,
    poc_state: &mut oxideav_h265::poc::PocState,
    first_pic_since_reset: &mut bool,
) -> std::result::Result<Option<ParsedSlice>, ()> {
    let mut first_slice = None;
    let mut has_eos = false;

    for nal in nals(packet_data, framing) {
        if nal.len() < 2 {
            continue;
        }
        let Ok(header) = oxideav_h265::nal::NalHeader::parse(nal) else {
            // A bad header after the first slice does not invalidate that picture.
            first_slice.get_or_insert(Err(()));
            continue;
        };
        if header.nuh_layer_id != 0 {
            continue;
        }
        if header.nal_unit_type <= 31 && nal.get(2).is_some_and(|b| b & 0x80 != 0) {
            // Parameter sets may follow the first slice, so defer parsing until the scan ends.
            first_slice.get_or_insert(Ok((header, nal)));
        } else if header.nal_unit_type == 33 {
            let rbsp = rbsp(&nal[2..]);
            if let Ok(sps) = oxideav_h265::sps::SeqParameterSet::parse(&rbsp) {
                sps_map.insert(sps.sps_id, sps);
            }
        } else if header.nal_unit_type == 34 {
            let rbsp = rbsp(&nal[2..]);
            if let Ok(pps) = oxideav_h265::pps::PicParameterSet::parse(&rbsp) {
                pps_map.insert(pps.pps_id, pps);
            }
        } else if header.nal_unit_type == 36 {
            has_eos = true;
        }
    }
    let mut parsed_slice = None;
    if let Some((header, nal)) = first_slice.transpose()? {
        let rbsp = rbsp(&nal[2..nal.len().min(4096 + 2)]);
        let mut br = oxideav_h265::bitreader::BitReader::new(&rbsp);
        let _first = br.u1().map_err(|_| ())?;
        if (16..=23).contains(&header.nal_unit_type) {
            let _ = br.u1().map_err(|_| ())?;
        }
        let pps_id = br.ue().map_err(|_| ())?;
        if pps_id > 63 {
            return Err(());
        }
        let pps = pps_map.get(&(pps_id as u8)).ok_or(())?;
        let sps = sps_map.get(&pps.sps_id).ok_or(())?;

        let sh = oxideav_h265::slice::SliceSegmentHeader::parse(
            &rbsp,
            header.nal_unit_type,
            sps,
            pps,
        )
        .map_err(|_| ())?;

        let nal_kind = oxideav_h265::poc::NalKind::new(header.nal_unit_type);
        let is_idr = nal_kind.is_idr();
        let is_bla = nal_kind.is_bla();
        let is_cra = nal_kind.is_cra();
        let no_rasl_output = is_idr || is_bla || (is_cra && *first_pic_since_reset);
        *first_pic_since_reset = false;

        let max_sub_layers = sps.max_sub_layers_minus1 as usize;
        let reorder_n = sps.sub_layer_ordering_info[max_sub_layers].max_num_reorder_pics as usize;

        let max_poc_lsb = 1u32 << (sps.log2_max_pic_order_cnt_lsb_minus4 + 4);
        let poc_lsb = sh.slice_pic_order_cnt_lsb.unwrap_or(0);
        let poc_res = poc_state.decode_picture_poc(
            nal_kind,
            header.temporal_id,
            no_rasl_output,
            poc_lsb,
            max_poc_lsb,
        );

        let is_new_poc_period = nal_kind.is_irap() && no_rasl_output;

        parsed_slice = Some(ParsedSlice {
            poc: poc_res.val,
            is_new_poc_period,
            reorder_n,
        });
    }

    // NAL 36 sets no_rasl_output for the NEXT picture
    if has_eos {
        *first_pic_since_reset = true;
    }

    Ok(parsed_slice)
}

pub(super) fn parse_h264_packet(
    packet_data: &[u8],
    framing: Framing,
    sps_map: &mut HashMap<u32, oxideav_h264::sps::Sps>,
    pps_map: &mut HashMap<u32, oxideav_h264::pps::Pps>,
    poc_state: &mut oxideav_h264::poc::PocState,
) -> std::result::Result<Option<ParsedSlice>, ()> {
    let mut first_slice = None;

    for nal in nals(packet_data, framing) {
        if nal.is_empty() {
            continue;
        }
        let nal_type = nal[0] & 0x1f;
        // first_mb_in_slice is Exp-Golomb coded: a leading one means macroblock zero.
        if (1..=5).contains(&nal_type) && nal.get(1).is_some_and(|b| b & 0x80 != 0) {
            first_slice.get_or_insert(nal);
        } else if nal_type == 7 {
            let rbsp = rbsp(&nal[1..]);
            if let Ok(sps) = oxideav_h264::sps::Sps::parse(&rbsp) {
                sps_map.insert(sps.seq_parameter_set_id, sps);
            }
        } else if nal_type == 8 {
            let rbsp = rbsp(&nal[1..]);
            if let Ok(pps) = oxideav_h264::pps::Pps::parse(&rbsp) {
                pps_map.insert(pps.pic_parameter_set_id, pps);
            }
        }
    }

    let Some(nal) = first_slice else { return Ok(None) };
    let nal_type = nal[0] & 0x1f;
    let nal_ref_idc = (nal[0] >> 5) & 3;
    let rbsp = rbsp(&nal[1..nal.len().min(4096 + 1)]);
    let mut br = oxideav_h265::bitreader::BitReader::new(&rbsp);
    br.ue().map_err(|_| ())?;
    let _slice_type = br.ue().map_err(|_| ())?;
    let pps_id = br.ue().map_err(|_| ())?;
    if pps_id > 255 {
        return Err(());
    }
    let pps = pps_map.get(&pps_id).ok_or(())?;
    let sps = sps_map.get(&pps.seq_parameter_set_id).ok_or(())?;

    let bitstream_restriction = sps
        .vui
        .as_ref()
        .and_then(|v| v.bitstream_restriction.as_ref())
        .ok_or(())?;
    let reorder_n = bitstream_restriction.max_num_reorder_frames as usize;

    let nal_header = oxideav_h264::nal::NalHeader {
        forbidden_zero_bit: (nal[0] >> 7) & 1,
        nal_ref_idc,
        nal_unit_type: oxideav_h264::nal::NalUnitType::from_u8(nal_type),
    };

    let sh = oxideav_h264::slice_header::SliceHeader::parse(
        &rbsp,
        sps,
        pps,
        &nal_header,
    )
    .map_err(|_| ())?;

    if sh.field_pic_flag {
        return Err(());
    }

    let has_mmco5 = sh
        .dec_ref_pic_marking
        .as_ref()
        .and_then(|m| m.adaptive_marking.as_ref())
        .map_or(false, |ops| {
            ops.iter()
                .any(|op| matches!(op, oxideav_h264::slice_header::MmcoOp::MarkAllUnused))
        });
    if has_mmco5 {
        return Err(());
    }

    let poc_sps = oxideav_h264::poc::PocSps {
        pic_order_cnt_type: sps.pic_order_cnt_type,
        log2_max_frame_num_minus4: sps.log2_max_frame_num_minus4,
        log2_max_pic_order_cnt_lsb_minus4: sps.log2_max_pic_order_cnt_lsb_minus4,
        delta_pic_order_always_zero_flag: sps.delta_pic_order_always_zero_flag,
        offset_for_non_ref_pic: sps.offset_for_non_ref_pic,
        offset_for_top_to_bottom_field: sps.offset_for_top_to_bottom_field,
        num_ref_frames_in_pic_order_cnt_cycle: sps.num_ref_frames_in_pic_order_cnt_cycle,
        offset_for_ref_frame: sps.offset_for_ref_frame.clone(),
        frame_mbs_only_flag: sps.frame_mbs_only_flag,
    };

    let is_idr = nal_type == 5;
    let is_reference = nal_ref_idc != 0;

    let poc_slice = oxideav_h264::poc::PocSlice {
        is_reference,
        is_idr,
        frame_num: sh.frame_num,
        field_pic_flag: sh.field_pic_flag,
        bottom_field_flag: sh.bottom_field_flag,
        pic_order_cnt_lsb: sh.pic_order_cnt_lsb,
        delta_pic_order_cnt_bottom: sh.delta_pic_order_cnt_bottom,
        delta_pic_order_cnt: sh.delta_pic_order_cnt,
        prev_had_mmco5: false,
        prev_reference_top_foc_for_mmco5: 0,
    };

    let poc_res = oxideav_h264::poc::derive_poc(&poc_sps, &poc_slice, poc_state).map_err(|_| ())?;

    Ok(Some(ParsedSlice {
        poc: poc_res.pic_order_cnt,
        is_new_poc_period: is_idr,
        reorder_n,
    }))
}
