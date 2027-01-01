use crate::audio::apply_audio_fade_in;
use crate::hdr::{build_dovi_record, extract_hdr_and_dovi_boxes, hex_encode};
use crate::mkv::parse_mkv_segment_data_offset;
use crate::mse::{DoviSignal, MseContainer, build_fmp4_init, ebml_bytes};
use crate::nal::iter_framed_nals;
use crate::subtitles::compute_sub_backfill_range_len;
use oxideav_core::{ColorPrimaries, ColorRange, MatrixCoefficients, SampleFormat, TransferCharacteristics};

use super::*;

fn make_params(
    primaries: ColorPrimaries,
    transfer: TransferCharacteristics,
    matrix: MatrixCoefficients,
    range: ColorRange,
) -> CodecParameters {
    let mut p = CodecParameters::video("hevc".into());
    p.width = Some(1920);
    p.height = Some(1080);
    p.color_signal.primaries = primaries;
    p.color_signal.transfer = transfer;
    p.color_signal.matrix = matrix;
    p.color_signal.range = range;
    p
}

#[test]
fn webcodecs_color_space_emits_only_exact_mappings() {
    let bt709 = resolve_video_color(
        &make_params(
            ColorPrimaries::BT709,
            TransferCharacteristics::BT709,
            MatrixCoefficients::BT709,
            ColorRange::Limited,
        ),
        None,
        None,
        None,
    );
    assert_eq!(
        bt709.to_webcodecs_color_space().as_deref(),
        Some(r#"{"primaries":"bt709","transfer":"bt709","matrix":"bt709","fullRange":false}"#)
    );

    let p3 = resolve_video_color(
        &make_params(
            ColorPrimaries::SMPTE_EG432,
            TransferCharacteristics::SMPTE_ST2084,
            MatrixCoefficients::BT2020_NCL,
            ColorRange::Limited,
        ),
        None,
        None,
        None,
    );
    assert!(p3.wide_gamut);
    assert_eq!(
        p3.to_webcodecs_color_space().as_deref(),
        Some(r#"{"primaries":"smpte432","transfer":"pq","matrix":"bt2020-ncl","fullRange":false}"#)
    );

    for bad in [
        make_params(
            ColorPrimaries::BT2020,
            TransferCharacteristics::SMPTE_ST2084,
            MatrixCoefficients::BT2020_CL,
            ColorRange::Limited,
        ),
        make_params(
            ColorPrimaries(11), // DCI-P3 theater white point != Display-P3 (12)
            TransferCharacteristics::BT709,
            MatrixCoefficients::BT709,
            ColorRange::Limited,
        ),
        make_params(
            ColorPrimaries::SMPTE_ST240,
            TransferCharacteristics::SMPTE_ST240,
            MatrixCoefficients::SMPTE_ST240,
            ColorRange::Limited,
        ),
        make_params(
            ColorPrimaries::BT601_525,
            TransferCharacteristics::BT601,
            MatrixCoefficients::FCC,
            ColorRange::Limited,
        ),
    ] {
        let resolved = resolve_video_color(&bad, None, None, None);
        assert_eq!(resolved.to_webcodecs_color_space(), None);
    }
    let dci_p3 = resolve_video_color(
        &make_params(
            ColorPrimaries(11),
            TransferCharacteristics::BT709,
            MatrixCoefficients::BT709,
            ColorRange::Limited,
        ),
        None,
        None,
        None,
    );
    assert!(!dci_p3.wide_gamut);
    let mut dci_manifest = String::new();
    dci_p3.write_manifest_json(&mut dci_manifest);
    assert!(dci_manifest.contains(r#""primaries":"other""#));
    // Untagged streams must not invent nclx tags, and partially tagged streams keep H.273 2 (Unspecified).
    let untagged = resolve_video_color(
        &make_params(
            ColorPrimaries::UNSPECIFIED,
            TransferCharacteristics::UNSPECIFIED,
            MatrixCoefficients::UNSPECIFIED,
            ColorRange::Unspecified,
        ),
        None,
        None,
        None,
    );
    assert_eq!(untagged.exact_nclx(), None);
    let partial = resolve_video_color(
        &make_params(
            ColorPrimaries::BT2020,
            TransferCharacteristics::SMPTE_ST2084,
            MatrixCoefficients::UNSPECIFIED,
            ColorRange::Unspecified,
        ),
        None,
        None,
        None,
    );
    assert_eq!(partial.exact_nclx(), Some((9, 16, 2, false)));
    let mut cfg = MseVideoConfig {
        kind: VideoCodecKind::H264,
        width: 1920,
        height: 1080,
        framing: NalFraming::LengthPrefixed(4),
        container: MseContainer::Fmp4,
        config_box_fourcc: *b"avcC",
        sample_entry_fourcc: *b"avc1",
        config_payload: vec![1, 0x64, 0x00, 0x28, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x28, 0x01, 0x00, 0x04, 0x68, 0xee, 0x3c, 0x80],
        codec_string: "avc1.640028".to_string(),
        frame_ticks_90k: 3750,
        colr_nclx: untagged.exact_nclx(),
        mdcv: None,
        clli: None,
        dovi_config: None,
        pasp: None,
    };
    let init_untagged = build_fmp4_init(&cfg);
    assert!(!init_untagged.windows(4).any(|w| w == b"colr"), "untagged stream must omit colr box");
    assert!(!init_untagged.windows(4).any(|w| w == b"mdcv"), "untagged stream must omit mdcv box");
    assert!(!init_untagged.windows(4).any(|w| w == b"clli"), "untagged stream must omit clli box");
    cfg.colr_nclx = partial.exact_nclx();
    cfg.mdcv = Some([0x33; 24]);
    cfg.clli = Some([0x03, 0xE8, 0x01, 0x90]); // MaxCLL=1000, MaxFALL=400
    cfg.dovi_config = Some(DoviSignal::Record(*b"dvvC", build_dovi_record(8, 6, true, false, true, 1)));
    cfg.pasp = Some((4, 3));
    let init_tagged = build_fmp4_init(&cfg);
    assert!(init_tagged.windows(15).any(|w| w == b"colrnclx\x00\x09\x00\x10\x00\x02\x00"), "tagged stream writes exact colr/nclx box with 2 for unspecified");
    assert!(init_tagged.windows(8).any(|w| w == b"\x00\x00\x00\x20mdcv"), "HDR stream writes 32-byte mdcv box");
    assert!(init_tagged.windows(12).any(|w| w == b"\x00\x00\x00\x0cclli\x03\xe8\x01\x90"), "HDR stream writes 12-byte clli box with MaxCLL=1000 MaxFALL=400");
    assert!(init_tagged.windows(8).any(|w| w == b"\x00\x00\x00\x20dvvC"), "Dolby Vision P8 stream writes 32-byte dvvC box");
    assert!(init_tagged.windows(16).any(|w| w == b"\x00\x00\x00\x10pasp\x00\x00\x00\x04\x00\x00\x00\x03"), "anamorphic stream writes 16-byte pasp box");
}

#[test]
fn profile5_hevc_goes_to_mse_as_plain_hvc1_with_the_carrier_tag() {
    let mut params = CodecParameters::video("hevc".into());
    params.width = Some(3840);
    params.height = Some(2160);
    params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&build_dovi_record(5, 6, true, false, true, 0)));
    let mut colr_nclx = Some((9, 16, 9, false));
    let (_, _, dovi_config) =
        extract_hdr_and_dovi_boxes(&params, None, NalFraming::LengthPrefixed(4), &[], &mut colr_nclx, false);
    assert_eq!(dovi_config, Some(DoviSignal::P5Shader));
    assert_eq!(colr_nclx, Some((1, 13, 6, true)));

    let cfg = MseVideoConfig {
        kind: VideoCodecKind::Hevc,
        width: 3840,
        height: 2160,
        framing: NalFraming::LengthPrefixed(4),
        container: MseContainer::Fmp4,
        config_box_fourcc: *b"hvcC",
        sample_entry_fourcc: *b"hvc1",
        config_payload: vec![1u8; 23],
        codec_string: "hvc1.2.4.L153.B0".to_string(),
        frame_ticks_90k: 3750,
        colr_nclx,
        mdcv: None,
        clli: None,
        dovi_config,
        pasp: None,
    };
    let init = build_fmp4_init(&cfg);
    assert!(!init.windows(4).any(|w| w == b"dvcC" || w == b"dvvC"), "profile 5 init must not carry a Dolby Vision record");
    assert!(init.windows(15).any(|w| w == b"colrnclx\x00\x01\x00\x0d\x00\x06\x80"), "profile 5 init tags the carrier BT.601 full range");
}

#[test]
fn profile5_hevc_keeps_dvcc_and_pq_tag_for_a_browser_that_decodes_profile_5() {
    let record = build_dovi_record(5, 6, true, false, true, 0);
    let mut params = CodecParameters::video("hevc".into());
    params.width = Some(3840);
    params.height = Some(2160);
    params.options.insert(OPT_CONTAINER_DOVI, hex_encode(&record));
    let mut colr_nclx = None;
    let (_, _, dovi_config) =
        extract_hdr_and_dovi_boxes(&params, None, NalFraming::LengthPrefixed(4), &[], &mut colr_nclx, true);
    assert_eq!(dovi_config, Some(DoviSignal::Record(*b"dvcC", record)));
    assert_eq!(colr_nclx, Some((9, 16, 9, false)), "profile 5 keeps the PQ BT.2020 tag");

    let cfg = MseVideoConfig {
        kind: VideoCodecKind::Hevc,
        width: 3840,
        height: 2160,
        framing: NalFraming::LengthPrefixed(4),
        container: MseContainer::Fmp4,
        config_box_fourcc: *b"hvcC",
        sample_entry_fourcc: *b"hvc1",
        config_payload: vec![1u8; 23],
        codec_string: "hvc1.2.4.L153.B0".to_string(),
        frame_ticks_90k: 3750,
        colr_nclx,
        mdcv: None,
        clli: None,
        dovi_config,
        pasp: None,
    };
    assert!(!cfg.is_dovi_p5(), "no shader parameters for a native profile 5 decoder");
    let init = build_fmp4_init(&cfg);
    assert!(init.windows(8).any(|w| w == b"\x00\x00\x00\x20dvcC"), "profile 5 init carries the 32-byte dvcC box");
    assert!(init.windows(15).any(|w| w == b"colrnclx\x00\x09\x00\x10\x00\x09\x00"), "profile 5 init tags PQ BT.2020");
}

#[test]
fn probe_mse_video_extracts_sei_and_mkv_ebml_hdr_and_dovi_boxes() {
    let mut sei_nal = vec![39 << 1, 1];
    sei_nal.push(137);
    sei_nal.push(24);
    sei_nal.extend_from_slice(&[0x44; 24]);
    sei_nal.push(144);
    sei_nal.push(4);
    sei_nal.extend_from_slice(&[0x04, 0xB0, 0x01, 0x5E]);
    sei_nal.push(0x80);

    let mut keyframe = Vec::with_capacity(4 + sei_nal.len());
    keyframe.extend_from_slice(&(sei_nal.len() as u32).to_be_bytes());
    keyframe.extend_from_slice(&sei_nal);

    let mut params = CodecParameters::video("hevc".into());
    params.width = Some(3840);
    params.height = Some(2160);
    params.options.insert(
        OPT_CONTAINER_DOVI,
        hex_encode(&build_dovi_record(7, 6, true, true, true, 1)),
    );

    let mut colr_nclx = None;
    let (mdcv, clli, dovi_signal) = extract_hdr_and_dovi_boxes(
        &params,
        Some(&keyframe),
        NalFraming::LengthPrefixed(4),
        &[],
        &mut colr_nclx,
        false,
    );
    assert_eq!(mdcv, Some([0x44; 24]));
    assert_eq!(clli, Some([0x04, 0xB0, 0x01, 0x5E]));
    let dovi_config = match &dovi_signal {
        Some(DoviSignal::Record(fourcc, record)) => Some((*fourcc, *record)),
        _ => None,
    };
    assert_eq!(
        dovi_config,
        Some((*b"dvvC", build_dovi_record(8, 6, true, false, true, 1)))
    );
    assert_eq!(colr_nclx, Some((9, 16, 9, false)));

    let cfg = MseVideoConfig {
        kind: VideoCodecKind::Hevc,
        width: 3840,
        height: 2160,
        framing: NalFraming::LengthPrefixed(4),
        container: MseContainer::Fmp4,
        config_box_fourcc: *b"hvcC",
        sample_entry_fourcc: *b"hvc1",
        config_payload: vec![1u8; 23],
        codec_string: "hvc1.2.4.L153.B0".to_string(),
        frame_ticks_90k: 3750,
        colr_nclx,
        mdcv,
        clli,
        dovi_config: dovi_signal,
        pasp: None,
    };
    let init = build_fmp4_init(&cfg);
    assert!(init.windows(32).any(|w| &w[0..8] == b"\x00\x00\x00\x20mdcv" && &w[8..32] == &[0x44; 24]));
    assert!(init.windows(12).any(|w| w == b"\x00\x00\x00\x0cclli\x04\xb0\x01\x5e"));
    assert!(init.windows(8).any(|w| w == b"\x00\x00\x00\x20dvvC"));

    let p7_rpu = dovi_rpu::ParsedRpu {
        profile: 7,
        el_type: Some(dovi_rpu::DoviElType::Fel),
        header: dovi_rpu::RpuHeader {
            rpu_type: 2,
            rpu_format: 18,
            vdr_rpu_profile: 1,
            vdr_rpu_level: 0,
            vdr_seq_info_present_flag: true,
            chroma_resampling_explicit_filter_flag: false,
            chroma_filter_idc: 0,
            coefficient_data_type: 0,
            coefficient_log2_denom: 23,
            coef_len: 23,
            vdr_rpu_normalized_idc: 1,
            bl_video_full_range_flag: false,
            bl_bit_depth_minus8: 2,
            el_bit_depth_minus8: 2,
            ext_mapping_idc: 0,
            vdr_bit_depth_minus8: 4,
            spatial_resampling_filter_flag: false,
            reserved_zero_3bits: 0,
            el_spatial_resampling_filter_flag: true,
            disable_residual_flag: false,
            vdr_dm_metadata_present_flag: true,
            use_prev_vdr_rpu_flag: false,
            prev_vdr_rpu_id: 0,
        },
        mapping: Some(dovi_rpu::RpuMapping {
            vdr_rpu_id: 0,
            mapping_color_space: 0,
            mapping_chroma_format_idc: 0,
            num_x_partitions_minus1: 0,
            num_y_partitions_minus1: 0,
            curves: [
                dovi_rpu::ComponentCurve::identity_p81(),
                dovi_rpu::ComponentCurve::identity_p81(),
                dovi_rpu::ComponentCurve::identity_p81(),
            ],
            nlq_pred_pivots: Some([0, 1023]),
            nlq: Some(dovi_rpu::RpuNlq {
                nlq_offset: [512, 512, 512],
                vdr_in_max_int: [1, 1, 1],
                vdr_in_max_frac: [0, 0, 0],
                dz_slope_int: [0, 0, 0],
                dz_slope_frac: [1 << 21, 1 << 21, 1 << 21],
                dz_threshold_int: [0, 0, 0],
                dz_threshold_frac: [0, 0, 0],
            }),
        }),
        dm_data: Some(dovi_rpu::VdrDmPayload {
            compressed: false,
            affected_dm_metadata_id: 0,
            current_dm_metadata_id: 0,
            scene_refresh_flag: 1,
            ycc_to_rgb_coef: [9574, 0, 13802, 9574, -1540, -5348, 9574, 17610, 0],
            ycc_to_rgb_offset: [16_777_216, 134_217_728, 134_217_728],
            rgb_to_lms_coef: [7222, 8771, 390, 2654, 12430, 1300, 0, 422, 15962],
            signal_eotf: 65535,
            signal_eotf_param0: 0,
            signal_eotf_param1: 0,
            signal_eotf_param2: 0,
            signal_bit_depth: 12,
            signal_color_space: 0,
            signal_chroma_format: 0,
            signal_full_range_flag: 1,
            source_min_pq: 62,
            source_max_pq: 3079,
            source_diagonal: 42,
            cmv29_blocks: vec![dovi_rpu::ExtBlockRaw {
                length_bytes: 5,
                level: 1,
                payload_bytes: vec![0x00, 0x3E, 0x0C, 0x07, 0x04],
            }],
            cmv40_blocks: Some(vec![dovi_rpu::ExtBlockRaw {
                length_bytes: 10,
                level: 8,
                payload_bytes: vec![0, 0x08, 0x00, 0x08, 0x00, 0x08, 0x00, 0, 0, 0],
            }]),
            trailing_bits: Vec::new(),
        }),
        crc32: 0,
    };
    let p7_rpu_nal = p7_rpu.encode_hevc_unspec62_nal();
    let bl_nal = [0x26u8, 0x01, 0xAF, 0x12, 0x34];
    let el_nal = [0x7Eu8, 0x01, 0x26, 0x09, 0xDE, 0xAD];
    let mut stdl_pkt = Vec::new();
    for nal in [bl_nal.as_slice(), el_nal.as_slice(), p7_rpu_nal.as_slice()] {
        stdl_pkt.extend_from_slice(&(nal.len() as u32).to_be_bytes());
        stdl_pkt.extend_from_slice(nal);
    }
    let emitted = to_fmp4_sample_bytes(stdl_pkt, NalFraming::LengthPrefixed(4), VideoCodecKind::Hevc);
    let emitted_nals: Vec<_> = iter_framed_nals(&emitted, NalFraming::LengthPrefixed(4)).collect();
    assert_eq!(emitted_nals.len(), 2, "EL (63) stripped while BL (19) and RPU (62) remain");
    assert_eq!(emitted_nals[0], bl_nal.as_slice());
    assert_eq!((emitted_nals[1][0] >> 1) & 0x3F, 62);
    let emitted_rpu = dovi_rpu::parse_rpu_rbsp(&dovi_rpu::unescape_rbsp(&emitted_nals[1][2..]))
        .expect("valid CRC-verified Profile 8.1 RPU in emitted fMP4 sample");
    assert_eq!(emitted_rpu.profile, 8);
    assert!(emitted_rpu.header.disable_residual_flag);
    assert!(!emitted_rpu.header.el_spatial_resampling_filter_flag);
}

#[test]
fn audio_soft_knee_limiter_nonfinite_guard_and_fade_in() {
    for x in [-0.95f32, -0.5, 0.0, 0.25, 0.95] {
        assert_eq!(ffi::soft_limit_f32(x), x);
    }
    // C1 continuity across the knee (slope == 1.0 at 0.95+).
    let eps = 1e-4f32;
    let y_knee = ffi::soft_limit_f32(0.95);
    let y_plus = ffi::soft_limit_f32(0.95 + eps);
    let slope = (y_plus - y_knee) / eps;
    assert!((slope - 1.0).abs() < 0.01, "expected C1 slope ~1.0 at knee, got {slope}");
    let y1 = ffi::soft_limit_f32(1.0);
    assert!((y1 - 0.975).abs() < 1e-6, "expected 0.975 at 1.0, got {y1}");
    assert_eq!(ffi::soft_limit_f32(-1.0), -y1);
    let y_hot = ffi::soft_limit_f32(4.0);
    assert!(y_hot > 0.99 && y_hot < 1.0, "expected (0.99, 1.0), got {y_hot}");
    assert!(ffi::soft_limit_f32(f32::MAX) <= 1.0);
    assert_eq!(ffi::soft_limit_f32(f32::NAN), 0.0);
    assert_eq!(ffi::soft_limit_f32(f32::INFINITY), 0.0);
    assert_eq!(ffi::soft_limit_f32(f32::NEG_INFINITY), 0.0);

    let mixer = StereoMix::new(ChannelLayout::from_count(2));
    let l_samples = [0.5f32, 1.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY, -2.0];
    let r_samples = [-0.5f32, -1.0, f32::INFINITY, f32::NAN, 3.0, 0.95];
    let mut p0 = Vec::with_capacity(l_samples.len() * 4);
    let mut p1 = Vec::with_capacity(r_samples.len() * 4);
    for s in l_samples {
        p0.extend_from_slice(&s.to_le_bytes());
    }
    for s in r_samples {
        p1.extend_from_slice(&s.to_le_bytes());
    }
    let af = oxideav_core::AudioFrame {
        data: vec![p0, p1],
        samples: l_samples.len() as u32,
        pts: Some(0),
    };
    let mut out_l = Vec::new();
    let mut out_r = Vec::new();
    assert_eq!(mixer.append_frame_planar(&af, SampleFormat::F32P, &mut out_l, &mut out_r), 6);
    assert_eq!(out_l[0], 0.5);
    assert!((out_l[1] - 0.975).abs() < 1e-6);
    assert_eq!(out_l[2], 0.0);
    assert_eq!(out_l[3], 0.0);
    assert_eq!(out_l[4], 0.0);
    assert!(out_l[5] < -0.99 && out_l[5] > -1.0);
    assert_eq!(out_r[2], 0.0);
    assert_eq!(out_r[3], 0.0);
    assert_eq!(out_r[5], 0.95);

    let mut fade_l = vec![0.8f32; 512];
    let mut fade_r = vec![-0.8f32; 512];
    apply_audio_fade_in(&mut fade_l, &mut fade_r, 48_000);
    assert!(fade_l[0].abs() < 0.02, "first faded sample must start near zero: {}", fade_l[0]);
    assert!(fade_r[0].abs() < 0.02);
    assert!(fade_l[96] > 0.35 && fade_l[96] < 0.45, "midpoint around half gain: {}", fade_l[96]);
    assert_eq!(fade_l[192], 0.8, "samples after 4 ms ramp are untouched");
    assert_eq!(fade_r[192], -0.8);
}

#[test]
fn parse_mkv_segment_data_offset_handles_known_unknown_and_intervening_void() {
    let mut ebml_body = Vec::new();
    ebml_bytes(&mut ebml_body, 0x4282, b"matroska");
    let mut hdr = Vec::new();
    ebml_bytes(&mut hdr, 0x1A45_DFA3, &ebml_body);
    let seg_start = hdr.len();
    hdr.extend_from_slice(&0x1853_8067u32.to_be_bytes());
    hdr.extend_from_slice(&[0x01, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00]); // 8-byte known size
    let expected = hdr.len() as u64;
    assert_eq!(parse_mkv_segment_data_offset(&hdr), Some(expected));

    let mut unknown = hdr[..seg_start].to_vec();
    unknown.extend_from_slice(&0x1853_8067u32.to_be_bytes());
    unknown.extend_from_slice(&[0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
    assert_eq!(parse_mkv_segment_data_offset(&unknown), Some(expected));

    let mut with_void = hdr[..seg_start].to_vec();
    ebml_bytes(&mut with_void, 0xEC, &[0u8; 10]);
    with_void.extend_from_slice(&0x1853_8067u32.to_be_bytes());
    with_void.push(0xFF); // 1-byte unknown size
    assert_eq!(parse_mkv_segment_data_offset(&with_void), Some(with_void.len() as u64));

    assert_eq!(parse_mkv_segment_data_offset(b"ftypisom"), None);
    assert_eq!(parse_mkv_segment_data_offset(&hdr[..seg_start + 4]), None);
}

#[test]
fn mse_seq_zero_emits_two_frames_with_monotonic_dts_and_pts_across_b_pyramids() {
    let mk = |pts_frame: i64, sync: bool| GopPacket {
        pts_90k: pts_frame * 3750,
        sync,
        data_4byte: vec![0, 0, 0, 2, 0x26, 0x01],
    };

    let (min0, la0) = mse_segment_window(0, 0);
    assert_eq!((min0, la0), (2, 2));
    let ippp: Vec<GopPacket> = (0..4).map(|i| mk(i, i == 0)).collect();
    let cut0 = find_mse_cut(&ippp, min0, la0).expect("4 I-P frames must emit 2-frame Seg 0");
    assert_eq!(cut0, 2);
    let mut clock = MseClock::default();
    let (_seg0, s0, e0) = build_fmp4_segment(1, &ippp[..cut0], &ippp[cut0..], 3750, &mut clock).unwrap();
    assert!((s0 - 0.0).abs() < 1e-6);
    assert!((e0 - (2.0 * 3750.0 / 90_000.0)).abs() < 1e-6, "exact 2-frame duration");
    assert_eq!(clock.pts, 2 * 3750);

    let (min_b2, la_b2) = mse_segment_window(0, 2);
    assert_eq!((min_b2, la_b2), (2, 2));
    let b2_order = [0, 3, 1, 2, 6, 4, 5, 9, 7, 8];
    let mut gop = Vec::new();
    let mut cut_at = None;
    for (idx, &p) in b2_order.iter().enumerate() {
        gop.push(mk(p, idx == 0));
        if let Some(k) = find_mse_cut(&gop, min_b2, la_b2) {
            cut_at = Some((idx + 1, k));
            break;
        }
    }
    assert_eq!(cut_at, Some((6, 4)), "I-B-B-P cuts at k=4 after 6 frames (vs 8 previously)");
    let mut clock2 = MseClock::default();
    let (_seg0, s0, e0) = build_fmp4_segment(1, &gop[..4], &gop[4..], 3750, &mut clock2).unwrap();
    assert_eq!(s0, 0.0);
    assert_eq!(clock2.pts, 4 * 3750, "exact next mini-GOP PTS 4");
    assert!((e0 - (4.0 * 3750.0 / 90_000.0)).abs() < 1e-6);

    let (min_b3, la_b3) = mse_segment_window(0, 3);
    assert_eq!((min_b3, la_b3), (2, 3));
    let b3_order = [0, 4, 2, 1, 3, 8, 6, 5, 7];
    let mut gop3 = Vec::new();
    let mut cut3 = None;
    for (idx, &p) in b3_order.iter().enumerate() {
        gop3.push(mk(p, idx == 0));
        if let Some(k) = find_mse_cut(&gop3, min_b3, la_b3) {
            cut3 = Some((idx + 1, k));
            break;
        }
    }
    assert_eq!(cut3, Some((8, 5)));
    let mut clock3 = MseClock::default();
    let (_s, _st, end3) = build_fmp4_segment(1, &gop3[..5], &gop3[5..], 3750, &mut clock3).unwrap();
    assert_eq!(clock3.pts, 5 * 3750, "exact next mini-GOP PTS 5");
    assert!((end3 - (5.0 * 3750.0 / 90_000.0)).abs() < 1e-6);
}

#[test]
fn mse_segment_window_ramps_smoothly_and_contiguous_prefix_cuts_at_mini_gop() {
    let mut prev_emit = 0usize;
    for seq in 0..=10 {
        let (min_emit, la) = mse_segment_window(seq, 3);
        assert!(min_emit >= prev_emit, "min_emit should be monotonic at seq={seq}");
        assert!(min_emit <= 12, "steady-state min_emit capped at 12 frames (got {min_emit} at seq={seq})");
        assert!(min_emit + la <= 18, "window size capped at 18 frames (got {} at seq={seq})", min_emit + la);
        prev_emit = min_emit;
    }
    assert_eq!(mse_segment_window(4, 3), (6, 4), "seq 4 bridges smoothly at (6, 4) instead of (16, 8)");

    let mk = |pts_frame: i64| GopPacket {
        pts_90k: pts_frame * 3750,
        sync: pts_frame == 0,
        data_4byte: vec![0, 0, 0, 2, 0x26, 0x01],
    };
    let b3_partial: Vec<GopPacket> = [0, 4, 2, 1].into_iter().map(mk).collect();
    assert!(!is_contiguous_pts_prefix(&b3_partial, 0, 3750), "missing frame 3 must NOT cut early");
    let b3_complete: Vec<GopPacket> = [0, 4, 2, 1, 3].into_iter().map(mk).collect();
    assert!(is_contiguous_pts_prefix(&b3_complete, 0, 3750), "gap-free 5-frame mini-GOP cuts at frame 5");
}

#[test]
fn build_fmp4_segment_into_reserves_exact_without_2x_overshoot() {
    let seed = Vec::with_capacity(3_100_000);
    let pkt = GopPacket {
        pts_90k: 0,
        sync: true,
        data_4byte: vec![0xAB; 4_500_000],
    };
    let mut clock = MseClock::default();
    let (seg, _s, _e) = build_fmp4_segment_into(1, &[pkt], &[], 3750, &mut clock, seed).unwrap();
    assert_eq!(seg.capacity(), seg.len(), "reserve_exact must avoid 2x capacity overshoot");
    assert!(seg.capacity() < 5_000_000, "capacity must stay tight around 4.5 MiB, got {}", seg.capacity());
}

#[test]
fn compute_sub_backfill_range_len_bounds_evicted_cluster_span() {
    assert_eq!(
        compute_sub_backfill_range_len(100_000_000, 110_485_760, 50_000_000_000, 8_000_000.0),
        10_485_760
    );
    assert_eq!(
        compute_sub_backfill_range_len(100_000_000, 140_000_000, 50_000_000_000, 10_000_000.0),
        16 * 1024 * 1024
    );
    assert_eq!(
        compute_sub_backfill_range_len(100_000_000, 100_500_000, 50_000_000_000, 2_000_000.0),
        2 * 1024 * 1024
    );
    assert_eq!(
        compute_sub_backfill_range_len(49_999_000_000, -1, 50_000_000_000, 8_000_000.0),
        1_000_000
    );
}

#[test]
fn effective_mse_min_emit_caps_steady_4k_segments_by_byte_budget() {
    let mk_pkt = |pts: i64, size: usize| GopPacket {
        pts_90k: pts,
        sync: pts == 0,
        data_4byte: vec![0x55; size],
    };
    let small_gop: Vec<GopPacket> = (0..12).map(|i| mk_pkt(i * 3750, 64 * 1024)).collect();
    assert_eq!(effective_mse_min_emit(10, 12, &small_gop), 12);

    let heavy_gop: Vec<GopPacket> = (0..6).map(|i| mk_pkt(i * 3750, 300 * 1024)).collect();
    assert_eq!(effective_mse_min_emit(10, 12, &heavy_gop), 4);

    assert_eq!(effective_mse_min_emit(2, 4, &heavy_gop), 4);
}

#[test]
fn stale_hidden_replay_prefix_skips_only_expired_preclock_gops() {
    let tb = TimeBase::new(1, 1000);
    let mk = |ms: i64, key: bool| {
        let mut p = Packet::new(0, tb, vec![0x00, 0x01]);
        p.pts = Some(ms);
        p.flags.keyframe = key;
        p
    };
    let pkts: VecDeque<Packet> = VecDeque::from([
        mk(600_000, true),
        mk(600_500, false),
        mk(601_000, true),
        mk(601_500, false),
        mk(602_000, true),
    ]);
    assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 600.4), 0);
    assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 601.1), 2);
    assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 602.05), 4);
    assert_eq!(WebSession::stale_hidden_replay_prefix(&pkts, tb, 600.05), 0);
}

#[test]
fn stash_sw_gop_retains_more_than_12_short_gops_without_evicting_active() {
    let tb = TimeBase::new(1, 1000);
    let mk = |ms: i64, key: bool, len: usize| {
        let mut p = Packet::new(0, tb, vec![0x11; len]);
        p.pts = Some(ms);
        p.flags.keyframe = key;
        p
    };
    let mut gops = VecDeque::new();
    let mut bytes = 0usize;
    for g in 0..22 {
        let base = 39_900 + g * 300;
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(base, true, 120_000), Some(tb), 40.05, true);
        for f in 1..7 {
            WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(base + f * 42, false, 60_000), Some(tb), 40.05, true);
        }
    }
    assert_eq!(gops.len(), 22, "all 22 short GOPs across 6.5s lookahead stay retained");
    assert_eq!(gops.front().and_then(|g| g.first()).and_then(|p| p.pts), Some(39_900));
}

#[test]
fn stash_sw_gop_visible_to_hidden_keeps_active_gop_tail_and_never_clears_on_cap() {
    let tb = TimeBase::new(1, 1000);
    let mk = |ms: i64, key: bool, len: usize| {
        let mut p = Packet::new(0, tb, vec![0x22; len]);
        p.pts = Some(ms);
        p.flags.keyframe = key;
        p
    };
    let mut gops = VecDeque::new();
    let mut bytes = 0usize;
    WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180, true, 100_000), Some(tb), 19.0, false);
    for f in 1..4 {
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180 + f * 42, false, 50_000), Some(tb), 19.0, false);
    }
    assert_eq!(gops.len(), 1);
    assert_eq!(gops[0].len(), 4);

    for f in 4..8 {
        WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_180 + f * 42, false, 50_000), Some(tb), 19.0, true);
    }
    WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_770, true, 100_000), Some(tb), 19.0, true);
    assert_eq!(gops.len(), 2);
    assert_eq!(gops[0].len(), 8, "mid-GOP hide retains full pre-hide GOP plus hidden tail");
    assert_eq!(gops[1][0].pts, Some(19_770));

    WebSession::stash_sw_gop_packet_inner(&mut gops, &mut bytes, mk(19_812, false, 70 * 1024 * 1024), Some(tb), 19.0, true);
    assert_eq!(gops.len(), 2, "oversized hidden non-keyframe must not clear valid active GOPs");
    assert_eq!(gops[0][0].pts, Some(19_180));
}

#[test]
fn slow_software_decode_drops_disposable_pictures_before_skipping_the_gop() {
    use SwVideoPace::*;
    let pace = |pts: f64, keyframe: bool, disposable: bool, gop_skip_ok: bool| {
        sw_video_pace(10.0, pts, keyframe, gop_skip_ok, None, None, || disposable)
    };
    assert_eq!(pace(9.80, false, true, true), DropDisposable);
    assert_eq!(pace(9.80, false, false, true), Decode);
    assert_eq!(pace(10.05, false, true, true), Decode);
    assert_eq!(pace(8.40, false, false, true), SkipToKeyframe);
    assert_eq!(pace(8.40, true, false, true), Decode);
    assert_eq!(pace(8.40, false, false, false), Decode);
    assert_eq!(pace(8.40, false, true, false), DropDisposable);
}

#[test]
fn leading_pictures_after_a_gop_skip_are_never_shown() {
    use SwVideoPace::*;
    let mut floor = Some(20.0);
    let pace = |pts: f64, disposable: bool, floor: Option<f64>| {
        sw_video_pace(19.9, pts, false, true, None, floor, || disposable)
    };
    assert_eq!(pace(19.958, true, floor), DropDisposable);
    // A reference leading picture must still be decoded (later pictures may list it) ...
    assert_eq!(pace(19.917, false, floor), Decode);
    // ... but it is never shown.
    assert!(!shown_after_resume(&mut floor, 19.917));
    assert_eq!(floor, Some(20.0));
    assert!(shown_after_resume(&mut floor, 20.0));
    assert_eq!(floor, None);
    assert!(shown_after_resume(&mut floor, 20.042));
    assert_eq!(pace(20.042, true, floor), Decode);
}

#[test]
fn mse_cut_waits_for_all_overlapping_presentation_times() {
    let gop = [0, 4, 2, 7, 5, 4, 9, 10].map(|pts_90k| GopPacket {
        pts_90k,
        sync: pts_90k == 0,
        data_4byte: Vec::new(),
    });
    assert_eq!(find_mse_cut(&gop, 2, 2), Some(6));
    assert_eq!(find_mse_cut(&gop, 2, 3), None);
    assert_eq!(find_mse_cut(&gop, 1, 2), Some(1));
}
