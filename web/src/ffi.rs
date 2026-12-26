//! The wasm boundary: the only place this crate touches an extern host call, the global allocator,
//! a Worker-owned raw pointer, or the SIMD128 unaligned loads. Every other module is safe Rust and
//! the crate root denies `unsafe_code`, so the engine cannot grow a new unsafe hole without this file.
#![allow(unsafe_code)]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

// O(1) bitmapped TLSF allocator keeps per-frame VideoPlane/deblock churn off dlmalloc's slow linear lists.
#[cfg(target_arch = "wasm32")]
#[global_allocator]
static ALLOCATOR: talc::TalckWasm = unsafe { talc::TalckWasm::new_global() };

pub const HOST_WOULD_BLOCK: isize = -2;

#[cfg(not(test))]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn host_stream_len() -> u64;
    fn host_read_at(offset: u64, dst: *mut u8, len: usize) -> isize;
}

#[cfg(test)]
pub(crate) mod test_host {
    use std::cell::RefCell;

    type ReadFn = Box<dyn FnMut(u64, &mut [u8]) -> isize>;

    thread_local! {
        static LEN: RefCell<u64> = const { RefCell::new(0) };
        static READER: RefCell<Option<ReadFn>> = RefCell::new(None);
    }

    pub(crate) fn install<F>(len: u64, f: F)
    where
        F: FnMut(u64, &mut [u8]) -> isize + 'static,
    {
        LEN.with(|l| *l.borrow_mut() = len);
        READER.with(|r| *r.borrow_mut() = Some(Box::new(f)));
    }

    pub(crate) fn clear() {
        LEN.with(|l| *l.borrow_mut() = 0);
        READER.with(|r| *r.borrow_mut() = None);
    }

    pub(crate) fn len() -> u64 {
        LEN.with(|l| *l.borrow())
    }

    pub(crate) fn read_at(offset: u64, dst: &mut [u8]) -> isize {
        READER.with(|r| match r.borrow_mut().as_mut() {
            Some(f) => f(offset, dst),
            None => -1,
        })
    }
}

pub fn stream_len() -> u64 {
    #[cfg(test)]
    {
        test_host::len()
    }
    #[cfg(not(test))]
    unsafe {
        host_stream_len()
    }
}

/// Fill `dst` from the Worker's stream at `offset`; the Worker returns the byte count, negative on error.
pub fn read_at(offset: u64, dst: &mut [u8]) -> isize {
    #[cfg(test)]
    {
        test_host::read_at(offset, dst)
    }
    #[cfg(not(test))]
    unsafe {
        host_read_at(offset, dst.as_mut_ptr(), dst.len())
    }
}

/// The `pt_open` extension buffer the Worker allocated for the length of the call.
///
/// # Safety
/// `ptr` must point at `len` readable bytes that stay alive for the returned slice.
pub unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    unsafe { std::slice::from_raw_parts(ptr, len) }
}

/// Fallible raw allocation for the Worker; returns null on OOM instead of trapping the WASM module.
pub fn alloc_buf(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let mut v = Vec::<u8>::new();
    if v.try_reserve_exact(len).is_err() {
        return core::ptr::null_mut();
    }
    let ptr = v.as_mut_ptr();
    std::mem::forget(v);
    ptr
}

/// The block behind a `pt_alloc` pointer.
///
/// # Safety
/// `ptr`/`len` must be exactly what `pt_alloc` returned and the Worker must not have freed it twice.
pub unsafe fn drop_vec(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(unsafe { Vec::from_raw_parts(ptr, 0, len) });
    }
}

/// Pack two f32 planes little-endian, L then R, into the pooled output buffer the Worker reads.
pub fn pack_audio_f32(out: &mut Vec<u8>, left: &[f32], right: &[f32]) {
    let frames = left.len().min(right.len());
    out.clear();
    out.reserve(frames * 8);
    if frames > 0 {
        // SAFETY: f32 is Pod with identical little-endian representation on wasm32/arm64/x86.
        unsafe {
            out.extend_from_slice(std::slice::from_raw_parts(left.as_ptr().cast::<u8>(), frames * 4));
            out.extend_from_slice(std::slice::from_raw_parts(right.as_ptr().cast::<u8>(), frames * 4));
        }
    }
}

/// C1-continuous soft-knee limiter with NaN/Inf -> 0.0 guard: identity for |x| <= 0.95,
/// smoothly compresses |x| > 0.95 into (0.95, 1.0) via rational soft-clip.
#[inline]
pub fn soft_limit_f32(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let ax = x.abs();
    if ax <= 0.95 {
        return x;
    }
    let over = ax - 0.95;
    let mag = 0.95 + 0.05 * (over / (0.05 + over));
    mag.copysign(x)
}

#[cfg(target_arch = "wasm32")]
#[inline]
fn soft_limit_f32x4(v: v128) -> v128 {
    let zero_v = f32x4_splat(0.0);
    let inf_v = f32x4_splat(f32::INFINITY);
    let knee_v = f32x4_splat(0.95);
    let headroom_v = f32x4_splat(0.05);
    let sign_mask = u32x4_splat(0x8000_0000);
    let av = f32x4_abs(v);
    let finite_mask = f32x4_lt(av, inf_v);
    let clean = v128_bitselect(v, zero_v, finite_mask);
    let ax = v128_bitselect(av, zero_v, finite_mask);
    let over = f32x4_pmax(zero_v, f32x4_sub(ax, knee_v));
    let compressed = f32x4_add(
        knee_v,
        f32x4_mul(headroom_v, f32x4_div(over, f32x4_add(headroom_v, over))),
    );
    let mag = v128_bitselect(compressed, ax, f32x4_gt(ax, knee_v));
    v128_or(v128_and(clean, sign_mask), mag)
}

#[cfg(target_arch = "wasm32")]
pub fn decode_f32le_clamped_simd(src_bytes: &[u8], dst: &mut [f32]) {
    let n = dst.len().min(src_bytes.len() / 4);
    let vecs = n / 4;
    let sp = src_bytes.as_ptr();
    let dp = dst.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            let v = v128_load(sp.add(i * 16) as *const v128);
            v128_store(dp.add(i * 4) as *mut v128, soft_limit_f32x4(v));
        }
    }
    for i in (vecs * 4)..n {
        let b = &src_bytes[i * 4..i * 4 + 4];
        let s = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        dst[i] = soft_limit_f32(s);
    }
}

#[cfg(target_arch = "wasm32")]
pub fn accum_f32le_plane_simd(src_bytes: &[u8], gl: f32, gr: f32, dst_l: &mut [f32], dst_r: &mut [f32]) {
    let n = dst_l.len().min(dst_r.len()).min(src_bytes.len() / 4);
    let vecs = n / 4;
    let gl_v = f32x4_splat(gl);
    let gr_v = f32x4_splat(gr);
    let zero_v = f32x4_splat(0.0);
    let inf_v = f32x4_splat(f32::INFINITY);
    let sp = src_bytes.as_ptr();
    let lp = dst_l.as_mut_ptr();
    let rp = dst_r.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            let v = v128_load(sp.add(i * 16) as *const v128);
            let finite_mask = f32x4_lt(f32x4_abs(v), inf_v);
            let clean = v128_bitselect(v, zero_v, finite_mask);
            if gl != 0.0 {
                let cur_l = v128_load(lp.add(i * 4) as *const v128);
                v128_store(lp.add(i * 4) as *mut v128, f32x4_add(cur_l, f32x4_mul(clean, gl_v)));
            }
            if gr != 0.0 {
                let cur_r = v128_load(rp.add(i * 4) as *const v128);
                v128_store(rp.add(i * 4) as *mut v128, f32x4_add(cur_r, f32x4_mul(clean, gr_v)));
            }
        }
    }
    for i in (vecs * 4)..n {
        let b = &src_bytes[i * 4..i * 4 + 4];
        let s = f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        if s.is_finite() {
            dst_l[i] += s * gl;
            dst_r[i] += s * gr;
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub fn clamp_stereo_simd(dst_l: &mut [f32], dst_r: &mut [f32]) {
    for slice in [dst_l, dst_r] {
        let n = slice.len();
        let vecs = n / 4;
        let p = slice.as_mut_ptr();
        for i in 0..vecs {
            unsafe {
                let v = v128_load(p.add(i * 4) as *const v128);
                v128_store(p.add(i * 4) as *mut v128, soft_limit_f32x4(v));
            }
        }
        for x in &mut slice[vecs * 4..] {
            *x = soft_limit_f32(*x);
        }
    }
}

/// 10-bit little-endian samples to 8-bit with 4x4 Bayer ordered dithering, 16 pixels per two SIMD ops.
/// Exact multiples of 4 (`px & 3 == 0`) remain untouched while fractional 10-bit steps dither across 2x2 quads.
#[cfg(target_arch = "wasm32")]
pub fn pack_u16_to_u8(src_row: &[u8], dst_row: &mut [u8], row: usize) {
    const BAYER_4X4: [[u16; 4]; 4] = [
        [0, 2, 1, 3],
        [3, 1, 2, 0],
        [1, 3, 0, 2],
        [2, 0, 3, 1],
    ];
    let d4 = BAYER_4X4[row & 3];
    let d = u16x8(d4[0], d4[1], d4[2], d4[3], d4[0], d4[1], d4[2], d4[3]);
    let cols = dst_row.len().min(src_row.len() / 2);
    let chunks16 = cols / 16;
    let sp = src_row.as_ptr();
    let dp = dst_row.as_mut_ptr();
    for i in 0..chunks16 {
        unsafe {
            let lo = u16x8_shr(u16x8_add(v128_load(sp.add(i * 32) as *const v128), d), 2);
            let hi = u16x8_shr(u16x8_add(v128_load(sp.add(i * 32 + 16) as *const v128), d), 2);
            let packed = u8x16_narrow_i16x8(lo, hi);
            v128_store(dp.add(i * 16) as *mut v128, packed);
        }
    }
    for i in (chunks16 * 16)..cols {
        let px = u16::from_le_bytes([src_row[i * 2], src_row[i * 2 + 1]]);
        dst_row[i] = ((px + d4[i & 3]) >> 2).min(255) as u8;
    }
}

/// Two 4:2:2 chroma rows averaged with the hardware rounded-average instruction.
#[cfg(target_arch = "wasm32")]
pub fn average_rows(row0: &[u8], row1: &[u8], drow: &mut [u8]) {
    let cwu = drow.len().min(row0.len()).min(row1.len());
    let chunks16 = cwu / 16;
    for i in 0..chunks16 {
        unsafe {
            let a = v128_load(row0.as_ptr().add(i * 16) as *const v128);
            let b = v128_load(row1.as_ptr().add(i * 16) as *const v128);
            v128_store(drow.as_mut_ptr().add(i * 16) as *mut v128, u8x16_avgr(a, b));
        }
    }
    for i in (chunks16 * 16)..cwu {
        drow[i] = ((u16::from(row0[i]) + u16::from(row1[i]) + 1) >> 1) as u8;
    }
}

/// SIMD128 stereo downmix of interleaved 32-bit signed PCM (e.g. 5.1 / 7.1 TrueHD & LPCM).
#[cfg(target_arch = "wasm32")]
pub fn downmix_s32le_simd(
    plane: &[u8],
    ch: usize,
    avail: usize,
    gains: &[[f32; 2]],
    dl: &mut [f32],
    dr: &mut [f32],
) {
    const SCALE: f32 = 1.0 / 2_147_483_648.0;
    if ch == 8 && gains.len() >= 8 {
        let gl0 = f32x4(gains[0][0] * SCALE, gains[1][0] * SCALE, gains[2][0] * SCALE, gains[3][0] * SCALE);
        let gl1 = f32x4(gains[4][0] * SCALE, gains[5][0] * SCALE, gains[6][0] * SCALE, gains[7][0] * SCALE);
        let gr0 = f32x4(gains[0][1] * SCALE, gains[1][1] * SCALE, gains[2][1] * SCALE, gains[3][1] * SCALE);
        let gr1 = f32x4(gains[4][1] * SCALE, gains[5][1] * SCALE, gains[6][1] * SCALE, gains[7][1] * SCALE);
        let sp = plane.as_ptr();
        for i in 0..avail {
            unsafe {
                let f0 = f32x4_convert_i32x4(v128_load(sp.add(i * 32) as *const v128));
                let f1 = f32x4_convert_i32x4(v128_load(sp.add(i * 32 + 16) as *const v128));
                let l4 = f32x4_add(f32x4_mul(f0, gl0), f32x4_mul(f1, gl1));
                let r4 = f32x4_add(f32x4_mul(f0, gr0), f32x4_mul(f1, gr1));
                let lp = f32x4_add(l4, i32x4_shuffle::<2, 3, 0, 1>(l4, l4));
                let rp = f32x4_add(r4, i32x4_shuffle::<2, 3, 0, 1>(r4, r4));
                let l = f32x4_extract_lane::<0>(lp) + f32x4_extract_lane::<1>(lp);
                let r = f32x4_extract_lane::<0>(rp) + f32x4_extract_lane::<1>(rp);
                dl[i] = soft_limit_f32(l);
                dr[i] = soft_limit_f32(r);
            }
        }
        return;
    }
    if ch == 6 && gains.len() >= 6 {
        let gl0 = f32x4(gains[0][0] * SCALE, gains[1][0] * SCALE, gains[2][0] * SCALE, gains[3][0] * SCALE);
        let gr0 = f32x4(gains[0][1] * SCALE, gains[1][1] * SCALE, gains[2][1] * SCALE, gains[3][1] * SCALE);
        let g4l = gains[4][0] * SCALE;
        let g5l = gains[5][0] * SCALE;
        let g4r = gains[4][1] * SCALE;
        let g5r = gains[5][1] * SCALE;
        let sp = plane.as_ptr();
        for i in 0..avail {
            unsafe {
                let base = sp.add(i * 24);
                let f0 = f32x4_convert_i32x4(v128_load(base as *const v128));
                let s4 = i32::from_le_bytes(*base.add(16).cast::<[u8; 4]>()) as f32;
                let s5 = i32::from_le_bytes(*base.add(20).cast::<[u8; 4]>()) as f32;
                let l4 = f32x4_mul(f0, gl0);
                let r4 = f32x4_mul(f0, gr0);
                let lp = f32x4_add(l4, i32x4_shuffle::<2, 3, 0, 1>(l4, l4));
                let rp = f32x4_add(r4, i32x4_shuffle::<2, 3, 0, 1>(r4, r4));
                let l = f32x4_extract_lane::<0>(lp) + f32x4_extract_lane::<1>(lp) + s4 * g4l + s5 * g5l;
                let r = f32x4_extract_lane::<0>(rp) + f32x4_extract_lane::<1>(rp) + s4 * g4r + s5 * g5r;
                dl[i] = soft_limit_f32(l);
                dr[i] = soft_limit_f32(r);
            }
        }
        return;
    }
    for (i, frame) in plane[..avail * ch * 4].chunks_exact(ch * 4).enumerate() {
        let mut l = 0.0f32;
        let mut r = 0.0f32;
        for (b, &[gl, gr]) in frame.chunks_exact(4).zip(&gains[..ch]) {
            let s = i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 * SCALE;
            l += s * gl;
            r += s * gr;
        }
        dl[i] = soft_limit_f32(l);
        dr[i] = soft_limit_f32(r);
    }
}

/// SIMD128 deinterleave + NaN/Inf guard + soft-knee limiter for stereo interleaved f32le PCM (4 stereo frames/iter).
#[cfg(target_arch = "wasm32")]
pub fn deinterleave_f32le_stereo_simd(plane: &[u8], avail: usize, dl: &mut [f32], dr: &mut [f32]) {
    let n = avail.min(dl.len()).min(dr.len()).min(plane.len() / 8);
    let vecs = n / 4;
    let sp = plane.as_ptr();
    let lp = dl.as_mut_ptr();
    let rp = dr.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            // Each load holds [L0, R0, L1, R1] and [L2, R2, L3, R3].
            let a = v128_load(sp.add(i * 32) as *const v128);
            let b = v128_load(sp.add(i * 32 + 16) as *const v128);
            let l_raw = i32x4_shuffle::<0, 2, 4, 6>(a, b);
            let r_raw = i32x4_shuffle::<1, 3, 5, 7>(a, b);
            v128_store(lp.add(i * 4) as *mut v128, soft_limit_f32x4(l_raw));
            v128_store(rp.add(i * 4) as *mut v128, soft_limit_f32x4(r_raw));
        }
    }
    for i in (vecs * 4)..n {
        let base = i * 8;
        let l = f32::from_le_bytes([plane[base], plane[base + 1], plane[base + 2], plane[base + 3]]);
        let r = f32::from_le_bytes([plane[base + 4], plane[base + 5], plane[base + 6], plane[base + 7]]);
        dl[i] = soft_limit_f32(l);
        dr[i] = soft_limit_f32(r);
    }
}

/// SIMD128 deinterleave + scale for stereo interleaved s16le PCM (4 stereo frames/iter).
#[cfg(target_arch = "wasm32")]
pub fn deinterleave_s16le_stereo_simd(plane: &[u8], avail: usize, dl: &mut [f32], dr: &mut [f32]) {
    const SCALE: f32 = 1.0 / 32768.0;
    let n = avail.min(dl.len()).min(dr.len()).min(plane.len() / 4);
    let vecs = n / 4;
    let scale_v = f32x4_splat(SCALE);
    let sp = plane.as_ptr();
    let lp = dl.as_mut_ptr();
    let rp = dr.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            // [L0, R0, L1, R1, L2, R2, L3, R3] as i16x8
            let v = v128_load(sp.add(i * 16) as *const v128);
            let l_i16 = i16x8_shuffle::<0, 2, 4, 6, 0, 2, 4, 6>(v, v);
            let r_i16 = i16x8_shuffle::<1, 3, 5, 7, 1, 3, 5, 7>(v, v);
            let l_f = f32x4_mul(f32x4_convert_i32x4(i32x4_extend_low_i16x8(l_i16)), scale_v);
            let r_f = f32x4_mul(f32x4_convert_i32x4(i32x4_extend_low_i16x8(r_i16)), scale_v);
            v128_store(lp.add(i * 4) as *mut v128, l_f);
            v128_store(rp.add(i * 4) as *mut v128, r_f);
        }
    }
    for i in (vecs * 4)..n {
        let base = i * 4;
        dl[i] = i16::from_le_bytes([plane[base], plane[base + 1]]) as f32 * SCALE;
        dr[i] = i16::from_le_bytes([plane[base + 2], plane[base + 3]]) as f32 * SCALE;
    }
}

/// SIMD128 planar s16le accumulate into stereo f32 buffers (8 samples/iter).
#[cfg(target_arch = "wasm32")]
pub fn accum_s16le_plane_simd(src_bytes: &[u8], sl: f32, sr: f32, dst_l: &mut [f32], dst_r: &mut [f32]) {
    let n = dst_l.len().min(dst_r.len()).min(src_bytes.len() / 2);
    let vecs = n / 8;
    let sl_v = f32x4_splat(sl);
    let sr_v = f32x4_splat(sr);
    let sp = src_bytes.as_ptr();
    let lp = dst_l.as_mut_ptr();
    let rp = dst_r.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            let raw = v128_load(sp.add(i * 16) as *const v128);
            let f_lo = f32x4_convert_i32x4(i32x4_extend_low_i16x8(raw));
            let f_hi = f32x4_convert_i32x4(i32x4_extend_high_i16x8(raw));
            if sl != 0.0 {
                let cl0 = v128_load(lp.add(i * 8) as *const v128);
                let cl1 = v128_load(lp.add(i * 8 + 4) as *const v128);
                v128_store(lp.add(i * 8) as *mut v128, f32x4_add(cl0, f32x4_mul(f_lo, sl_v)));
                v128_store(lp.add(i * 8 + 4) as *mut v128, f32x4_add(cl1, f32x4_mul(f_hi, sl_v)));
            }
            if sr != 0.0 {
                let cr0 = v128_load(rp.add(i * 8) as *const v128);
                let cr1 = v128_load(rp.add(i * 8 + 4) as *const v128);
                v128_store(rp.add(i * 8) as *mut v128, f32x4_add(cr0, f32x4_mul(f_lo, sr_v)));
                v128_store(rp.add(i * 8 + 4) as *mut v128, f32x4_add(cr1, f32x4_mul(f_hi, sr_v)));
            }
        }
    }
    for i in (vecs * 8)..n {
        let s = i16::from_le_bytes([src_bytes[i * 2], src_bytes[i * 2 + 1]]) as f32;
        dst_l[i] += s * sl;
        dst_r[i] += s * sr;
    }
}

/// SIMD128 planar s32le accumulate into stereo f32 buffers (4 samples/iter).
#[cfg(target_arch = "wasm32")]
pub fn accum_s32le_plane_simd(src_bytes: &[u8], sl: f32, sr: f32, dst_l: &mut [f32], dst_r: &mut [f32]) {
    let n = dst_l.len().min(dst_r.len()).min(src_bytes.len() / 4);
    let vecs = n / 4;
    let sl_v = f32x4_splat(sl);
    let sr_v = f32x4_splat(sr);
    let sp = src_bytes.as_ptr();
    let lp = dst_l.as_mut_ptr();
    let rp = dst_r.as_mut_ptr();
    for i in 0..vecs {
        unsafe {
            let f = f32x4_convert_i32x4(v128_load(sp.add(i * 16) as *const v128));
            if sl != 0.0 {
                let cl = v128_load(lp.add(i * 4) as *const v128);
                v128_store(lp.add(i * 4) as *mut v128, f32x4_add(cl, f32x4_mul(f, sl_v)));
            }
            if sr != 0.0 {
                let cr = v128_load(rp.add(i * 4) as *const v128);
                v128_store(rp.add(i * 4) as *mut v128, f32x4_add(cr, f32x4_mul(f, sr_v)));
            }
        }
    }
    for i in (vecs * 4)..n {
        let b = &src_bytes[i * 4..i * 4 + 4];
        let s = i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32;
        dst_l[i] += s * sl;
        dst_r[i] += s * sr;
    }
}

/// SIMD128 2x2 box-filter for 4:4:4 -> 4:2:0 chroma subsampling (8 output pixels/iter).
#[cfg(target_arch = "wasm32")]
pub fn subsample_444_row_simd(row0: &[u8], row1: &[u8], drow: &mut [u8]) {
    let cwu = drow.len().min(row0.len() / 2).min(row1.len() / 2);
    let chunks8 = cwu / 8;
    let r0p = row0.as_ptr();
    let r1p = row1.as_ptr();
    let dp = drow.as_mut_ptr();
    for i in 0..chunks8 {
        unsafe {
            let v0 = v128_load(r0p.add(i * 16) as *const v128);
            let v1 = v128_load(r1p.add(i * 16) as *const v128);
            // Average vertically first, then pair horizontally via even/odd byte shuffles.
            let vavg = u8x16_avgr(v0, v1);
            let even = i8x16_shuffle::<0, 2, 4, 6, 8, 10, 12, 14, 0, 2, 4, 6, 8, 10, 12, 14>(vavg, vavg);
            let odd = i8x16_shuffle::<1, 3, 5, 7, 9, 11, 13, 15, 1, 3, 5, 7, 9, 11, 13, 15>(vavg, vavg);
            let out = u8x16_avgr(even, odd);
            v128_store64_lane::<0>(out, dp.add(i * 8) as *mut u64);
        }
    }
    for cx in (chunks8 * 8)..drow.len() {
        let x0 = (cx * 2).min(row0.len().saturating_sub(1));
        let x1 = (cx * 2 + 1).min(row0.len().saturating_sub(1));
        let sum = u16::from(row0[x0]) + u16::from(row0[x1]) + u16::from(row1[x0]) + u16::from(row1[x1]) + 2;
        drow[cx] = (sum >> 2) as u8;
    }
}

/// Fast SIMD128 scan for first and last non-transparent pixel (`alpha != 0`) in an RGBA row.
#[cfg(target_arch = "wasm32")]
pub fn find_nonzero_alpha_bounds(row: &[u8]) -> Option<(usize, usize)> {
    let px_count = row.len() / 4;
    let chunks4 = px_count / 4;
    let alpha_mask = u32x4_splat(0xFF00_0000);
    let zero = i32x4_splat(0);
    let rp = row.as_ptr();
    let mut first: Option<usize> = None;
    let mut last = 0usize;
    for i in 0..chunks4 {
        let m = unsafe {
            let v = v128_load(rp.add(i * 16) as *const v128);
            let a = v128_and(v, alpha_mask);
            i32x4_bitmask(i32x4_ne(a, zero))
        };
        if m != 0 {
            let lo = (m.trailing_zeros() as usize) + i * 4;
            let hi = (3 - (m as u8).leading_zeros().saturating_sub(4) as usize) + i * 4;
            if first.is_none() {
                first = Some(lo);
            }
            last = hi;
        }
    }
    for px in (chunks4 * 4)..px_count {
        if row[px * 4 + 3] != 0 {
            if first.is_none() {
                first = Some(px);
            }
            last = px;
        }
    }
    first.map(|f| (f, last))
}

/// SIMD128 `f32 -> i16be` PCM conversion for lossless verbatim FLAC subframes (8 samples/iter).
/// Uses IEEE round-to-nearest-even (`f32x4.nearest`), saturating int conversion (`NaN -> 0`),
/// and a single byte-swap shuffle from little-endian `i16x8` to big-endian bytes.
#[cfg(target_arch = "wasm32")]
pub fn f32_to_i16be_simd(src: &[f32], dst: &mut [u8]) {
    let n = src.len().min(dst.len() / 2);
    let chunks8 = n / 8;
    let scale = f32x4_splat(32767.0);
    let lo_v = f32x4_splat(-32767.0);
    let hi_v = f32x4_splat(32767.0);
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    for i in 0..chunks8 {
        unsafe {
            let f0 = f32x4_mul(v128_load(sp.add(i * 8) as *const v128), scale);
            let f1 = f32x4_mul(v128_load(sp.add(i * 8 + 4) as *const v128), scale);
            let c0 = f32x4_pmax(f32x4_pmin(f0, hi_v), lo_v);
            let c1 = f32x4_pmax(f32x4_pmin(f1, hi_v), lo_v);
            let i0 = i32x4_trunc_sat_f32x4(f32x4_nearest(c0));
            let i1 = i32x4_trunc_sat_f32x4(f32x4_nearest(c1));
            let packed_le = i16x8_narrow_i32x4(i0, i1);
            let packed_be = i8x16_shuffle::<1, 0, 3, 2, 5, 4, 7, 6, 9, 8, 11, 10, 13, 12, 15, 14>(
                packed_le, packed_le,
            );
            v128_store(dp.add(i * 16) as *mut v128, packed_be);
        }
    }
    for i in (chunks8 * 8)..n {
        let q = (src[i] * 32767.0).clamp(-32767.0, 32767.0).round_ties_even() as i16;
        let b = q.to_be_bytes();
        dst[i * 2] = b[0];
        dst[i * 2 + 1] = b[1];
    }
}
