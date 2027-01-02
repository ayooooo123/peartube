use super::{cache::*, seek::*};
use crate::mse::{ebml_bytes, ebml_uint};

use super::*;
use std::sync::atomic::AtomicUsize;

fn build_cluster(timecode_ms: u64, track_num: u64, payload: &[u8]) -> Vec<u8> {
    let mut c_body = Vec::new();
    ebml_uint(&mut c_body, 0xE7, timecode_ms); // Cluster Timestamp
    let mut sb = Vec::with_capacity(4 + payload.len());
    sb.push(0x80 | (track_num as u8)); // 1-byte VINT track number
    sb.extend_from_slice(&0i16.to_be_bytes()); // relative timestamp 0
    sb.push(0x80); // keyframe flag
    sb.extend_from_slice(payload);
    ebml_bytes(&mut c_body, 0xA3, &sb); // SimpleBlock
    let mut out = Vec::new();
    ebml_bytes(&mut out, 0x1F43_B675, &c_body); // Cluster
    out
}

/// One block or sample: time in ms, keyframe mark, and synthetic NAL units (type, payload byte).
type HevcUnit = (i64, bool, Vec<(u8, u8)>);

/// A Matroska file with one HEVC track and one cluster, one `SimpleBlock` per unit.
fn build_hevc_mkv(units: &[HevcUnit]) -> Vec<u8> {
    let mut ebml = Vec::new();
    ebml_uint(&mut ebml, 0x4286, 1); // EBMLVersion
    ebml_uint(&mut ebml, 0x42F7, 1); // EBMLReadVersion
    ebml_uint(&mut ebml, 0x42F2, 4); // EBMLMaxIDLength
    ebml_uint(&mut ebml, 0x42F3, 8); // EBMLMaxSizeLength
    ebml_bytes(&mut ebml, 0x4282, b"matroska");
    ebml_uint(&mut ebml, 0x4287, 4); // DocTypeVersion
    ebml_uint(&mut ebml, 0x4285, 2); // DocTypeReadVersion

    let mut info = Vec::new();
    ebml_uint(&mut info, 0x2AD7B1, 1_000_000); // TimestampScale: 1 ms

    // An hvcC record without parameter set arrays: Main 10, level 5.0, 4-byte NAL lengths.
    let mut hvcc = vec![1u8, 0x02, 0x20, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 150];
    hvcc.extend_from_slice(&[0xF0, 0, 0xFC, 0xFD, 0xFA, 0xFA, 0, 0, 0x03, 0]);
    let mut video = Vec::new();
    ebml_uint(&mut video, 0xB0, 3840); // PixelWidth
    ebml_uint(&mut video, 0xBA, 2160); // PixelHeight
    let mut entry = Vec::new();
    ebml_uint(&mut entry, 0xD7, 1); // TrackNumber
    ebml_uint(&mut entry, 0x73C5, 1); // TrackUID
    ebml_uint(&mut entry, 0x83, 1); // TrackType = video
    ebml_bytes(&mut entry, 0x86, b"V_MPEGH/ISO/HEVC"); // CodecID
    ebml_bytes(&mut entry, 0x63A2, &hvcc); // CodecPrivate
    ebml_bytes(&mut entry, 0xE0, &video);
    let mut tracks = Vec::new();
    ebml_bytes(&mut tracks, 0xAE, &entry);

    let mut cluster = Vec::new();
    ebml_uint(&mut cluster, 0xE7, 0); // Cluster Timestamp
    for (ms, key, nals) in units {
        let mut block = vec![0x81]; // track 1
        block.extend_from_slice(&(*ms as i16).to_be_bytes());
        block.push(if *key { 0x80 } else { 0 });
        for &(kind, payload) in nals {
            block.extend_from_slice(&4u32.to_be_bytes());
            block.extend_from_slice(&[kind << 1, 1, payload, 0x80]);
        }
        ebml_bytes(&mut cluster, 0xA3, &block);
    }

    let mut segment = Vec::new();
    ebml_bytes(&mut segment, 0x1549_A966, &info);
    ebml_bytes(&mut segment, 0x1654_AE6B, &tracks);
    ebml_bytes(&mut segment, 0x1F43_B675, &cluster);
    let mut file = Vec::new();
    ebml_bytes(&mut file, 0x1A45_DFA3, &ebml);
    ebml_bytes(&mut file, 0x1853_8067, &segment);
    file
}

/// The NAL units of a sample with 4-byte lengths, which must fill it.
fn hevc_sample_nals(sample: &[u8]) -> Vec<(u8, u8)> {
    let mut nals = Vec::new();
    let mut rest = sample;
    while !rest.is_empty() {
        let len = u32::from_be_bytes(rest[..4].try_into().unwrap()) as usize;
        nals.push(((rest[4] >> 1) & 0x3F, rest[6]));
        rest = &rest[4 + len..];
    }
    nals
}

/// The samples of one fMP4 segment, read from its `tfdt`, `trun` and `mdat`.
fn fmp4_samples(seg: &[u8]) -> Vec<HevcUnit> {
    let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
    let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
    let tfdt = find(b"tfdt") + 4;
    let mut dts = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
    let trun = find(b"trun") + 4;
    let mut data = find(b"mdat");
    let mut out = Vec::new();
    for i in 0..u32_at(trun) as usize {
        let at = trun + 8 + i * 16;
        let size = u32_at(at + 4) as usize;
        let pts = dts + i64::from(u32_at(at + 12) as i32);
        out.push((pts / 90, u32_at(at + 8) == 0x0200_0000, hevc_sample_nals(&seg[data..data + size])));
        dts += i64::from(u32_at(at));
        data += size;
    }
    assert_eq!(data, seg.len(), "the samples fill the mdat box");
    out
}

/// Plays a Matroska file with these blocks through the ABI. Returns what the browser gets.
fn browser_gets(units: &[HevcUnit], mode: i32) -> Vec<HevcUnit> {
    let mut got = Vec::new();
    play_through_abi(units, mode, |step, out| match step {
        STEP_MSE_SEGMENT => got.extend(fmp4_samples(out)),
        STEP_VIDEO_PACKET => got.push((
            (pt_out_pts() * 1_000.0).round() as i64,
            pt_out_w() != 0,
            hevc_sample_nals(out),
        )),
        _ => {}
    });
    got
}

/// Plays a Matroska file with these blocks through the ABI and hands each output to `each`.
fn play_through_abi(units: &[HevcUnit], mode: i32, mut each: impl FnMut(i32, &[u8])) {
    let file = build_hevc_mkv(units);
    let len = file.len() as u64;
    pt_cache_clear_all();
    pt_cache_set_stream_len(len);
    unsafe { pt_cache_put_head(file.as_ptr(), file.len()) };
    ffi::test_host::install(len, move |offset, dst| {
        let from = (offset as usize).min(file.len());
        let n = dst.len().min(file.len() - from);
        dst[..n].copy_from_slice(&file[from..from + n]);
        n as isize
    });
    let ext = b"mkv";
    assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
    assert_eq!(pt_configure(0, -1, -1, mode), 0);
    let mut ended = false;
    for _ in 0..1_000 {
        let step = pt_step();
        match step {
            STEP_EOF => {
                ended = true;
                break;
            }
            STEP_MSE_SEGMENT | STEP_VIDEO_PACKET => {
                each(step, unsafe { std::slice::from_raw_parts(pt_out_ptr(), pt_out_len()) })
            }
            STEP_MSE_INIT | STEP_YIELD | STEP_YIELD_BLOCK => {}
            other => panic!("step {other}"),
        }
    }
    assert!(ended, "the file ends");
    pt_close();
    pt_cache_clear_all();
    ffi::test_host::clear();
}

/// Each sample of one fMP4 segment as (decode time, presentation time) in 90 kHz ticks.
fn fmp4_sample_times(seg: &[u8]) -> Vec<(i64, i64)> {
    let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
    let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
    let tfdt = find(b"tfdt") + 4;
    let mut dts = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
    let trun = find(b"trun") + 4;
    let mut times = Vec::new();
    for i in 0..u32_at(trun) as usize {
        let at = trun + 8 + i * 16;
        times.push((dts, dts + i64::from(u32_at(at + 12) as i32)));
        dts += i64::from(u32_at(at));
    }
    times
}

/// A B-pyramid stream (decode order I, then P+4, B+2, b+1, b+3 per mini-GOP) at 24000/1001 fps
/// with millisecond Matroska times, as an H.264 Blu-ray remux carries it. Every picture must
/// decode no later than it shows: a browser handed a later decode time removes buffered
/// pictures as overlaps, splits the buffered range and freezes the picture at the gap.
#[test]
fn browser_decodes_every_reordered_picture_before_it_shows() {
    let ms = |frame: i64| (frame * 1001 + 12) / 24;
    let mut blocks: Vec<HevcUnit> = Vec::new();
    for gop in 0..3i64 {
        let first = gop * 21;
        blocks.push((ms(first), true, vec![(32, 1), (33, 2), (34, 3), (19, gop as u8)]));
        for mini in 0..5 {
            let base = first + mini * 4;
            for step in [4, 2, 1, 3] {
                blocks.push((ms(base + step), false, vec![(1, (base + step) as u8)]));
            }
        }
    }
    let mut samples = Vec::new();
    play_through_abi(&blocks, MODE_MSE, |step, out| {
        if step == STEP_MSE_SEGMENT {
            samples.extend(fmp4_sample_times(out));
        }
    });
    assert_eq!(samples.len(), blocks.len(), "every picture reaches the browser");
    for pair in samples.windows(2) {
        assert!(pair[0].0 < pair[1].0, "decode times rise: {pair:?}");
    }
    for &(dts, pts) in &samples {
        assert!(dts <= pts, "picture at {pts} decodes later, at {dts}");
    }
    let mut shown: Vec<i64> = samples.iter().map(|&(_, pts)| pts / 90).collect();
    shown.sort_unstable();
    let mut expected: Vec<i64> = blocks.iter().map(|b| b.0).collect();
    expected.sort_unstable();
    assert_eq!(shown, expected, "presentation times are unchanged");
}

/// One fMP4 segment as its base decode time and each sample's (decode time, presentation
/// time, duration) in 90 kHz ticks.
fn fmp4_segment_clock(seg: &[u8]) -> (i64, Vec<(i64, i64, i64)>) {
    let u32_at = |at: usize| u32::from_be_bytes(seg[at..at + 4].try_into().unwrap());
    let find = |name: &[u8]| seg.windows(4).position(|w| w == name).unwrap() + 4;
    let tfdt = find(b"tfdt") + 4;
    let base = i64::from_be_bytes(seg[tfdt..tfdt + 8].try_into().unwrap());
    let trun = find(b"trun") + 4;
    let mut dts = base;
    let mut samples = Vec::new();
    for i in 0..u32_at(trun) as usize {
        let at = trun + 8 + i * 16;
        let dur = i64::from(u32_at(at));
        samples.push((dts, dts + i64::from(u32_at(at + 12) as i32), dur));
        dts += dur;
    }
    (base, samples)
}

/// Plays `blocks` (millisecond times, the first a keyframe at 0) through the ABI in MSE mode
/// and checks the decode clock a browser needs to keep every picture buffered: the stream
/// starts decoding at 0, no segment leaves a decode gap after the previous one wider than the
/// millisecond rounding of the block times (a browser treats a wide gap as a discontinuity
/// and drops pictures up to the next keyframe), decode times rise, no picture decodes after
/// it shows, and every presentation time is the block's own.
fn assert_browser_decode_clock(blocks: &[HevcUnit]) {
    let mut segs = Vec::new();
    play_through_abi(blocks, MODE_MSE, |step, out| {
        if step == STEP_MSE_SEGMENT {
            segs.push(fmp4_segment_clock(out));
        }
    });
    assert!(segs.len() > 2, "the stream spans several segments, got {}", segs.len());
    assert_eq!(segs[0].0, 0, "the stream starts decoding at 0");
    for (k, pair) in segs.windows(2).enumerate() {
        let (base, samples) = &pair[0];
        let end = base + samples.iter().map(|s| s.2).sum::<i64>();
        assert!(pair[1].0 < end + 90, "segment {} starts decoding at {}, after segment {k} ends at {end}", k + 1, pair[1].0);
    }
    let samples: Vec<(i64, i64, i64)> = segs.iter().flat_map(|s| s.1.iter().copied()).collect();
    assert_eq!(samples.len(), blocks.len(), "every picture reaches the browser");
    for pair in samples.windows(2) {
        assert!(pair[0].0 < pair[1].0, "decode times rise: {pair:?}");
    }
    for (k, (_, seg)) in segs.iter().enumerate() {
        for &(dts, pts, _) in seg {
            assert!(dts <= pts, "segment {k}: picture at {pts} decodes later, at {dts}");
        }
    }
    let mut shown: Vec<i64> = samples.iter().map(|s| s.1).collect();
    shown.sort_unstable();
    let mut expected: Vec<i64> = blocks.iter().map(|b| b.0 * 90).collect();
    expected.sort_unstable();
    assert_eq!(shown, expected, "presentation times are exactly the blocks' times");
}

/// Matroska millisecond time of frame `frame` at 24000/1001 fps.
fn ms_24p(frame: i64) -> i64 {
    (frame * 1001 + 12) / 24
}

fn keyframe_24p(frame: i64) -> HevcUnit {
    (ms_24p(frame), true, vec![(32, 1), (33, 2), (34, 3), (19, frame as u8)])
}

fn picture_24p(frame: i64) -> HevcUnit {
    (ms_24p(frame), false, vec![(1, frame as u8)])
}

/// The Blu-ray B-pyramid (I, then P+4, B+2, b+1, b+3 per mini-GOP) keeps an exact, gap-free
/// decode clock across every segment.
#[test]
fn browser_decode_clock_holds_across_b_pyramid_segments() {
    let mut blocks = Vec::new();
    for gop in 0..3i64 {
        let first = gop * 21;
        blocks.push(keyframe_24p(first));
        for mini in 0..5 {
            for step in [4, 2, 1, 3] {
                blocks.push(picture_24p(first + mini * 4 + step));
            }
        }
    }
    assert_browser_decode_clock(&blocks);
}

/// An adaptive encoder starts without reordering (I P P P), then reorders one picture (P B),
/// then switches to a B-pyramid, then back to I P P P. The lead decode times need grows twice
/// after the first segment and then is no longer needed; no picture may decode after it shows.
#[test]
fn browser_decode_clock_holds_when_reordering_grows_mid_stream() {
    let mut blocks = vec![keyframe_24p(0)];
    let mut f = 0i64;
    for _ in 0..40 {
        f += 1;
        blocks.push(picture_24p(f));
    }
    for _ in 0..20 {
        blocks.push(picture_24p(f + 2));
        blocks.push(picture_24p(f + 1));
        f += 2;
    }
    for _ in 0..20 {
        for step in [4, 2, 1, 3] {
            blocks.push(picture_24p(f + step));
        }
        f += 4;
    }
    for _ in 0..20 {
        f += 1;
        blocks.push(picture_24p(f));
    }
    assert_browser_decode_clock(&blocks);
}

/// Segments built one after another, without lookahead: an I P P P segment, then a P B
/// segment whose B shows at the first presentation time after the first segment. The second
/// segment starts decoding after the first segment's last picture and no later than the first
/// segment ends, and its B decodes no later than it shows.
#[test]
fn fmp4_segment_after_lead_growth_decodes_its_b_picture_in_time() {
    let pkt = |pts_90k: i64, sync: bool| crate::GopPacket { pts_90k, sync, data_4byte: vec![0, 0, 0, 1, 0x65] };
    let mut clock = crate::MseClock::default();
    let first: Vec<_> = (0..4).map(|i| pkt(i * 3750, i == 0)).collect();
    let (seg1, ..) = crate::build_fmp4_segment(1, &first, &[], 3750, &mut clock).unwrap();
    let (base1, samples1) = fmp4_segment_clock(&seg1);
    assert_eq!(base1, 0);
    assert_eq!(samples1.iter().map(|s| s.1).collect::<Vec<_>>(), [0, 3750, 7500, 11250]);
    let end1 = base1 + samples1.iter().map(|s| s.2).sum::<i64>();
    let second = [pkt(5 * 3750, false), pkt(4 * 3750, false)];
    let (seg2, start2, end2) = crate::build_fmp4_segment(2, &second, &[], 3750, &mut clock).unwrap();
    let (base2, samples2) = fmp4_segment_clock(&seg2);
    assert!(base2 > samples1[3].0 && base2 <= end1, "the second segment starts decoding at {base2}, within ({}, {end1}]", samples1[3].0);
    assert_eq!(samples2.iter().map(|s| s.1).collect::<Vec<_>>(), [5 * 3750, 4 * 3750]);
    for &(dts, pts, _) in samples1.iter().chain(&samples2) {
        assert!(dts <= pts, "picture at {pts} decodes later, at {dts}");
    }
    assert!(samples1[3].0 < samples2[0].0 && samples2[0].0 < samples2[1].0, "decode times rise");
    assert_eq!((start2, end2), (4.0 * 3750.0 / 90_000.0, 6.0 * 3750.0 / 90_000.0));
}

/// At the end of each group the last picture has no RPU, and a block without a picture has it.
/// The NAL types and times come from a device log; the payloads are synthetic.
#[test]
fn browser_gets_every_dolby_vision_picture_with_its_rpu() {
    let blocks: Vec<HevcUnit> = vec![
        (0, true, vec![(32, 1), (33, 2), (34, 3), (39, 4), (21, 5), (62, 6)]),
        (42, false, vec![(39, 7), (1, 8), (62, 9)]),
        (83, false, vec![(39, 10), (1, 11)]),
        (125, false, vec![(32, 1), (33, 2), (34, 3), (62, 12)]),
        (125, true, vec![(32, 1), (33, 2), (34, 3), (39, 13), (21, 14), (62, 15)]),
        (167, false, vec![(39, 16), (1, 17)]),
        (208, false, vec![(32, 1), (33, 2), (34, 3), (62, 18)]),
        (208, true, vec![(32, 1), (33, 2), (34, 3), (39, 19), (21, 20), (62, 21)]),
    ];
    let pictures: Vec<HevcUnit> = vec![
        (0, true, vec![(32, 1), (33, 2), (34, 3), (39, 4), (21, 5), (62, 6)]),
        (42, false, vec![(39, 7), (1, 8), (62, 9)]),
        (83, false, vec![(39, 10), (1, 11), (62, 12)]),
        (125, true, vec![(32, 1), (33, 2), (34, 3), (39, 13), (21, 14), (62, 15)]),
        (167, false, vec![(39, 16), (1, 17), (62, 18)]),
        (208, true, vec![(32, 1), (33, 2), (34, 3), (39, 19), (21, 20), (62, 21)]),
    ];
    let got = [MODE_MSE, MODE_WEBCODECS].map(|mode| browser_gets(&blocks, mode));
    assert_eq!(got, [pictures.clone(), pictures], "MSE, then WebCodecs");
}

/// The same without Dolby Vision: parameter sets in a block of their own go into the next picture.
#[test]
fn browser_never_gets_a_sample_without_a_picture() {
    let blocks: Vec<HevcUnit> = vec![
        (0, true, vec![(32, 1), (33, 2), (34, 3), (19, 4)]),
        (42, false, vec![(1, 5)]),
        (83, false, vec![(32, 6), (33, 7), (34, 8)]),
        (83, true, vec![(39, 9), (19, 10)]),
        (125, false, vec![(1, 11)]),
    ];
    let pictures: Vec<HevcUnit> = vec![
        (0, true, vec![(32, 1), (33, 2), (34, 3), (19, 4)]),
        (42, false, vec![(1, 5)]),
        (83, true, vec![(32, 6), (33, 7), (34, 8), (39, 9), (19, 10)]),
        (125, false, vec![(1, 11)]),
    ];
    let got = [MODE_MSE, MODE_WEBCODECS].map(|mode| browser_gets(&blocks, mode));
    assert_eq!(got, [pictures.clone(), pictures], "MSE, then WebCodecs");
}

/// Builds the front header + Cluster 0 of a virtual 10 GiB MKV whose `SeekHead` points to a
/// deferred EOF `Cues` (or secondary `SeekHead`) at `tail_abs_off` without writing the tail.
fn build_virtual_large_mkv_head(
    total_len: u64,
    tail_target_id: u32,
    tail_abs_off: u64,
    video_track_num: u64,
    timecode_scale_ns: u64,
) -> (Vec<u8>, u64) {
    let mut ebml_body = Vec::new();
    ebml_uint(&mut ebml_body, 0x4286, 1); // EBMLVersion
    ebml_uint(&mut ebml_body, 0x42F7, 1); // EBMLReadVersion
    ebml_uint(&mut ebml_body, 0x42F2, 4); // EBMLMaxIDLength
    ebml_uint(&mut ebml_body, 0x42F3, 8); // EBMLMaxSizeLength
    ebml_bytes(&mut ebml_body, 0x4282, b"matroska");
    ebml_uint(&mut ebml_body, 0x4287, 4); // DocTypeVersion
    ebml_uint(&mut ebml_body, 0x4285, 2); // DocTypeReadVersion

    let mut head = Vec::new();
    ebml_bytes(&mut head, 0x1A45_DFA3, &ebml_body);
    // Segment header with fixed 8-byte VINT size covering `total_len`.
    head.extend_from_slice(&0x1853_8067u32.to_be_bytes());
    let seg_data_off = (head.len() + 8) as u64;
    let seg_size = total_len - seg_data_off;
    let seg_size_vint = seg_size | (1u64 << 56);
    head.extend_from_slice(&seg_size_vint.to_be_bytes());
    assert_eq!(head.len() as u64, seg_data_off);

    // SeekHead referencing `tail_target_id` at `tail_abs_off - seg_data_off`.
    let mut seek_body = Vec::new();
    ebml_bytes(&mut seek_body, 0x53AB, &tail_target_id.to_be_bytes());
    ebml_uint(&mut seek_body, 0x53AC, tail_abs_off - seg_data_off);
    let mut sh_body = Vec::new();
    ebml_bytes(&mut sh_body, 0x4DBB, &seek_body);
    ebml_bytes(&mut head, 0x114D_9B74, &sh_body);

    // Info with explicit TimestampScale and Duration (600_000 ticks = 600s when 1ms scale).
    let mut info_body = Vec::new();
    ebml_uint(&mut info_body, 0x2AD7B1, timecode_scale_ns);
    ebml_bytes(&mut info_body, 0x4489, &600_000.0f64.to_be_bytes());
    ebml_bytes(&mut head, 0x1549_A966, &info_body);

    // Tracks: primary video track using `video_track_num` (e.g. TrackNumber = 2).
    let mut vid_body = Vec::new();
    ebml_uint(&mut vid_body, 0xB0, 3840); // PixelWidth
    ebml_uint(&mut vid_body, 0xBA, 2160); // PixelHeight
    let mut te_body = Vec::new();
    ebml_uint(&mut te_body, 0xD7, video_track_num); // TrackNumber
    ebml_uint(&mut te_body, 0x73C5, 1234); // TrackUID
    ebml_uint(&mut te_body, 0x83, 1); // TrackType = video
    ebml_bytes(&mut te_body, 0x86, b"V_VP9"); // CodecID
    ebml_bytes(&mut te_body, 0xE0, &vid_body);
    let mut tracks_body = Vec::new();
    ebml_bytes(&mut tracks_body, 0xAE, &te_body);
    ebml_bytes(&mut head, 0x1654_AE6B, &tracks_body);

    // Cluster 0 at t = 0 ms, padded to 64 KiB like a real initial block-0 head fetch.
    head.extend_from_slice(&build_cluster(0, video_track_num, &[0x82, 0x49, 0x83, 0x42, 0x00, 0x11]));
    if head.len() < 64 * 1024 {
        let pad = (64 * 1024) - head.len();
        let mut void_body = vec![0u8; pad.saturating_sub(4)];
        ebml_bytes(&mut head, 0xEC, &void_body);
        void_body.clear();
        head.resize(64 * 1024, 0);
    }
    (head, seg_data_off)
}

#[test]
fn fast_open_emits_mkv_layout_and_direct_cluster_seek_skips_eof_cues() {
    let total_len: u64 = 10 * 1024 * 1024 * 1024; // 10 GiB virtual MKV
    let tail_cues_off: u64 = total_len - (7 * 1024 * 1024); // 7 MiB EOF Cues
    let target_cluster_off: u64 = 5 * 1024 * 1024 * 1024; // 5 GiB cluster
    let video_track_num = 2u64;
    let ts_scale_ns = 1_000_000u64;

    let (head, expected_seg_off) = build_virtual_large_mkv_head(
        total_len,
        MKV_ID_CUES,
        tail_cues_off,
        video_track_num,
        ts_scale_ns,
    );
    let target_payload = [0x82, 0x49, 0x83, 0x42, 0xDE, 0xAD, 0xBE, 0xEF];
    let target_cluster = build_cluster(300_000, video_track_num, &target_payload);

    let host_reads = Arc::new(AtomicUsize::new(0));
    let host_reads_c = Arc::clone(&host_reads);
    ffi::test_host::install(total_len, move |_offset, _dst| {
        host_reads_c.fetch_add(1, Ordering::Relaxed);
        -1
    });

    pt_cache_clear_all();
    pt_cache_set_stream_len(total_len);
    unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };

    let ext = b"mkv";
    let rc = unsafe { pt_open(ext.as_ptr(), ext.len()) };
    assert_eq!(rc, 0, "pt_open must succeed from head bytes with 0 tail reads");

    let manifest = unsafe {
        let slice = std::slice::from_raw_parts(pt_json_ptr(), pt_json_len());
        std::str::from_utf8(slice).unwrap().to_string()
    };
    assert!(
        manifest.contains(&format!(r#""mkvSegmentDataOff":{expected_seg_off}"#)),
        "manifest missing exact mkvSegmentDataOff: {manifest}"
    );
    assert!(
        manifest.contains(&format!(r#""mkvTimecodeScaleNs":{ts_scale_ns}"#)),
        "manifest missing mkvTimecodeScaleNs: {manifest}"
    );
    assert!(
        manifest.contains(&format!(r#""mkvVideoTrackNum":{video_track_num}"#)),
        "manifest missing mkvVideoTrackNum: {manifest}"
    );
    assert!(
        manifest.contains(&format!(r#""deferredTailOffset":{tail_cues_off}"#)),
        "manifest missing deferredTailOffset: {manifest}"
    );
    assert_eq!(parse_mkv_segment_data_offset(&head), Some(expected_seg_off));
    assert_eq!(host_reads.load(Ordering::Relaxed), 0);

    // Prewarm the target Cluster at 5 GiB into StreamCache (as Worker's prewarm/stream does).
    unsafe {
        pt_cache_set_partial(target_cluster_off, target_cluster.as_ptr(), target_cluster.len());
    }

    // 1. Direct cluster-offset seek via `pt_seek_cluster_off` without downloading 7 MiB Cues.
    let seek_rc = pt_seek_cluster_off(300.5, target_cluster_off, 300.0, 1, 0);
    assert_eq!(seek_rc, 0);
    assert!((pt_out_pts() - 300.0).abs() < 1e-3, "snapped pts={}", pt_out_pts());
    assert_eq!(pt_cache_seek_offset(), target_cluster_off as i64);
    assert_eq!(host_reads.load(Ordering::Relaxed), 0);

    // Verify the demuxer actually reads the exact packet at 5 GiB (`t = 300.0s`).
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let sess = st.session.as_mut().unwrap();
        let pkt = sess.demuxer.next_packet().expect("demux packet at 5 GiB");
        assert_eq!(pkt.data, target_payload);
        assert_eq!(pkt.pts, Some(300_000));
    });

    // 2. Also verify `pt_inject_mkv_cue` + `pt_seek_hint` + `pt_seek_ex` on a second cluster at 7 GiB.
    let cluster2_off: u64 = 7 * 1024 * 1024 * 1024;
    let payload2 = [0x82, 0x49, 0x83, 0x42, 0xCA, 0xFE, 0xBA, 0xBE];
    let cluster2 = build_cluster(420_000, video_track_num, &payload2);
    unsafe {
        pt_cache_set_partial(cluster2_off, cluster2.as_ptr(), cluster2.len());
    }
    assert_eq!(pt_inject_mkv_cue(420.0, cluster2_off), 2);
    // Duplicate injection deduplicates cleanly.
    assert_eq!(pt_inject_mkv_cue(420.0, cluster2_off), 2);
    assert_eq!(pt_seek_hint(421.0), 1);
    assert!((pt_out_pts() - 420.0).abs() < 1e-6);
    assert_eq!(pt_out_dur() as u64, cluster2_off);

    assert_eq!(pt_seek_ex(421.0, 1, 0), 0);
    assert!((pt_out_pts() - 420.0).abs() < 1e-3);
    assert_eq!(pt_cache_seek_offset(), cluster2_off as i64);
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let sess = st.session.as_mut().unwrap();
        let pkt = sess.demuxer.next_packet().expect("demux packet at 7 GiB");
        assert_eq!(pkt.data, payload2);
        assert_eq!(pkt.pts, Some(420_000));
    });
    assert_eq!(host_reads.load(Ordering::Relaxed), 0, "zero network reads during entire test");

    pt_close();
    pt_cache_clear_all();
    ffi::test_host::clear();
}

#[test]
fn direct_cluster_seek_works_with_deferred_secondary_seekhead() {
    let total_len: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB virtual MKV
    let sh2_off: u64 = total_len - (4 * 1024 * 1024); // Deferred secondary SeekHead at EOF
    let target_cluster_off: u64 = 3 * 1024 * 1024 * 1024;
    let (head, _) = build_virtual_large_mkv_head(total_len, MKV_ID_SEEK_HEAD, sh2_off, 1, 1_000_000);
    let payload = [0x82, 0x49, 0x83, 0x42, 0x12, 0x34, 0x56, 0x78];
    let cluster = build_cluster(180_000, 1, &payload);

    let host_reads = Arc::new(AtomicUsize::new(0));
    let host_reads_c = Arc::clone(&host_reads);
    ffi::test_host::install(total_len, move |_offset, _| {
        host_reads_c.fetch_add(1, Ordering::Relaxed);
        -1
    });
    pt_cache_clear_all();
    pt_cache_set_stream_len(total_len);
    unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };

    let ext = b"mkv";
    assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
    unsafe { pt_cache_set_partial(target_cluster_off, cluster.as_ptr(), cluster.len()) };
    assert_eq!(pt_seek_cluster_off(180.0, target_cluster_off, 180.0, 1, 0), 0);
    assert_eq!(pt_cache_seek_offset(), target_cluster_off as i64);
    assert_eq!(host_reads.load(Ordering::Relaxed), 0);
    STATE.with(|cell| {
        let mut st = cell.borrow_mut();
        let sess = st.session.as_mut().unwrap();
        let pkt = sess.demuxer.next_packet().expect("demux packet at 3 GiB via secondary SeekHead");
        assert_eq!(pkt.data, payload);
        assert_eq!(pkt.pts, Some(180_000));
    });

    pt_close();
    pt_cache_clear_all();
    ffi::test_host::clear();
}

#[test]
fn host_would_block_surfaces_step_need_bytes_cleanly_across_open_seek_and_step() {
    // Verify ABI JSON exposes needBytes: -3 and maxCacheBlocks: 7.
    let abi_len = pt_abi_json();
    let abi_json = unsafe {
        std::str::from_utf8(std::slice::from_raw_parts(pt_json_ptr(), abi_len))
            .unwrap()
            .to_string()
    };
    assert!(abi_json.contains(r#""needBytes":-3"#), "abi={abi_json}");
    assert!(abi_json.contains(r#""maxCacheBlocks":7"#), "abi={abi_json}");

    let total_len: u64 = 10 * 1024 * 1024 * 1024;
    let tail_cues_off: u64 = total_len - (4 * 1024 * 1024);
    let (head, _) = build_virtual_large_mkv_head(total_len, MKV_ID_CUES, tail_cues_off, 1, 1_000_000);

    // Install an async host reader that always returns HOST_WOULD_BLOCK (-2) on cache miss.
    ffi::test_host::install(total_len, |_offset, _dst| ffi::HOST_WOULD_BLOCK);
    pt_cache_clear_all();
    pt_cache_set_stream_len(total_len);

    // 1. pt_open with empty cache -> STEP_NEED_BYTES (-3) with miss at offset 0.
    let ext = b"mkv";
    let rc_open_miss = unsafe { pt_open(ext.as_ptr(), ext.len()) };
    assert_eq!(rc_open_miss, STEP_NEED_BYTES);
    assert_eq!(pt_cache_miss_offset(), 0);
    assert!(pt_cache_miss_len() > 0);

    // Populate head bytes and retry pt_open -> succeeds!
    unsafe { pt_cache_put_head(head.as_ptr(), head.len()) };
    assert!(pt_cache_bytes() >= head.len() as u32);
    assert_eq!(unsafe { pt_open(ext.as_ptr(), ext.len()) }, 0);
    assert_eq!(pt_configure(0, -1, -1, MODE_WEBCODECS), 0);

    // 2. First pt_step consumes Cluster 0's cached packet, then hitting uncached bytes past 64 KiB
    //    returns STEP_NEED_BYTES without marking EOF or corrupting the session!
    let step1 = pt_step();
    assert_eq!(step1, STEP_VIDEO_PACKET);
    let step2 = pt_step();
    assert_eq!(step2, STEP_NEED_BYTES);
    assert!(pt_cache_miss_offset() >= head.len() as u64);
    assert!(pt_cache_miss_len() > 0);
    // Session is still intact (not EOF): pt_step_fast also surfaces STEP_NEED_BYTES cleanly.
    let step_fast = pt_step_fast(1000.0, 1, 0, 0, total_len, 1000.0, 0.0, 0);
    assert_eq!(step_fast, STEP_NEED_BYTES);

    // 3. pt_seek_ex without target bytes in cache (cueless bisection triggers miss) -> STEP_NEED_BYTES.
    let seek_miss = pt_seek_ex(300.0, 1, 0);
    assert_eq!(seek_miss, STEP_NEED_BYTES);
    assert!(pt_cache_miss_len() > 0);

    // Once the target cluster is populated via zero-copy alloc/commit partial + direct seek,
    // the session resumes cleanly with zero corruption!
    let target_off: u64 = 4 * 1024 * 1024 * 1024;
    let payload = [0x82, 0x49, 0x83, 0x42, 0xAA, 0xBB, 0xCC, 0xDD];
    let cluster = build_cluster(300_000, 1, &payload);
    let p_ptr = pt_cache_alloc_partial(target_off, cluster.len());
    assert!(!p_ptr.is_null());
    unsafe { std::ptr::copy_nonoverlapping(cluster.as_ptr(), p_ptr, cluster.len()) };
    assert_eq!(pt_cache_commit_partial(target_off, cluster.len()), cluster.len() as i32);
    assert_eq!(pt_seek_cluster_off(300.0, target_off, 300.0, 1, 0), 0);
    let step_after = pt_step();
    assert_eq!(step_after, STEP_VIDEO_PACKET);
    let out_bytes = unsafe { std::slice::from_raw_parts(pt_out_ptr(), pt_out_len()) };
    assert_eq!(out_bytes, &payload);

    pt_close();
    pt_cache_clear_all();
    ffi::test_host::clear();
}
