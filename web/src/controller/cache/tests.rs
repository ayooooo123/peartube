use super::*;

#[test]
fn stream_cache_stores_bytes_in_wasm_and_never_evicts_blocks_ahead_of_read_cursor() {
    let mut cache = StreamCache::default();
    cache.last_posted_block = 5;
    for idx in 0..MAX_CACHE_BLOCKS as u32 {
        assert_eq!(cache.put_block_bytes(idx, &[idx as u8; 64]), -1);
    }
    assert_eq!(cache.block_count(), MAX_CACHE_BLOCKS as u32);
    let mut dst = [0u8; 16];
    for idx in 1..5u32 {
        let n = cache.read_cached(u64::from(idx) * STREAM_BLOCK_BYTES, &mut dst, true);
        assert_eq!(n, 16);
        assert_eq!(dst[0], idx as u8);
    }
    cache.last_posted_block = 5;
    let next_idx = MAX_CACHE_BLOCKS as u32;
    let evicted = cache.put_block_bytes(next_idx, &[next_idx as u8; 64]);
    assert_eq!(evicted, 0);

    cache.put_head_bytes(&[0xAA; 64]);
    cache.set_partial_bytes(0, &[0xBB; 64]);
    cache.put_block_bytes(2048, &[0xCC; 64]);
    let off_4gib = 2048u64 * STREAM_BLOCK_BYTES;
    assert_eq!(off_4gib as u32, 0);
    let n_4gib = cache.read_cached(off_4gib, &mut dst, true);
    assert_eq!(n_4gib, 16);
    assert_eq!(dst, [0xCC; 16]);
    assert_eq!(cache.read_cached(4096u64 * STREAM_BLOCK_BYTES, &mut dst, true), 0);

    assert_eq!(PlayerController::evaluate_return_sync(true, true, false, 20.0, 12.0, 4.0, false), (2, 20.0));
    assert_eq!(PlayerController::evaluate_return_sync(true, true, false, 20.0, 12.0, 0.0, true), (1, 20.0));
    assert_eq!(PlayerController::evaluate_return_sync(true, true, false, 20.0, 12.0, 0.0, false), (3, 20.0));
    assert_eq!(PlayerController::evaluate_return_sync(false, true, true, 15.0, 15.0, 0.0, false), (3, 15.0));
}

#[test]
fn progressive_chunk_streaming_and_pinning_work_without_half_block_stalls() {
    let mut cache = StreamCache::default();
    let stream_len = 100 * STREAM_BLOCK_BYTES;
    cache.set_stream_len(stream_len);
    assert_eq!(cache.put_block_bytes(99, &[0xEE; 128]), -1);

    let p0 = cache.alloc_chunk_slot(0, 0, 262_144);
    assert!(!p0.is_null());
    cache.blocks.iter_mut().find(|b| b.idx == 0).unwrap().data[..262_144].fill(0x11);
    assert_eq!(cache.commit_chunk_slot(0, 262_144, false), -1);
    let st_partial = cache.block_state(0);
    assert_eq!(st_partial & 0x8000_0000, 0, "not complete yet");
    assert_eq!(st_partial & 0x7fff_ffff, 262_144);

    let mut out = [0u8; 64];
    assert_eq!(cache.read_cached(0, &mut out, true), 64);
    assert_eq!(out, [0x11; 64]);

    let y0 = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
    assert_eq!(y0 & 1, 0, "must keep decoding while >= 128 KiB remains cached");

    cache.last_read_offset = 204_800;
    cache.set_worker_inflight(0, true);
    let y1 = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
    assert_eq!(y1 & 1, 1, "must yield when < 128 KiB cached ahead and block 0 is actively streaming");
    let y2 = cache.should_yield_for_next_block(true, false, stream_len, 3500.0);
    assert_eq!(y2 & 1, 1, "must hold off sync XHR while Worker streaming fetch is active");

    let p1 = cache.alloc_chunk_slot(0, 262_144, STREAM_BLOCK_BYTES as usize - 262_144);
    assert!(!p1.is_null());
    assert_eq!(cache.commit_chunk_slot(0, STREAM_BLOCK_BYTES as usize, true), -1);
    cache.set_worker_inflight(0, false);
    assert_ne!(cache.block_state(0) & 0x8000_0000, 0, "block 0 marked complete");
    assert_eq!(cache.waiting_for_block, -1, "commit wakes waiting pump");

    cache.set_worker_inflight(50, true);
    cache.put_block_bytes(50, &[0x50; 64]);
    cache.last_posted_block = 60;
    for idx in 1..70u32 {
        if idx == 50 {
            continue;
        }
        let ev = cache.put_block_bytes(idx, &[idx as u8; 64]);
        assert_ne!(ev, 99, "pinned tail Cues block must never be evicted");
        assert_ne!(ev, 50, "active in-flight block must never be evicted");
    }
    assert_ne!(cache.block_state(99), 0, "tail block still cached");
    assert_ne!(cache.block_state(50), 0, "in-flight block still cached");
}

#[test]
fn tail_probe_and_boundary_guard_eliminate_seek_and_open_sync_xhrs() {
    let mut cache = StreamCache::default();
    let stream_len = 100 * STREAM_BLOCK_BYTES;
    cache.set_stream_len(stream_len);
    let tail_start = stream_len - (8 * 1024 * 1024);
    cache.put_tail_bytes(tail_start, &vec![0xAB; 8 * 1024 * 1024]);
    assert!(cache.has_tail_covering(tail_start, stream_len));
    let big_head = vec![0xCD; 1024 * 1024];
    cache.put_head_bytes(&big_head);
    for idx in 1..80u32 {
        let _ = cache.put_block_bytes(idx, &[idx as u8; 64]);
    }
    let mut buf = [0u8; 32];
    assert_eq!(cache.read_cached(tail_start + 1024, &mut buf, false), 32);
    assert_eq!(buf, [0xAB; 32]);
    assert_eq!(cache.read_cached(600 * 1024, &mut buf, false), 32);
    assert_eq!(buf, [0xCD; 32]);
    assert_eq!(cache.read_cached(800 * 1024, &mut buf, false), 0);

    let mut cache2 = StreamCache::default();
    cache2.set_stream_len(stream_len);
    cache2.put_block_bytes(10, &vec![0x10; STREAM_BLOCK_BYTES as usize]);
    cache2.set_worker_inflight(11, true);
    cache2.last_read_offset = (11 * STREAM_BLOCK_BYTES - 256 * 1024) as i64;
    let y_guard = cache2.should_yield_for_next_block(true, false, stream_len, 1000.0);
    assert_eq!(y_guard & 1, 1, "must yield near 2 MiB boundary when next_blk is in-flight with 0 bytes");

    let p = cache2.alloc_chunk_slot(11, 0, 524_288);
    assert!(!p.is_null());
    assert_eq!(cache2.commit_chunk_slot(11, 524_288, false), -1);
    let y_clear = cache2.should_yield_for_next_block(true, false, stream_len, 1020.0);
    assert_eq!(y_clear & 1, 0, "must resume as soon as >=768 KiB total ahead lands");
}

#[test]
fn prewarm_slot_promote_and_cross_block_partial_avail_ahead() {
    let mut cache = StreamCache::default();
    let stream_len = 100 * STREAM_BLOCK_BYTES;
    cache.set_stream_len(stream_len);

    let prewarm_start = 11 * STREAM_BLOCK_BYTES - 256 * 1024;
    let prewarm_len = 2 * 1024 * 1024 + 512 * 1024;
    let mut payload = vec![0x5Au8; prewarm_len];
    payload[0] = 0x12;
    payload[prewarm_len - 1] = 0x34;
    cache.set_prewarm_bytes(prewarm_start, &payload);
    assert_eq!(cache.prewarm_end(), prewarm_start + prewarm_len as u64);

    let mut probe = [0u8; 4];
    assert_eq!(cache.read_cached(prewarm_start, &mut probe, false), 4);
    assert_eq!(probe, [0x12, 0x5A, 0x5A, 0x5A]);
    assert_eq!(cache.read_cached(prewarm_start + prewarm_len as u64 - 1, &mut probe[..1], false), 1);
    assert_eq!(probe[0], 0x34);

    let orig_ptr = cache.seek_prewarm_data.as_ptr();
    assert!(cache.promote_prewarm());
    assert_eq!(cache.partial_data.as_ptr(), orig_ptr, "promote_prewarm must move buffer with 0 memcpy");
    assert_eq!(cache.partial_start, prewarm_start);
    assert_eq!(cache.prewarm_end(), 0);
    assert!(!cache.promote_prewarm(), "second promote on empty prewarm returns false");

    cache.set_worker_inflight(11, true);
    cache.last_read_offset = prewarm_start as i64;
    let y_cross = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
    assert_eq!(y_cross & 1, 0, "cross-block partial_data (2.5 MiB ahead) must not stall at blk_end");

    let append_start = prewarm_start + prewarm_len as u64;
    cache.append_partial_bytes(append_start, &vec![0x77u8; 3 * 1024 * 1024]);
    assert_eq!(cache.partial_data.len(), prewarm_len + 3 * 1024 * 1024);

    cache.set_prewarm_bytes(1024, &[0xAA; 64]);
    assert_eq!(cache.prewarm_end(), 1088);
    cache.clear_prewarm();
    assert_eq!(cache.prewarm_end(), 0);
}

#[test]
fn seek_burst_partial_yield_guards_large_and_small_streams_and_drains_when_complete() {
    let mut big = StreamCache::default();
    let big_len = 600 * 1024 * 1024u64;
    big.set_stream_len(big_len);
    let seek_off = 50 * STREAM_BLOCK_BYTES + 128 * 1024;
    big.set_partial_bytes(seek_off, &vec![0xAB; 512 * 1024]);
    big.set_worker_inflight(50, true);
    big.last_read_offset = seek_off as i64;
    assert_eq!(
        big.should_yield_for_next_block(true, false, big_len, 1000.0) & 1,
        1,
        "512 KiB ahead at cluster start on >=500 MB active seek burst must yield until 640 KiB lands"
    );
    big.append_partial_bytes(seek_off + 512 * 1024, &vec![0xCD; 128 * 1024]);
    assert_eq!(
        big.should_yield_for_next_block(true, false, big_len, 1010.0) & 1,
        0,
        "640 KiB ahead at cluster start on >=500 MB active seek burst resumes immediately"
    );
    big.last_read_offset = (seek_off + 384 * 1024) as i64;
    assert_eq!(
        big.should_yield_for_next_block(true, false, big_len, 1015.0) & 1,
        0,
        "256 KiB ahead past IDR on active seek burst resumes without stalling"
    );
    let eof_off = big_len - 200 * 1024;
    let eof_blk = (eof_off / STREAM_BLOCK_BYTES) as u32;
    big.set_partial_bytes(eof_off, &vec![0xEF; 200 * 1024]);
    big.set_worker_inflight(eof_blk, true);
    big.last_read_offset = eof_off as i64;
    assert_eq!(
        big.should_yield_for_next_block(true, false, big_len, 1020.0) & 1,
        0,
        "partial reaching EOF must clamp min_safe_ahead and not stall"
    );

    let mut pw = StreamCache::default();
    pw.set_stream_len(big_len);
    let pw_start = 40 * STREAM_BLOCK_BYTES + 128 * 1024;
    pw.set_prewarm_bytes(pw_start, &vec![0x55; 4 * 1024 * 1024]);
    assert!(pw.promote_prewarm());
    let pw_end = pw_start + 4 * 1024 * 1024;
    let tail_blk = (pw_end / STREAM_BLOCK_BYTES) as u32;
    pw.set_worker_inflight(tail_blk, true);
    pw.last_read_offset = (pw_end - 64 * 1024) as i64;
    assert_eq!(
        pw.should_yield_for_next_block(true, false, big_len, 1000.0) & 1,
        1,
        "promoted prewarm with only 64 KiB left while tail_blk is inflight must yield instead of sync_xhr"
    );
    pw.append_partial_bytes(pw_end, &vec![0x66; 512 * 1024]);
    assert_eq!(
        pw.should_yield_for_next_block(true, false, big_len, 1010.0) & 1,
        0,
        "resumes immediately once follow-on tail bytes extend partial_data"
    );

    let mut small = StreamCache::default();
    let small_len = 200 * 1024 * 1024u64;
    small.set_stream_len(small_len);
    let s_off = 10 * STREAM_BLOCK_BYTES + 64 * 1024;
    small.set_partial_bytes(s_off, &vec![0x11; 256 * 1024]);
    small.set_worker_inflight(10, true);
    small.last_read_offset = s_off as i64;
    assert_eq!(
        small.should_yield_for_next_block(true, false, small_len, 1000.0) & 1,
        1,
        "256 KiB ahead on <500 MB active seek burst must yield until 384 KiB lands"
    );
    small.append_partial_bytes(s_off + 256 * 1024, &vec![0x22; 128 * 1024]);
    assert_eq!(
        small.should_yield_for_next_block(true, false, small_len, 1010.0) & 1,
        0,
        "384 KiB ahead on <500 MB active seek burst resumes"
    );
    small.set_worker_inflight(10, false);
    small.last_read_offset = (s_off + 350 * 1024) as i64;
    assert_eq!(
        small.should_yield_for_next_block(true, false, small_len, 1020.0) & 1,
        0,
        "completed partial_data (!is_inflight) must drain immediately without yielding"
    );
}

#[test]
fn continuous_progressive_chunks_across_consecutive_blocks_never_stall_mid_block() {
    let mut cache = StreamCache::default();
    let stream_len = 50 * STREAM_BLOCK_BYTES;
    cache.set_stream_len(stream_len);

    for step in 0..4usize {
        let off = step * 524_288;
        let p = cache.alloc_chunk_slot(0, off, 524_288);
        assert!(!p.is_null());
        let b = cache.blocks.iter_mut().find(|b| b.idx == 0).unwrap();
        b.data[off..off + 524_288].fill(0xA0 + step as u8);
        assert_eq!(cache.commit_chunk_slot(0, off + 524_288, step == 3), -1);
    }
    assert_ne!(cache.block_state(0) & 0x8000_0000, 0);

    cache.set_worker_inflight(1, true);
    for step in 0..2usize {
        let off = step * 524_288;
        let p = cache.alloc_chunk_slot(1, off, 524_288);
        assert!(!p.is_null());
        let b = cache.blocks.iter_mut().find(|b| b.idx == 1).unwrap();
        b.data[off..off + 524_288].fill(0xB0 + step as u8);
        assert_eq!(cache.commit_chunk_slot(1, off + 524_288, false), -1);
    }

    cache.last_read_offset = (STREAM_BLOCK_BYTES + 131_072) as i64;
    let y_mid = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
    assert_eq!(y_mid & 1, 0, "block 1 with 896 KiB progressive chunks ahead must not stall");

    let mut seam = [0u8; 16];
    assert_eq!(cache.read_cached(STREAM_BLOCK_BYTES - 8, &mut seam[..8], true), 8);
    assert_eq!(cache.read_cached(STREAM_BLOCK_BYTES, &mut seam[8..], true), 8);
    assert_eq!(&seam[..8], &[0xA3; 8]);
    assert_eq!(&seam[8..], &[0xB0; 8]);
}

#[test]
fn stream_cache_7_blocks_total_bytes_capacity_release_and_would_block_miss() {
    assert_eq!(MAX_CACHE_BLOCKS, 7);
    let mut cache = StreamCache::default();
    assert_eq!(cache.total_bytes(), 0);

    for idx in 0..MAX_CACHE_BLOCKS as u32 {
        assert_eq!(cache.put_block_bytes(idx, &vec![idx as u8; 1024]), -1);
    }
    assert_eq!(cache.block_count(), MAX_CACHE_BLOCKS as u32);
    let base_bytes = (MAX_CACHE_BLOCKS * 1024) as u32;
    assert_eq!(cache.total_bytes(), base_bytes);

    let tptr = cache.alloc_tail_slot(90_000, 4096);
    assert!(!tptr.is_null());
    assert_eq!(cache.commit_tail_slot(90_000, 4096), 4096);
    assert!(cache.has_tail_probe());
    assert!(cache.total_bytes() >= base_bytes + 4096);
    cache.clear_tail_probe();
    assert!(!cache.has_tail_probe());
    assert_eq!(cache.total_bytes(), base_bytes);

    let pw_ptr = cache.alloc_prewarm_slot(50_000, 8192);
    assert!(!pw_ptr.is_null());
    assert_eq!(cache.commit_prewarm_slot(50_000, 8192), 8192);
    assert_eq!(cache.total_bytes(), base_bytes + 8192);
    cache.clear_prewarm();
    assert_eq!(cache.seek_prewarm_data.capacity(), 0);
    assert_eq!(cache.total_bytes(), base_bytes);

    let p_ptr = cache.alloc_partial_slot(500 * STREAM_BLOCK_BYTES, 2048);
    assert!(!p_ptr.is_null());
    assert_eq!(cache.commit_partial_slot(500 * STREAM_BLOCK_BYTES, 2048), 2048);
    assert_eq!(cache.total_bytes(), base_bytes + 2048);
    let mut tmp = [0u8; 16];
    assert_eq!(cache.read_cached(500 * STREAM_BLOCK_BYTES + 2048, &mut tmp, true), 0);
    assert_eq!(cache.partial_data.capacity(), 0);
    assert_eq!(cache.total_bytes(), base_bytes);

    cache.last_posted_block = 0;
    cache.last_read_offset = (5 * STREAM_BLOCK_BYTES + 64) as i64;
    let evicted = cache.put_block_bytes(10, &[10u8; 1024]);
    assert!(evicted >= 0 && evicted <= 3, "must evict already-consumed block (< cur_block - 1), got {evicted}");

    assert!(!cache.had_miss());
    cache.record_miss(123_456, 65_536);
    assert!(cache.had_miss());
    assert_eq!(cache.miss_offset(), 123_456);
    assert_eq!(cache.miss_len(), 65_536);
    cache.clear_miss();
    assert!(!cache.had_miss());
    assert_eq!(cache.miss_offset(), 0);
    assert_eq!(cache.miss_len(), 0);
}

#[test]
fn partial_data_releases_on_backward_seek_and_grows_without_2x_overshoot() {
    let mut cache = StreamCache::default();
    let base = 100 * STREAM_BLOCK_BYTES;
    cache.set_partial_bytes(base, &vec![0xAA; 256 * 1024]);
    for i in 1..17usize {
        cache.append_partial_bytes(base + (i * 256 * 1024) as u64, &vec![0xBB; 256 * 1024]);
    }
    assert_eq!(cache.partial_data.len(), 17 * 256 * 1024);
    assert!(
        cache.partial_data.capacity() <= 5 * 1024 * 1024,
        "expected bounded 512 KiB step growth <= 5 MiB, got {}",
        cache.partial_data.capacity()
    );

    cache.put_head_bytes(&[0x11; 1024]);
    let mut tmp = [0u8; 16];
    assert_eq!(cache.read_cached(0, &mut tmp, true), 16);
    assert!(!cache.partial_data.is_empty());

    assert_eq!(cache.read_cached(50 * STREAM_BLOCK_BYTES, &mut tmp, true), 0);
    assert_eq!(cache.partial_data.capacity(), 0);
}

#[test]
fn mid_block_partial_preserved_on_reopen_and_clamps_page_start() {
    let mut cache = StreamCache::default();
    cache.put_head_bytes(&vec![0x1A; 600 * 1024]);
    let cluster_off: u64 = 45_711_933_723;
    cache.append_partial_bytes(cluster_off, &vec![0xCC; 128 * 1024]);

    let mut hdr = [0u8; 64];
    assert_eq!(cache.read_cached(300 * 1024, &mut hdr, false), 64);
    assert_eq!(cache.partial_start, cluster_off);
    assert_eq!(cache.partial_data.len(), 128 * 1024);

    let mut out = [0u8; 64];
    assert_eq!(cache.read_cached(cluster_off, &mut out, true), 64);
    assert_eq!(out[0], 0xCC);
    let req = cache.take_read_req();
    assert_eq!(req & 2, 0, "partial_data hit must not set force=true readBlock request");
    let blk = (cluster_off / STREAM_BLOCK_BYTES) as u32;
    cache.set_worker_inflight(blk, true);
    assert_eq!(cache.read_cached(cluster_off + 128 * 1024, &mut out, true), 0);
    assert_eq!(cache.partial_data.len(), 128 * 1024);
    cache.set_worker_inflight(blk, false);

    let aligned = (cluster_off / (256 * 1024)) * (256 * 1024);
    assert!(aligned < cluster_off);
    assert_eq!(cache.page_start_for(cluster_off, aligned), cluster_off);
    let _ = cache.put_block_bytes(blk, &vec![0xDD; STREAM_BLOCK_BYTES as usize]);
    assert_eq!(cache.page_start_for(cluster_off, aligned), aligned);

    assert!(cache.has_cached_range(0, 600 * 1024));
    assert!(!cache.has_cached_range(550 * 1024, 550 * 1024 + 256 * 1024));
}
