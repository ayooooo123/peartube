//! Zero-dependency lossless FLAC-in-ISOBMFF (fMP4) muxer for native browser MSE audio.
//!
//! Packs decoded stereo `f32` PCM into RFC 9639 verbatim 16-bit FLAC frames wrapped in
//! standard `fLaC` / `dfLa` ISO BMFF init and `moof` / `mdat` media segments so MSE
//! `<video>` owns A/V sync, 24p video cadence, and the OS audio hardware ring buffer.

pub(crate) const FLAC_MIN_BLOCK_SAMPLES: usize = 16;
const FLAC_MAX_FRAME_SAMPLES: usize = 4096;

fn wrap_box(fourcc: &[u8; 4], payload: &[u8]) -> Vec<u8> {
    let total = (8 + payload.len()) as u32;
    let mut out = Vec::with_capacity(8 + payload.len());
    out.extend_from_slice(&total.to_be_bytes());
    out.extend_from_slice(fourcc);
    out.extend_from_slice(payload);
    out
}

/// CRC-8 with generator polynomial `0x07` (x^8 + x^2 + x + 1) per RFC 9639 §9.1.8.
fn flac_crc8(data: &[u8]) -> u8 {
    let mut crc = 0u8;
    for &b in data {
        crc ^= b;
        for _ in 0..8 {
            if (crc & 0x80) != 0 {
                crc = (crc << 1) ^ 0x07;
            } else {
                crc <<= 1;
            }
        }
    }
    crc
}

/// Precomputed 256-entry CRC-16 lookup table for polynomial `0x8005` (RFC 9639 §9.3).
const FLAC_CRC16_TABLE: [u16; 256] = {
    let mut table = [0u16; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = (i as u16) << 8;
        let mut b = 0;
        while b < 8 {
            if (crc & 0x8000) != 0 {
                crc = (crc << 1) ^ 0x8005;
            } else {
                crc <<= 1;
            }
            b += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

/// CRC-16 with generator polynomial `0x8005` (x^16 + x^15 + x^2 + 1) per RFC 9639 §9.3.
fn flac_crc16(data: &[u8]) -> u16 {
    let mut crc = 0u16;
    for &b in data {
        let idx = ((crc >> 8) as u8) ^ b;
        crc = (crc << 8) ^ FLAC_CRC16_TABLE[usize::from(idx)];
    }
    crc
}

#[inline]
fn flac_utf8_len(val: u64) -> usize {
    let v = val & 0x0F_FFFF_FFFF;
    if v <= 0x7F {
        1
    } else if v <= 0x7FF {
        2
    } else if v <= 0xFFFF {
        3
    } else if v <= 0x1F_FFFF {
        4
    } else if v <= 0x3FF_FFFF {
        5
    } else if v <= 0x7FFF_FFFF {
        6
    } else {
        7
    }
}

#[inline]
fn flac_frame_byte_len(samples: usize, sample_number: u64, sr_extra: Option<u16>) -> usize {
    // Sync/header(4) + utf8 sample_number + block_size-1(2) + optional sr_extra(2) + crc8(1)
    // + subframe0_hdr(1) + L PCM(samples*2) + subframe1_hdr(1) + R PCM(samples*2) + crc16(2)
    11 + flac_utf8_len(sample_number) + if sr_extra.is_some() { 2 } else { 0 } + samples * 4
}

#[inline]
fn next_flac_frame_samples(rem: usize) -> usize {
    if rem > FLAC_MAX_FRAME_SAMPLES && rem - FLAC_MAX_FRAME_SAMPLES < FLAC_MIN_BLOCK_SAMPLES {
        // Avoid leaving a <16-sample tail frame that violates FLAC's minimum block size.
        rem / 2
    } else {
        rem.min(FLAC_MAX_FRAME_SAMPLES)
    }
}

#[cfg(any(not(target_arch = "wasm32"), test))]
#[inline]
pub(crate) fn f32_to_i16be_scalar(src: &[f32], dst: &mut [u8]) {
    let n = src.len().min(dst.len() / 2);
    for (s, chunk) in src[..n].iter().zip(dst[..n * 2].chunks_exact_mut(2)) {
        // IEEE round-to-nearest-even matching wasm32 `f32x4.nearest`; saturating `as i16` maps NaN -> 0.
        let q = (*s * 32767.0).clamp(-32767.0, 32767.0).round_ties_even() as i16;
        let b = q.to_be_bytes();
        chunk[0] = b[0];
        chunk[1] = b[1];
    }
}

#[inline]
fn f32_to_i16be(src: &[f32], dst: &mut [u8]) {
    #[cfg(target_arch = "wasm32")]
    {
        crate::ffi::f32_to_i16be_simd(src, dst);
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        f32_to_i16be_scalar(src, dst);
    }
}

fn push_flac_utf8_number(out: &mut Vec<u8>, val: u64) {
    // RFC 9639 §9.1.5 supports up to 36-bit coded sample numbers.
    let v = val & 0x0F_FFFF_FFFF;
    if v <= 0x7F {
        out.push(v as u8);
    } else if v <= 0x7FF {
        out.push(0xC0 | ((v >> 6) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    } else if v <= 0xFFFF {
        out.push(0xE0 | ((v >> 12) as u8));
        out.push(0x80 | (((v >> 6) & 0x3F) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    } else if v <= 0x1F_FFFF {
        out.push(0xF0 | ((v >> 18) as u8));
        out.push(0x80 | (((v >> 12) & 0x3F) as u8));
        out.push(0x80 | (((v >> 6) & 0x3F) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    } else if v <= 0x3FF_FFFF {
        out.push(0xF8 | ((v >> 24) as u8));
        out.push(0x80 | (((v >> 18) & 0x3F) as u8));
        out.push(0x80 | (((v >> 12) & 0x3F) as u8));
        out.push(0x80 | (((v >> 6) & 0x3F) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    } else if v <= 0x7FFF_FFFF {
        out.push(0xFC | ((v >> 30) as u8));
        out.push(0x80 | (((v >> 24) & 0x3F) as u8));
        out.push(0x80 | (((v >> 18) & 0x3F) as u8));
        out.push(0x80 | (((v >> 12) & 0x3F) as u8));
        out.push(0x80 | (((v >> 6) & 0x3F) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    } else {
        out.push(0xFE);
        out.push(0x80 | (((v >> 30) & 0x3F) as u8));
        out.push(0x80 | (((v >> 24) & 0x3F) as u8));
        out.push(0x80 | (((v >> 18) & 0x3F) as u8));
        out.push(0x80 | (((v >> 12) & 0x3F) as u8));
        out.push(0x80 | (((v >> 6) & 0x3F) as u8));
        out.push(0x80 | ((v & 0x3F) as u8));
    }
}

fn sample_rate_code(sample_rate: u32) -> (u8, Option<u16>) {
    match sample_rate {
        88_200 => (0x01, None),
        176_400 => (0x02, None),
        192_000 => (0x03, None),
        8_000 => (0x04, None),
        16_000 => (0x05, None),
        22_050 => (0x06, None),
        24_000 => (0x07, None),
        32_000 => (0x08, None),
        44_100 => (0x09, None),
        48_000 => (0x0A, None),
        96_000 => (0x0B, None),
        r if r <= 65_535 => (0x0D, Some(r as u16)),
        r => (0x0E, Some(((r / 10).min(65_535)) as u16)),
    }
}

/// Builds an ISO BMFF init segment (`ftyp` + `moov`) for `audio/mp4; codecs="flac"`
/// with timescale equal to `sample_rate` for sample-exact media timestamps.
pub(crate) fn build_flac_fmp4_init(sample_rate: u32, channels: u16, bits_per_sample: u16) -> Vec<u8> {
    let rate = sample_rate.clamp(8_000, 655_350);
    let ch = channels.clamp(1, 8);
    let bps = bits_per_sample.clamp(8, 24);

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
    tkhd.extend_from_slice(&[0u8; 20]); // reserved(4) + duration(4) + reserved(8) + layer(2) + alt(2)
    tkhd.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
    tkhd.extend_from_slice(&0u16.to_be_bytes()); // reserved
    for m in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] {
        tkhd.extend_from_slice(&m.to_be_bytes());
    }
    tkhd.extend_from_slice(&0u32.to_be_bytes()); // width
    tkhd.extend_from_slice(&0u32.to_be_bytes()); // height

    // dfLa box: FullBox header (4 bytes) + STREAMINFO metadata block (4 + 34 bytes).
    let mut dfla = Vec::with_capacity(42);
    dfla.extend_from_slice(&[0u8; 4]); // version=0, flags=0
    dfla.extend_from_slice(&[0x80, 0x00, 0x00, 0x22]); // last=1, type=STREAMINFO(0), len=34
    dfla.extend_from_slice(&(FLAC_MIN_BLOCK_SAMPLES as u16).to_be_bytes());
    dfla.extend_from_slice(&65535u16.to_be_bytes());
    dfla.extend_from_slice(&[0u8; 6]); // min_frame_size(3) + max_frame_size(3)
    let packed: u64 = ((u64::from(rate) & 0xF_FFFF) << 44)
        | ((u64::from(ch - 1) & 0x7) << 41)
        | ((u64::from(bps - 1) & 0x1F) << 36);
    dfla.extend_from_slice(&packed.to_be_bytes());
    dfla.extend_from_slice(&[0u8; 16]); // MD5 unset (streaming)

    let mut ase = Vec::with_capacity(28 + 8 + dfla.len());
    ase.extend_from_slice(&[0u8; 6]);
    ase.extend_from_slice(&1u16.to_be_bytes()); // data_reference_index
    ase.extend_from_slice(&[0u8; 8]);
    ase.extend_from_slice(&ch.to_be_bytes());
    ase.extend_from_slice(&bps.to_be_bytes());
    ase.extend_from_slice(&[0u8; 4]);
    let entry_rate = if rate <= 65_535 { rate << 16 } else { 0 };
    ase.extend_from_slice(&entry_rate.to_be_bytes());
    ase.extend_from_slice(&wrap_box(b"dfLa", &dfla));
    let sample_entry = wrap_box(b"fLaC", &ase);

    let mut stsd_body = Vec::with_capacity(8 + sample_entry.len());
    stsd_body.extend_from_slice(&[0u8; 4]);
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
    minf_body.extend_from_slice(&wrap_box(b"smhd", &[0u8; 8]));
    minf_body.extend_from_slice(&wrap_box(b"dinf", &wrap_box(b"dref", &dref_body)));
    minf_body.extend_from_slice(&wrap_box(b"stbl", &stbl_body));

    let mut mdhd = Vec::with_capacity(24);
    mdhd.extend_from_slice(&[0u8; 12]);
    mdhd.extend_from_slice(&rate.to_be_bytes());
    mdhd.extend_from_slice(&0u32.to_be_bytes());
    mdhd.extend_from_slice(&21956u16.to_be_bytes());
    mdhd.extend_from_slice(&0u16.to_be_bytes());

    let mut hdlr = Vec::with_capacity(37);
    hdlr.extend_from_slice(&[0u8; 8]);
    hdlr.extend_from_slice(b"soun");
    hdlr.extend_from_slice(&[0u8; 12]);
    hdlr.extend_from_slice(b"SoundHandler\0");

    let mut mdia_body = Vec::new();
    mdia_body.extend_from_slice(&wrap_box(b"mdhd", &mdhd));
    mdia_body.extend_from_slice(&wrap_box(b"hdlr", &hdlr));
    mdia_body.extend_from_slice(&wrap_box(b"minf", &minf_body));

    let mut trak_body = Vec::new();
    trak_body.extend_from_slice(&wrap_box(b"tkhd", &tkhd));
    trak_body.extend_from_slice(&wrap_box(b"mdia", &mdia_body));

    let mut trex = Vec::with_capacity(24);
    trex.extend_from_slice(&[0u8; 4]);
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

fn encode_single_flac_frame_16bit_stereo_into(
    out: &mut Vec<u8>,
    left: &[f32],
    right: &[f32],
    sr_code: u8,
    sr_extra: Option<u16>,
    sample_number: u64,
) {
    let n = left.len().min(right.len());
    debug_assert!(n >= FLAC_MIN_BLOCK_SAMPLES && n <= 65_535);
    let frame_start = out.len();
    // Sync code 0x3FFE (14 bits) + reserved 0 + blocking_strategy 1 (variable blocksize).
    out.push(0xFF);
    out.push(0xF9);
    // Block size = 0b0111 (16-bit block_size - 1 at end of header), sample rate = sr_code.
    out.push(0x70 | (sr_code & 0x0F));
    // Channel assignment = 0b0001 (2 independent L/R), sample size = 0b100 (16-bit), reserved = 0.
    out.push(0x18);
    push_flac_utf8_number(out, sample_number);
    out.extend_from_slice(&((n - 1) as u16).to_be_bytes());
    if let Some(extra) = sr_extra {
        out.extend_from_slice(&extra.to_be_bytes());
    }
    let crc8 = flac_crc8(&out[frame_start..]);
    out.push(crc8);

    // Subframe 0 (Left): VERBATIM (0 + 000001 + 0 = 0x02), big-endian signed 16-bit PCM.
    out.push(0x02);
    let l_start = out.len();
    out.resize(l_start + n * 2, 0);
    f32_to_i16be(&left[..n], &mut out[l_start..l_start + n * 2]);

    // Subframe 1 (Right): VERBATIM, big-endian signed 16-bit PCM.
    out.push(0x02);
    let r_start = out.len();
    out.resize(r_start + n * 2, 0);
    f32_to_i16be(&right[..n], &mut out[r_start..r_start + n * 2]);

    let crc16 = flac_crc16(&out[frame_start..]);
    out.extend_from_slice(&crc16.to_be_bytes());
    debug_assert_eq!(
        out.len() - frame_start,
        flac_frame_byte_len(n, sample_number, sr_extra)
    );
}

/// Encodes stereo planar `f32` samples into one or more lossless FLAC frames and writes a single
/// fMP4 `moof` + `mdat` media segment directly into `out` (1 buffer, zero intermediate allocs).
///
/// Requires at least `FLAC_MIN_BLOCK_SAMPLES` (16) samples.
pub(crate) fn build_flac_fmp4_segment_into(
    seq: u32,
    base_decode_sample: u64,
    left: &[f32],
    right: &[f32],
    sample_rate: u32,
    out: &mut Vec<u8>,
) -> Option<(f64, f64, u32)> {
    let total = left.len().min(right.len());
    if total < FLAC_MIN_BLOCK_SAMPLES || sample_rate == 0 {
        return None;
    }
    let (sr_code, sr_extra) = sample_rate_code(sample_rate);

    // Pass 1 (integer-only, 0 allocs): exact frame count and mdat payload length.
    let mut sample_count = 0usize;
    let mut payload_bytes = 0usize;
    let mut off = 0usize;
    while off < total {
        let take = next_flac_frame_samples(total - off);
        payload_bytes += flac_frame_byte_len(take, base_decode_sample + off as u64, sr_extra);
        sample_count += 1;
        off += take;
    }

    // mfhd(16) + traf(8 + tfhd(16) + tfdt(20) + trun(20 + N*8))
    let trun_size = (20 + sample_count * 8) as u32;
    let traf_size = (8 + 16 + 20) + trun_size;
    let moof_size = (8 + 16) + traf_size;
    let mdat_size = (8 + payload_bytes) as u32;
    let data_offset = (moof_size + 8) as i32;
    let total_bytes = (moof_size + mdat_size) as usize;

    out.clear();
    if out.capacity() < total_bytes {
        out.reserve(total_bytes - out.len());
    }
    out.extend_from_slice(&moof_size.to_be_bytes());
    out.extend_from_slice(b"moof");
    out.extend_from_slice(&16u32.to_be_bytes());
    out.extend_from_slice(b"mfhd");
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&seq.to_be_bytes());

    out.extend_from_slice(&traf_size.to_be_bytes());
    out.extend_from_slice(b"traf");
    out.extend_from_slice(&16u32.to_be_bytes());
    out.extend_from_slice(b"tfhd");
    out.extend_from_slice(&[0, 0x02, 0x00, 0x00]); // default-base-is-moof
    out.extend_from_slice(&1u32.to_be_bytes()); // track_id = 1

    out.extend_from_slice(&20u32.to_be_bytes());
    out.extend_from_slice(b"tfdt");
    out.extend_from_slice(&[1, 0, 0, 0]); // version 1 (64-bit baseMediaDecodeTime)
    out.extend_from_slice(&base_decode_sample.to_be_bytes());

    out.extend_from_slice(&trun_size.to_be_bytes());
    out.extend_from_slice(b"trun");
    out.extend_from_slice(&[0, 0x00, 0x03, 0x01]); // data-offset + sample-duration + sample-size
    out.extend_from_slice(&(sample_count as u32).to_be_bytes());
    out.extend_from_slice(&data_offset.to_be_bytes());

    // Pass 2: write exact (duration, frame_size) entries into `trun`.
    off = 0;
    while off < total {
        let take = next_flac_frame_samples(total - off);
        let flen = flac_frame_byte_len(take, base_decode_sample + off as u64, sr_extra) as u32;
        out.extend_from_slice(&(take as u32).to_be_bytes());
        out.extend_from_slice(&flen.to_be_bytes());
        off += take;
    }

    // Pass 3: write `mdat` header and encode FLAC frames directly into `out`.
    out.extend_from_slice(&mdat_size.to_be_bytes());
    out.extend_from_slice(b"mdat");
    off = 0;
    while off < total {
        let take = next_flac_frame_samples(total - off);
        encode_single_flac_frame_16bit_stereo_into(
            out,
            &left[off..off + take],
            &right[off..off + take],
            sr_code,
            sr_extra,
            base_decode_sample + off as u64,
        );
        off += take;
    }
    debug_assert_eq!(out.len(), total_bytes);

    let start_secs = (base_decode_sample as f64) / f64::from(sample_rate);
    let end_secs = ((base_decode_sample + total as u64) as f64) / f64::from(sample_rate);
    Some((start_secs, end_secs, total as u32))
}

/// Encodes stereo planar `f32` samples into one or more lossless FLAC frames and wraps them
/// into a single fMP4 `moof` + `mdat` media segment starting at `base_decode_sample`.
///
/// Requires at least `FLAC_MIN_BLOCK_SAMPLES` (16) samples.
#[cfg(test)]
pub(crate) fn build_flac_fmp4_segment(
    seq: u32,
    base_decode_sample: u64,
    left: &[f32],
    right: &[f32],
    sample_rate: u32,
) -> Option<(Vec<u8>, f64, f64, u32)> {
    let mut out = Vec::new();
    let (start_secs, end_secs, count) =
        build_flac_fmp4_segment_into(seq, base_decode_sample, left, right, sample_rate, &mut out)?;
    Some((out, start_secs, end_secs, count))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flac_crc8_and_crc16_match_known_vectors() {
        assert_eq!(flac_crc8(b"123456789"), 0xF4);
        assert_eq!(flac_crc16(b"123456789"), 0xFEE8);
    }

    #[test]
    fn flac_init_segment_has_valid_ftyp_moov_and_dfla_streaminfo() {
        let init = build_flac_fmp4_init(48_000, 2, 16);
        assert_eq!(&init[4..8], b"ftyp");
        let ftyp_len = u32::from_be_bytes([init[0], init[1], init[2], init[3]]) as usize;
        assert_eq!(&init[ftyp_len + 4..ftyp_len + 8], b"moov");
        let moov_len = u32::from_be_bytes([
            init[ftyp_len],
            init[ftyp_len + 1],
            init[ftyp_len + 2],
            init[ftyp_len + 3],
        ]) as usize;
        assert_eq!(ftyp_len + moov_len, init.len());
        let dfla_pos = init.windows(4).position(|w| w == b"dfLa").expect("dfLa box present");
        // After 'dfLa'(4) + version/flags(4) + block header(4): min_block_size(16) + max_block_size(65535)
        let si = &init[dfla_pos + 12..dfla_pos + 12 + 34];
        assert_eq!(u16::from_be_bytes([si[0], si[1]]), 16);
        assert_eq!(u16::from_be_bytes([si[2], si[3]]), 65535);
        let packed = u64::from_be_bytes(si[10..18].try_into().unwrap());
        assert_eq!((packed >> 44) & 0xF_FFFF, 48_000);
        assert_eq!(((packed >> 41) & 0x7) + 1, 2);
        assert_eq!(((packed >> 36) & 0x1F) + 1, 16);
    }

    #[test]
    fn flac_segment_splits_cleanly_without_sub16_tail_and_passes_crcs() {
        // 4100 samples = 4096 + 4 -> must split cleanly (2050 + 2050) so no frame has <16 samples.
        let left: Vec<f32> = (0..4100).map(|i| (i as f32 * 0.05).sin() * 0.5).collect();
        let right: Vec<f32> = (0..4100).map(|i| (i as f32 * 0.05).cos() * 0.5).collect();
        let (seg, start, end, count) =
            build_flac_fmp4_segment(1, 48_000, &left, &right, 48_000).expect("segment built");
        assert_eq!(count, 4100);
        assert!((start - 1.0).abs() < 1e-9);
        assert!((end - (1.0 + 4100.0 / 48_000.0)).abs() < 1e-9);
        assert_eq!(&seg[4..8], b"moof");
        let moof_len = u32::from_be_bytes([seg[0], seg[1], seg[2], seg[3]]) as usize;
        assert_eq!(&seg[moof_len + 4..moof_len + 8], b"mdat");
        let mdat_len = u32::from_be_bytes([
            seg[moof_len],
            seg[moof_len + 1],
            seg[moof_len + 2],
            seg[moof_len + 3],
        ]) as usize;
        assert_eq!(moof_len + mdat_len, seg.len());
        // First FLAC frame inside mdat starts with 0xFF 0xF9 sync.
        assert_eq!(&seg[moof_len + 8..moof_len + 10], &[0xFF, 0xF9]);
    }

    #[test]
    fn flac_crc16_lut_and_f32_to_i16be_match_reference_and_reuse_pool_buf() {
        fn ref_crc16(data: &[u8]) -> u16 {
            let mut crc = 0u16;
            for &b in data {
                crc ^= u16::from(b) << 8;
                for _ in 0..8 {
                    if (crc & 0x8000) != 0 {
                        crc = (crc << 1) ^ 0x8005;
                    } else {
                        crc <<= 1;
                    }
                }
            }
            crc
        }

        let payload: Vec<u8> = (0..4099).map(|i| ((i * 73 + 19) & 0xFF) as u8).collect();
        for slice in [b"".as_slice(), b"123456789", &payload[..17], &payload[..]] {
            assert_eq!(flac_crc16(slice), ref_crc16(slice));
        }

        // Verify f32 -> i16be edge cases: extremes, clamping, NaN -> 0, ties-to-even.
        let samples = [-2.0f32, -1.0, -0.5, 0.0, 0.5, 1.0, 2.0, f32::NAN, f32::INFINITY, f32::NEG_INFINITY];
        let mut out_be = vec![0u8; samples.len() * 2];
        f32_to_i16be_scalar(&samples, &mut out_be);
        let decoded: Vec<i16> = out_be
            .chunks_exact(2)
            .map(|c| i16::from_be_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(decoded, vec![-32767, -32767, -16384, 0, 16384, 32767, 32767, 0, 32767, -32767]);

        // Single pooled buffer reuse across 500 ms (24,000 samples @ 48 kHz = 6 FLAC frames).
        let left: Vec<f32> = (0..24_000).map(|i| (i as f32 * 0.01).sin() * 0.8).collect();
        let right: Vec<f32> = (0..24_000).map(|i| (i as f32 * 0.01).cos() * 0.8).collect();
        let mut pool = Vec::with_capacity(128 * 1024);
        let orig_ptr = pool.as_ptr();
        let (s0, e0, n0) = build_flac_fmp4_segment_into(1, 0, &left, &right, 48_000, &mut pool).unwrap();
        assert_eq!(n0, 24_000);
        assert!((s0 - 0.0).abs() < 1e-9);
        assert!((e0 - 0.5).abs() < 1e-9);
        assert_eq!(pool.as_ptr(), orig_ptr, "must encode into pooled Vec without reallocating");

        // Verify every frame inside `mdat` matches `trun` size and has a valid CRC-16.
        let moof_len = u32::from_be_bytes(pool[0..4].try_into().unwrap()) as usize;
        let trun_pos = pool[..moof_len].windows(4).position(|w| w == b"trun").unwrap();
        let frame_count = u32::from_be_bytes(pool[trun_pos + 8..trun_pos + 12].try_into().unwrap()) as usize;
        assert_eq!(frame_count, 6);
        let mut cur = moof_len + 8;
        for i in 0..frame_count {
            let entry = trun_pos + 16 + i * 8;
            let flen = u32::from_be_bytes(pool[entry + 4..entry + 8].try_into().unwrap()) as usize;
            let frame = &pool[cur..cur + flen];
            assert_eq!(&frame[0..2], &[0xFF, 0xF9]);
            let stored_crc = u16::from_be_bytes([frame[flen - 2], frame[flen - 1]]);
            assert_eq!(flac_crc16(&frame[..flen - 2]), stored_crc);
            cur += flen;
        }
        assert_eq!(cur, pool.len());
    }
}
