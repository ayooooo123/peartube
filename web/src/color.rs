use crate::nal::{split_annexb_nals, unescape_rbsp_prefix};
use oxideav_core::{CodecParameters, ColorPrimaries, ColorRange, ColorSignal, MatrixCoefficients,
                   PixelFormat, TransferCharacteristics};
#[cfg(feature = "software")]
use oxideav_pixfmt::ColorSpace;

#[derive(Clone, Copy, Default)]
pub(crate) struct ResolvedVideoColor {
    pub(crate) primaries: ColorPrimaries,
    pub(crate) transfer: TransferCharacteristics,
    pub(crate) matrix: MatrixCoefficients,
    pub(crate) full_range: bool,
    pub(crate) explicit_range: bool,
    pub(crate) matrix_id: u8,
    pub(crate) wide_gamut: bool,
}

impl ResolvedVideoColor {
    pub(crate) fn write_manifest_json(self, out: &mut String) {
        use std::fmt::Write;
        let primaries = match self.primaries {
            ColorPrimaries::BT2020 => "bt2020",
            ColorPrimaries::SMPTE_EG432 => "smpte432",
            ColorPrimaries::BT470_SYSTEM_BG => "bt470bg",
            ColorPrimaries::BT601_525 => "smpte170m",
            ColorPrimaries::BT709 => "bt709",
            _ if self.primaries.is_unspecified() => {
                if self.matrix_id == 1 { "smpte170m" } else { "bt709" }
            }
            _ => "other",
        };
        let _ = write!(
            out,
            r#"{{"matrix":{},"fullRange":{},"primaries":"{primaries}","wideGamut":{}}}"#,
            self.matrix_id, self.full_range, self.wide_gamut
        );
    }

    pub(crate) fn to_webcodecs_color_space(self) -> Option<String> {
        let primaries = if self.primaries.is_unspecified() {
            None
        } else {
            match self.primaries {
                ColorPrimaries::BT709 => Some("bt709"),
                ColorPrimaries::BT470_SYSTEM_BG => Some("bt470bg"),
                ColorPrimaries::BT601_525 => Some("smpte170m"),
                ColorPrimaries::BT2020 => Some("bt2020"),
                ColorPrimaries::SMPTE_EG432 => Some("smpte432"),
                _ => return None,
            }
        };
        let transfer = if self.transfer.is_unspecified() {
            None
        } else {
            match self.transfer {
                TransferCharacteristics::BT709 => Some("bt709"),
                TransferCharacteristics::BT601 => Some("smpte170m"),
                TransferCharacteristics::IEC61966_2_1 => Some("iec61966-2-1"),
                TransferCharacteristics::LINEAR => Some("linear"),
                TransferCharacteristics::SMPTE_ST2084 => Some("pq"),
                TransferCharacteristics::ARIB_STD_B67 => Some("hlg"),
                _ => return None,
            }
        };
        let matrix = if self.matrix.is_unspecified() {
            None
        } else {
            match self.matrix {
                MatrixCoefficients::IDENTITY => Some("rgb"),
                MatrixCoefficients::BT709 => Some("bt709"),
                MatrixCoefficients::BT470_SYSTEM_BG => Some("bt470bg"),
                MatrixCoefficients::BT601_525 => Some("smpte170m"),
                MatrixCoefficients::BT2020_NCL => Some("bt2020-ncl"),
                _ => return None,
            }
        };
        if primaries.is_none() && transfer.is_none() && matrix.is_none() && !self.explicit_range {
            return None;
        }
        let mut s = String::with_capacity(96);
        s.push('{');
        let mut sep = false;
        if let Some(p) = primaries {
            s.push_str(r#""primaries":""#);
            s.push_str(p);
            s.push('"');
            sep = true;
        }
        if let Some(t) = transfer {
            if sep { s.push(','); }
            s.push_str(r#""transfer":""#);
            s.push_str(t);
            s.push('"');
            sep = true;
        }
        if let Some(m) = matrix {
            if sep { s.push(','); }
            s.push_str(r#""matrix":""#);
            s.push_str(m);
            s.push('"');
            sep = true;
        }
        if self.explicit_range {
            if sep { s.push(','); }
            s.push_str(r#""fullRange":"#);
            s.push_str(if self.full_range { "true" } else { "false" });
        }
        s.push('}');
        Some(s)
    }

    #[cfg(feature = "software")]
    pub(super) fn pixfmt_color_space(self) -> ColorSpace {
        match (self.matrix_id, self.full_range) {
            (2, true) => ColorSpace::Bt2020Full,
            (2, false) => ColorSpace::Bt2020Limited,
            (1, true) => ColorSpace::Bt601Full,
            (1, false) => ColorSpace::Bt601Limited,
            (_, true) => ColorSpace::Bt709Full,
            (_, false) => ColorSpace::Bt709Limited,
        }
    }

    pub(crate) fn exact_nclx(self) -> Option<(u8, u8, u8, bool)> {
        if self.primaries.is_unspecified()
            && self.transfer.is_unspecified()
            && self.matrix.is_unspecified()
            && !self.explicit_range
        {
            return None;
        }
        let p = if self.primaries.is_unspecified() { 2 } else { self.primaries.0 };
        let t = if self.transfer.is_unspecified() { 2 } else { self.transfer.0 };
        let m = if self.matrix.is_unspecified() { 2 } else { self.matrix.0 };
        Some((p, t, m, self.full_range))
    }
}

fn fill_color_from_sps(params: &CodecParameters, first_keyframe: Option<&[u8]>, sig: &mut ColorSignal) {
    let extra = &params.extradata;
    match params.codec_id.as_str() {
        "h264" => {
            let mut sps_nal: Option<&[u8]> = None;
            if extra.len() >= 8 && extra[0] == 1 && (extra[5] & 0x1F) > 0 {
                let sps_len = u16::from_be_bytes([extra[6], extra[7]]) as usize;
                if sps_len >= 2 && 8 + sps_len <= extra.len() {
                    sps_nal = Some(&extra[8..8 + sps_len]);
                }
            }
            if sps_nal.is_none() {
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() >= 2 && (nal[0] & 0x1F) == 7 {
                            sps_nal = Some(nal);
                            break;
                        }
                    }
                    if sps_nal.is_some() {
                        break;
                    }
                }
            }
            if let Some(nal) = sps_nal {
                let rbsp = unescape_rbsp_prefix(&nal[1..], 512);
                if let Ok(sps) = oxideav_h264::sps::Sps::parse(&rbsp)
                    && let Some(vst) = sps.vui.as_ref().and_then(|v| v.video_signal_type.as_ref())
                {
                    if sig.range.is_unspecified() {
                        sig.range = if vst.video_full_range_flag {
                            ColorRange::Full
                        } else {
                            ColorRange::Limited
                        };
                    }
                    if let Some(cd) = &vst.colour_description {
                        if sig.primaries.is_unspecified() && cd.colour_primaries != 0 && cd.colour_primaries != 2 {
                            sig.primaries = ColorPrimaries(cd.colour_primaries);
                        }
                        if sig.transfer.is_unspecified() && cd.transfer_characteristics != 0 && cd.transfer_characteristics != 2 {
                            sig.transfer = TransferCharacteristics(cd.transfer_characteristics);
                        }
                        if sig.matrix.is_unspecified() && cd.matrix_coefficients != 0 && cd.matrix_coefficients != 2 {
                            sig.matrix = MatrixCoefficients(cd.matrix_coefficients);
                        }
                    }
                }
            }
        }
        "h265" | "hevc" => {
            let mut sps_nal: Option<&[u8]> = None;
            if extra.len() >= 23 && extra[0] == 1 {
                let num_arrays = extra[22] as usize;
                let mut pos = 23usize;
                'outer: for _ in 0..num_arrays {
                    if pos + 3 > extra.len() {
                        break;
                    }
                    let nal_type = extra[pos] & 0x3F;
                    let count = u16::from_be_bytes([extra[pos + 1], extra[pos + 2]]) as usize;
                    pos += 3;
                    for _ in 0..count {
                        if pos + 2 > extra.len() {
                            break 'outer;
                        }
                        let nlen = u16::from_be_bytes([extra[pos], extra[pos + 1]]) as usize;
                        pos += 2;
                        if pos + nlen > extra.len() {
                            break 'outer;
                        }
                        if nal_type == 33 && nlen >= 3 && sps_nal.is_none() {
                            sps_nal = Some(&extra[pos..pos + nlen]);
                        }
                        pos += nlen;
                    }
                }
            }
            if sps_nal.is_none() {
                for src in [Some(extra.as_slice()), first_keyframe].into_iter().flatten() {
                    for nal in split_annexb_nals(src) {
                        if nal.len() >= 3 && ((nal[0] >> 1) & 0x3F) == 33 {
                            sps_nal = Some(nal);
                            break;
                        }
                    }
                    if sps_nal.is_some() {
                        break;
                    }
                }
            }
            if let Some(nal) = sps_nal {
                let rbsp = unescape_rbsp_prefix(&nal[2..], 512);
                if let Ok(sps) = oxideav_h265::sps::SeqParameterSet::parse(&rbsp)
                    && let Some(vst) = sps.vui_parameters.as_ref().and_then(|v| v.video_signal_type.as_ref())
                {
                    if sig.range.is_unspecified() {
                        sig.range = if vst.video_full_range_flag {
                            ColorRange::Full
                        } else {
                            ColorRange::Limited
                        };
                    }
                    if let Some(cd) = &vst.colour_description {
                        if sig.primaries.is_unspecified() && cd.colour_primaries != 0 && cd.colour_primaries != 2 {
                            sig.primaries = ColorPrimaries(cd.colour_primaries);
                        }
                        if sig.transfer.is_unspecified() && cd.transfer_characteristics != 0 && cd.transfer_characteristics != 2 {
                            sig.transfer = TransferCharacteristics(cd.transfer_characteristics);
                        }
                        if sig.matrix.is_unspecified() && cd.matrix_coeffs != 0 && cd.matrix_coeffs != 2 {
                            sig.matrix = MatrixCoefficients(cd.matrix_coeffs);
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

pub(crate) fn resolve_video_color(
    params: &CodecParameters,
    first_keyframe: Option<&[u8]>,
    frame_sig: Option<ColorSignal>,
    fmt: Option<PixelFormat>,
) -> ResolvedVideoColor {
    let mut sig = params.color_signal;
    if let Some(fs) = frame_sig {
        if !fs.primaries.is_unspecified() {
            sig.primaries = fs.primaries;
        }
        if !fs.transfer.is_unspecified() {
            sig.transfer = fs.transfer;
        }
        if !fs.matrix.is_unspecified() {
            sig.matrix = fs.matrix;
        }
        if !fs.range.is_unspecified() {
            sig.range = fs.range;
        }
    }
    if sig.primaries.is_unspecified()
        || sig.transfer.is_unspecified()
        || sig.matrix.is_unspecified()
        || sig.range.is_unspecified()
    {
        fill_color_from_sps(params, first_keyframe, &mut sig);
    }
    let pix = fmt.or(params.pixel_format);
    let is_yuvj = matches!(
        pix,
        Some(PixelFormat::YuvJ420P | PixelFormat::YuvJ422P | PixelFormat::YuvJ444P)
    );
    let explicit_range = is_yuvj || !sig.range.is_unspecified();
    let full_range = is_yuvj
        || sig.range == ColorRange::Full
        || (sig.range.is_unspecified() && params.resolved_color_range() == ColorRange::Full);
    let w = params.width.unwrap_or(0);
    let h = params.height.unwrap_or(0);
    let is_sd = w > 0 && h > 0 && w < 1280 && h <= 576;
    let matrix_id = if matches!(
        sig.matrix,
        MatrixCoefficients::BT2020_NCL | MatrixCoefficients::BT2020_CL
    ) || (sig.matrix.is_unspecified() && sig.primaries == ColorPrimaries::BT2020)
    {
        2u8
    } else if matches!(
        sig.matrix,
        MatrixCoefficients::BT470_SYSTEM_BG
            | MatrixCoefficients::BT601_525
            | MatrixCoefficients::SMPTE_ST240
            | MatrixCoefficients::FCC
    ) || (sig.matrix.is_unspecified()
        && (matches!(
            sig.primaries,
            ColorPrimaries::BT470_SYSTEM_BG
                | ColorPrimaries::BT601_525
                | ColorPrimaries::SMPTE_ST240
                | ColorPrimaries::BT470_SYSTEM_M
        ) || (sig.primaries.is_unspecified() && is_sd)))
    {
        1u8
    } else {
        0u8
    };
    let wide_gamut = matches!(
        sig.primaries,
        ColorPrimaries::BT2020 | ColorPrimaries::SMPTE_EG432
    );
    ResolvedVideoColor {
        primaries: sig.primaries,
        transfer: sig.transfer,
        matrix: sig.matrix,
        full_range,
        explicit_range,
        matrix_id,
        wide_gamut,
    }
}
