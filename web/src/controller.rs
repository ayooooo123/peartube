//! Browser playback state machine: monotonic media clock interpolation, decode/mux buffer
//! horizon gating, W3C MSE keyframe-aware eviction cutoffs, and A/V drift/stall recovery.

use crate::VideoOutputMode;
use std::cell::RefCell;

pub const STREAM_BLOCK_BYTES: u64 = 2 * 1024 * 1024;
const HEAD_PROBE_KEEP_BYTES: usize = 768 * 1024;
const TAIL_PROBE_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_PARTIAL_BYTES: usize = 6 * 1024 * 1024;
const MAX_PREWARM_BYTES: usize = 6 * 1024 * 1024;

thread_local! {
    pub(crate) static CACHE: RefCell<StreamCache> = RefCell::new(StreamCache::default());
}

struct CachedBlock {
    idx: u32,
    stamp: u64,
    valid_len: usize,
    complete: bool,
    data: Vec<u8>,
}

pub(crate) struct StreamCache {
    stamp: u64,
    head_probe: Vec<u8>,
    tail_probe_start: u64,
    tail_probe: Vec<u8>,
    blocks: Vec<CachedBlock>,
    last_block_hint: Option<(u32, usize)>,
    partial_start: u64,
    partial_data: Vec<u8>,
    seek_prewarm_start: u64,
    seek_prewarm_data: Vec<u8>,
    staged_slot: Option<(usize, u32, i32)>,
    staged_tail: Option<(u64, Vec<u8>)>,
    staged_prewarm: Option<(u64, Vec<u8>)>,
    staged_partial: Option<(u64, Vec<u8>)>,
    tail_pin_start: u32,
    worker_in_flight: Vec<u32>,
    pub(crate) last_read_offset: i64,
    pub(crate) last_seek_offset: i64,
    pub(crate) last_posted_block: i32,
    pub(crate) waiting_for_block: i32,
    pub(crate) waiting_block_since_ms: f64,
    hidden_in_flight: Vec<u32>,
    pending_read_req: Option<(u32, bool)>,
    miss_offset: u64,
    miss_len: u32,
    has_miss: bool,
}

impl Default for StreamCache {
    fn default() -> Self {
        Self {
            stamp: 0,
            head_probe: Vec::new(),
            tail_probe_start: 0,
            tail_probe: Vec::new(),
            blocks: Vec::with_capacity(MAX_CACHE_BLOCKS),
            last_block_hint: None,
            partial_start: 0,
            partial_data: Vec::new(),
            seek_prewarm_start: 0,
            seek_prewarm_data: Vec::new(),
            staged_slot: None,
            staged_tail: None,
            staged_prewarm: None,
            staged_partial: None,
            tail_pin_start: 0,
            worker_in_flight: Vec::with_capacity(6),
            last_read_offset: -1,
            last_seek_offset: -1,
            last_posted_block: -1,
            waiting_for_block: -1,
            waiting_block_since_ms: 0.0,
            hidden_in_flight: Vec::with_capacity(4),
            pending_read_req: None,
            miss_offset: 0,
            miss_len: 0,
            has_miss: false,
        }
    }
}

impl StreamCache {
    #[inline]
    fn find_block_slot(&self, idx: u32) -> Option<usize> {
        if let Some((h_idx, h_slot)) = self.last_block_hint
            && h_idx == idx
            && h_slot < self.blocks.len()
            && self.blocks[h_slot].idx == idx
        {
            return Some(h_slot);
        }
        self.blocks.iter().position(|b| b.idx == idx)
    }

    pub(crate) fn clear_all(&mut self) {
        self.stamp = 0;
        self.head_probe = Vec::new();
        self.tail_probe_start = 0;
        self.tail_probe = Vec::new();
        self.blocks = Vec::new();
        self.last_block_hint = None;
        self.partial_start = 0;
        self.partial_data = Vec::new();
        self.seek_prewarm_start = 0;
        self.seek_prewarm_data = Vec::new();
        self.staged_slot = None;
        self.staged_tail = None;
        self.staged_prewarm = None;
        self.staged_partial = None;
        self.tail_pin_start = 0;
        self.worker_in_flight.clear();
        self.reset_stream_state();
    }

    pub(crate) fn reset_stream_state(&mut self) {
        self.last_read_offset = -1;
        self.last_seek_offset = -1;
        self.last_posted_block = -1;
        self.waiting_for_block = -1;
        self.waiting_block_since_ms = 0.0;
        self.hidden_in_flight.clear();
        self.pending_read_req = None;
        self.partial_start = 0;
        self.partial_data = Vec::new();
        self.staged_partial = None;
        self.clear_miss();
    }

    pub(crate) fn record_miss(&mut self, offset: u64, len: usize) {
        self.miss_offset = offset;
        self.miss_len = len.min(u32::MAX as usize) as u32;
        self.has_miss = true;
    }

    pub(crate) fn clear_miss(&mut self) {
        self.has_miss = false;
        self.miss_offset = 0;
        self.miss_len = 0;
    }

    pub(crate) fn had_miss(&self) -> bool {
        self.has_miss
    }

    pub(crate) fn miss_offset(&self) -> u64 {
        self.miss_offset
    }

    pub(crate) fn miss_len(&self) -> u32 {
        self.miss_len
    }

    pub(crate) fn clear_tail_probe(&mut self) {
        self.tail_probe_start = 0;
        self.tail_probe = Vec::new();
        self.staged_tail = None;
    }

    pub(crate) fn has_tail_probe(&self) -> bool {
        !self.tail_probe.is_empty()
    }

    pub(crate) fn put_tail_bytes(&mut self, start: u64, bytes: &[u8]) {
        if bytes.is_empty() || bytes.len() > TAIL_PROBE_MAX_BYTES {
            return;
        }
        self.staged_tail = None;
        self.tail_probe_start = start;
        self.tail_probe = Vec::new();
        if self.tail_probe.try_reserve_exact(bytes.len()).is_ok() {
            self.tail_probe.extend_from_slice(bytes);
        }
    }

    /// Zero-copy direct-write allocation for `tail_probe`.
    pub(crate) fn alloc_tail_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > TAIL_PROBE_MAX_BYTES {
            return core::ptr::null_mut();
        }
        self.clear_tail_probe();
        let mut buf = Vec::new();
        if buf.try_reserve_exact(len).is_err() {
            return core::ptr::null_mut();
        }
        buf.resize(len, 0);
        let ptr = buf.as_mut_ptr();
        self.staged_tail = Some((start, buf));
        ptr
    }

    pub(crate) fn commit_tail_slot(&mut self, start: u64, len: usize) -> i32 {
        let Some((staged_start, mut buf)) = self.staged_tail.take() else {
            return -1;
        };
        if staged_start != start {
            return -1;
        }
        let valid = len.min(buf.len());
        if valid == 0 {
            self.tail_probe_start = 0;
            self.tail_probe = Vec::new();
            return 0;
        }
        buf.truncate(valid);
        self.tail_probe_start = start;
        self.tail_probe = buf;
        valid.min(i32::MAX as usize) as i32
    }

    pub(crate) fn has_tail_covering(&self, start: u64, stream_len: u64) -> bool {
        !self.tail_probe.is_empty()
            && start >= self.tail_probe_start
            && self.tail_probe_start.saturating_add(self.tail_probe.len() as u64) >= stream_len
    }

    pub(crate) fn set_stream_len(&mut self, stream_len: u64) {
        self.tail_pin_start = if stream_len > 4 * STREAM_BLOCK_BYTES {
            ((stream_len - 1) / STREAM_BLOCK_BYTES) as u32
        } else {
            0
        };
    }

    pub(crate) fn set_worker_inflight(&mut self, idx: u32, active: bool) {
        if active {
            if !self.worker_in_flight.contains(&idx) {
                self.worker_in_flight.push(idx);
            }
        } else {
            self.worker_in_flight.retain(|&x| x != idx);
        }
    }

    pub(crate) fn clear_worker_inflight(&mut self) {
        self.worker_in_flight.clear();
    }

    /// Bit 31: block is complete. Bits 0..30: valid byte count currently cached in this block.
    pub(crate) fn block_state(&self, idx: u32) -> u32 {
        if let Some(slot) = self.find_block_slot(idx) {
            let b = &self.blocks[slot];
            let len = (b.valid_len as u32) & 0x7fff_ffff;
            if b.complete { len | 0x8000_0000 } else { len }
        } else {
            0
        }
    }

    /// Keeps up to `HEAD_PROBE_KEEP_BYTES` (256 KiB) of container header in `head_probe` while
    /// storing the full block 0 once in `blocks`, avoiding a duplicate 2 MiB heap copy on `open`.
    pub(crate) fn put_head_bytes(&mut self, bytes: &[u8]) {
        let keep = bytes.len().min(HEAD_PROBE_KEEP_BYTES);
        self.head_probe = Vec::new();
        if keep > 0 && self.head_probe.try_reserve_exact(keep).is_ok() {
            self.head_probe.extend_from_slice(&bytes[..keep]);
        }
        if !bytes.is_empty() {
            let _ = self.put_block_bytes(0, bytes);
        }
    }

    pub(crate) fn set_partial_bytes(&mut self, start: u64, bytes: &[u8]) {
        self.staged_partial = None;
        let take = bytes.len().min(MAX_PARTIAL_BYTES);
        self.partial_start = if take > 0 { start } else { 0 };
        self.partial_data = Vec::new();
        if take > 0 && self.partial_data.try_reserve_exact(take).is_ok() {
            self.partial_data.extend_from_slice(&bytes[..take]);
        }
    }

    /// Zero-copy direct-write allocation for `partial_data`.
    pub(crate) fn alloc_partial_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > MAX_PARTIAL_BYTES {
            return core::ptr::null_mut();
        }
        self.partial_start = 0;
        self.partial_data = Vec::new();
        self.staged_partial = None;
        let mut buf = Vec::new();
        if buf.try_reserve_exact(len).is_err() {
            return core::ptr::null_mut();
        }
        buf.resize(len, 0);
        let ptr = buf.as_mut_ptr();
        self.staged_partial = Some((start, buf));
        ptr
    }

    pub(crate) fn commit_partial_slot(&mut self, start: u64, len: usize) -> i32 {
        let Some((staged_start, mut buf)) = self.staged_partial.take() else {
            return -1;
        };
        if staged_start != start {
            return -1;
        }
        let valid = len.min(buf.len());
        if valid == 0 {
            self.partial_start = 0;
            self.partial_data = Vec::new();
            return 0;
        }
        buf.truncate(valid);
        self.partial_start = start;
        self.partial_data = buf;
        let blk = (start / STREAM_BLOCK_BYTES) as i32;
        if self.waiting_for_block == blk {
            self.waiting_for_block = -1;
        }
        valid.min(i32::MAX as usize) as i32
    }

    pub(crate) fn append_partial_bytes(&mut self, start: u64, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.staged_partial = None;
        let contiguous = !self.partial_data.is_empty()
            && self.partial_start.saturating_add(self.partial_data.len() as u64) == start
            && self.partial_data.len().saturating_add(bytes.len()) <= MAX_PARTIAL_BYTES;
        if contiguous {
            let needed = self.partial_data.len().saturating_add(bytes.len());
            if self.partial_data.capacity() < needed {
                // Grow in bounded 512 KiB increments instead of Vec::try_reserve 2x doubling
                // (which peaks at 12 MiB during 4 -> 8 MiB growth and triggers wasm memory.grow).
                let target_cap = needed.next_multiple_of(512 * 1024).min(MAX_PARTIAL_BYTES);
                if self.partial_data.try_reserve_exact(target_cap - self.partial_data.len()).is_err() {
                    return;
                }
            }
            self.partial_data.extend_from_slice(bytes);
        } else {
            self.set_partial_bytes(start, bytes);
        }
        let blk = (start / STREAM_BLOCK_BYTES) as i32;
        if self.waiting_for_block == blk {
            self.waiting_for_block = -1;
        }
    }

    pub(crate) fn set_prewarm_bytes(&mut self, start: u64, bytes: &[u8]) {
        self.staged_prewarm = None;
        let take = bytes.len().min(MAX_PREWARM_BYTES);
        self.seek_prewarm_start = if take > 0 { start } else { 0 };
        self.seek_prewarm_data = Vec::new();
        if take > 0 && self.seek_prewarm_data.try_reserve_exact(take).is_ok() {
            self.seek_prewarm_data.extend_from_slice(&bytes[..take]);
        }
    }

    /// Zero-copy direct-write allocation for `seek_prewarm_data`.
    pub(crate) fn alloc_prewarm_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > MAX_PREWARM_BYTES {
            return core::ptr::null_mut();
        }
        self.clear_prewarm();
        let mut buf = Vec::new();
        if buf.try_reserve_exact(len).is_err() {
            return core::ptr::null_mut();
        }
        buf.resize(len, 0);
        let ptr = buf.as_mut_ptr();
        self.staged_prewarm = Some((start, buf));
        ptr
    }

    pub(crate) fn commit_prewarm_slot(&mut self, start: u64, len: usize) -> i32 {
        let Some((staged_start, mut buf)) = self.staged_prewarm.take() else {
            return -1;
        };
        if staged_start != start {
            return -1;
        }
        let valid = len.min(buf.len());
        if valid == 0 {
            self.clear_prewarm();
            return 0;
        }
        buf.truncate(valid);
        self.seek_prewarm_start = start;
        self.seek_prewarm_data = buf;
        valid.min(i32::MAX as usize) as i32
    }

    pub(crate) fn clear_prewarm(&mut self) {
        self.seek_prewarm_start = 0;
        self.seek_prewarm_data = Vec::new();
        self.staged_prewarm = None;
    }

    /// Total heap bytes held across blocks, head/tail probes, partial/prewarm, and staged buffers.
    pub(crate) fn total_bytes(&self) -> u32 {
        let mut total: usize = 0;
        for b in &self.blocks {
            total = total.saturating_add(b.data.capacity());
        }
        total = total.saturating_add(self.head_probe.capacity());
        total = total.saturating_add(self.tail_probe.capacity());
        total = total.saturating_add(self.partial_data.capacity());
        total = total.saturating_add(self.seek_prewarm_data.capacity());
        if let Some((_, ref b)) = self.staged_tail {
            total = total.saturating_add(b.capacity());
        }
        if let Some((_, ref b)) = self.staged_prewarm {
            total = total.saturating_add(b.capacity());
        }
        if let Some((_, ref b)) = self.staged_partial {
            total = total.saturating_add(b.capacity());
        }
        total.min(u32::MAX as usize) as u32
    }

    /// Moves `seek_prewarm_data` into `partial_data` with zero memcpy; returns true if non-empty.
    pub(crate) fn promote_prewarm(&mut self) -> bool {
        if self.seek_prewarm_data.is_empty() {
            return false;
        }
        self.partial_start = self.seek_prewarm_start;
        self.partial_data = std::mem::take(&mut self.seek_prewarm_data);
        self.seek_prewarm_start = 0;
        let blk = (self.partial_start / STREAM_BLOCK_BYTES) as i32;
        if self.waiting_for_block == blk {
            self.waiting_for_block = -1;
        }
        true
    }

    pub(crate) fn prewarm_end(&self) -> u64 {
        if self.seek_prewarm_data.is_empty() {
            0
        } else {
            self.seek_prewarm_start
                .saturating_add(self.seek_prewarm_data.len() as u64)
        }
    }

    fn is_protected_block(&self, idx: u32) -> bool {
        (self.tail_pin_start > 0 && idx >= self.tail_pin_start)
            || self.worker_in_flight.contains(&idx)
    }

    fn select_evict_slot(&self) -> Option<usize> {
        let cur_block = (self.last_read_offset >= 0)
            .then(|| (self.last_read_offset as u64 / STREAM_BLOCK_BYTES) as u32);
        // Prioritize already-consumed blocks (strictly behind cur_block - 1) so the 10-block cache
        // operates as a true zero-waste streaming ring without evicting ahead blocks prematurely.
        cur_block
            .and_then(|cb| {
                self.blocks
                    .iter()
                    .enumerate()
                    .filter(|(_, b)| !self.is_protected_block(b.idx) && b.idx.saturating_add(1) < cb)
                    .min_by_key(|(_, b)| b.stamp)
            })
            .or_else(|| {
                self.blocks
                    .iter()
                    .enumerate()
                    .filter(|(_, b)| {
                        !self.is_protected_block(b.idx) && (b.idx as i32) < self.last_posted_block
                    })
                    .min_by_key(|(_, b)| b.stamp)
            })
            .or_else(|| {
                self.blocks
                    .iter()
                    .enumerate()
                    .filter(|(_, b)| {
                        !self.is_protected_block(b.idx)
                            && cur_block.is_none_or(|cb| b.idx != cb)
                    })
                    .min_by_key(|(_, b)| b.stamp)
            })
            .or_else(|| {
                self.blocks
                    .iter()
                    .enumerate()
                    .filter(|(_, b)| !self.is_protected_block(b.idx))
                    .min_by_key(|(_, b)| b.stamp)
            })
            .or_else(|| self.blocks.iter().enumerate().min_by_key(|(_, b)| b.stamp))
            .map(|(i, _)| i)
    }

    /// Progressive streaming write into block `idx` at `write_off`: preserves already-committed
    /// prefix bytes `[0..valid_len]` so the demuxer can decode immediately while the tail streams.
    pub(crate) fn alloc_chunk_slot(&mut self, idx: u32, write_off: usize, chunk_len: usize) -> *mut u8 {
        if chunk_len == 0 {
            return core::ptr::null_mut();
        }
        let Some(end_off) = write_off.checked_add(chunk_len) else {
            return core::ptr::null_mut();
        };
        if end_off > STREAM_BLOCK_BYTES as usize {
            return core::ptr::null_mut();
        }
        self.staged_slot = None;
        let (slot, evicted, reused) = if let Some(pos) = self.blocks.iter().position(|b| b.idx == idx) {
            (pos, -1, true)
        } else if self.blocks.len() >= MAX_CACHE_BLOCKS {
            let Some(pos) = self.select_evict_slot() else {
                return core::ptr::null_mut();
            };
            let ev = self.blocks[pos].idx as i32;
            (pos, ev, false)
        } else {
            let alloc_cap = (STREAM_BLOCK_BYTES as usize).max(end_off);
            let mut data = Vec::new();
            if data.try_reserve_exact(alloc_cap).is_err() {
                if data.try_reserve_exact(end_off).is_err() {
                    return core::ptr::null_mut();
                }
            }
            data.resize(end_off, 0);
            let pos = self.blocks.len();
            self.blocks.push(CachedBlock {
                idx,
                stamp: self.stamp,
                valid_len: 0,
                complete: false,
                data,
            });
            (pos, -1, true)
        };
        let b = &mut self.blocks[slot];
        if !reused {
            b.idx = idx;
            b.valid_len = 0;
            b.complete = false;
        }
        if b.data.len() < end_off {
            let target_cap = (STREAM_BLOCK_BYTES as usize).max(end_off);
            if b.data.capacity() < target_cap {
                let _ = b.data.try_reserve(target_cap - b.data.len());
            }
            if b.data.capacity() < end_off {
                let need = end_off - b.data.len();
                if b.data.try_reserve(need).is_err() {
                    return core::ptr::null_mut();
                }
            }
            b.data.resize(end_off, 0);
        }
        self.staged_slot = Some((slot, idx, evicted));
        b.data[write_off..].as_mut_ptr()
    }

    pub(crate) fn commit_chunk_slot(&mut self, idx: u32, new_valid_len: usize, complete: bool) -> i32 {
        let Some((slot, staged_idx, evicted)) = self.staged_slot.take() else {
            return -1;
        };
        if staged_idx != idx || slot >= self.blocks.len() {
            return -1;
        }
        self.stamp = self.stamp.wrapping_add(1);
        let b = &mut self.blocks[slot];
        let valid = new_valid_len.min(b.data.len());
        b.idx = idx;
        b.stamp = self.stamp;
        b.valid_len = b.valid_len.max(valid);
        if complete {
            b.complete = true;
        }
        if idx == 0 && b.valid_len > 0 {
            let keep = b.valid_len.min(HEAD_PROBE_KEEP_BYTES);
            let cur = self.head_probe.len();
            if cur < keep {
                self.head_probe.extend_from_slice(&b.data[cur..keep]);
            }
        }
        if self.waiting_for_block == idx as i32 && b.valid_len > 0 {
            self.waiting_for_block = -1;
        }
        self.last_block_hint = Some((idx, slot));
        evicted
    }

    /// Reserves or reuses a `CachedBlock` buffer directly in WASM memory so the Worker can copy
    /// fetched block bytes once with zero intermediate `pt_alloc`/`pt_free` or double memcpy.
    pub(crate) fn alloc_block_slot(&mut self, idx: u32, len: usize) -> *mut u8 {
        if len == 0 {
            return core::ptr::null_mut();
        }
        self.staged_slot = None;
        let (slot, evicted) = if let Some(pos) = self.blocks.iter().position(|b| b.idx == idx) {
            (pos, -1)
        } else if self.blocks.len() >= MAX_CACHE_BLOCKS {
            let Some(pos) = self.select_evict_slot() else {
                return core::ptr::null_mut();
            };
            let ev = self.blocks[pos].idx as i32;
            (pos, ev)
        } else {
            let mut data = Vec::new();
            if data.try_reserve_exact(len).is_err() {
                return core::ptr::null_mut();
            }
            data.resize(len, 0);
            let pos = self.blocks.len();
            self.blocks.push(CachedBlock {
                idx: u32::MAX,
                stamp: 0,
                valid_len: 0,
                complete: false,
                data,
            });
            (pos, -1)
        };
        let b = &mut self.blocks[slot];
        if b.data.len() < len {
            let need = len - b.data.len();
            if b.data.try_reserve(need).is_err() {
                return core::ptr::null_mut();
            }
            b.data.resize(len, 0);
        }
        // Mark invalid while JS populates bytes so concurrent/fallback reads never see half-written data.
        b.valid_len = 0;
        b.complete = false;
        let ptr = b.data.as_mut_ptr();
        self.staged_slot = Some((slot, idx, evicted));
        ptr
    }

    pub(crate) fn commit_block_slot(&mut self, idx: u32, len: usize) -> i32 {
        let Some((slot, staged_idx, evicted)) = self.staged_slot.take() else {
            return -1;
        };
        if staged_idx != idx || slot >= self.blocks.len() {
            return -1;
        }
        self.stamp = self.stamp.wrapping_add(1);
        let b = &mut self.blocks[slot];
        let valid = len.min(b.data.len());
        b.idx = idx;
        b.stamp = self.stamp;
        b.valid_len = valid;
        b.complete = true;
        if idx == 0 && valid > 0 {
            let keep = valid.min(HEAD_PROBE_KEEP_BYTES);
            self.head_probe.clear();
            self.head_probe.extend_from_slice(&b.data[..keep]);
        }
        if self.waiting_for_block == idx as i32 {
            self.waiting_for_block = -1;
        }
        self.last_block_hint = Some((idx, slot));
        evicted
    }

    pub(crate) fn put_block_bytes(&mut self, idx: u32, bytes: &[u8]) -> i32 {
        self.stamp = self.stamp.wrapping_add(1);
        if let Some(b) = self.blocks.iter_mut().find(|b| b.idx == idx) {
            if b.data.len() < bytes.len() {
                let need = bytes.len() - b.data.len();
                if b.data.try_reserve(need).is_err() {
                    return -1;
                }
                b.data.resize(bytes.len(), 0);
            }
            b.data[..bytes.len()].copy_from_slice(bytes);
            b.valid_len = bytes.len();
            b.complete = true;
            b.stamp = self.stamp;
            if self.waiting_for_block == idx as i32 {
                self.waiting_for_block = -1;
            }
            return -1;
        }
        if self.blocks.len() >= MAX_CACHE_BLOCKS {
            if let Some(i) = self.select_evict_slot() {
                let evicted = self.blocks[i].idx as i32;
                let b = &mut self.blocks[i];
                if b.data.len() < bytes.len() {
                    let need = bytes.len() - b.data.len();
                    if b.data.try_reserve(need).is_err() {
                        return -1;
                    }
                    b.data.resize(bytes.len(), 0);
                }
                b.idx = idx;
                b.stamp = self.stamp;
                b.data[..bytes.len()].copy_from_slice(bytes);
                b.valid_len = bytes.len();
                b.complete = true;
                if self.waiting_for_block == idx as i32 {
                    self.waiting_for_block = -1;
                }
                return evicted;
            }
        }
        let mut data = Vec::new();
        if data.try_reserve_exact(bytes.len()).is_err() {
            return -1;
        }
        data.extend_from_slice(bytes);
        self.blocks.push(CachedBlock {
            idx,
            stamp: self.stamp,
            valid_len: bytes.len(),
            complete: true,
            data,
        });
        if self.waiting_for_block == idx as i32 {
            self.waiting_for_block = -1;
        }
        -1
    }

    pub(crate) fn read_cached(&mut self, offset: u64, dst: &mut [u8], streaming_mode: bool) -> usize {
        if dst.is_empty() {
            return 0;
        }
        let max_len = dst.len();
        self.last_read_offset = (offset + max_len as u64) as i64;
        let b_idx = (offset / STREAM_BLOCK_BYTES) as u32;
        let b_off = (offset - u64::from(b_idx) * STREAM_BLOCK_BYTES) as usize;
        let in_head = !self.head_probe.is_empty()
            && offset.saturating_add(max_len as u64) <= self.head_probe.len() as u64;
        let in_tail = !in_head
            && !self.tail_probe.is_empty()
            && offset >= self.tail_probe_start
            && offset.saturating_sub(self.tail_probe_start) < self.tail_probe.len() as u64;
        let mut block_pos = None;
        if !in_head
            && !in_tail
            && let Some(pos) = self.find_block_slot(b_idx)
            && b_off < self.blocks[pos].valid_len
        {
            self.stamp = self.stamp.wrapping_add(1);
            self.blocks[pos].stamp = self.stamp;
            self.last_block_hint = Some((b_idx, pos));
            block_pos = Some(pos);
        }
        // Never drop mid-stream `partial_data` during non-streaming reads (such as MKV reopen in
        // `pt_seek_cluster_off` scanning block 0 header bytes past `head_probe`), and never drop
        // it at `partial_end` while trailing stripes for the same mid-block are still in flight.
        if streaming_mode && !in_head && !in_tail && !self.partial_data.is_empty() {
            let partial_end = self.partial_start.saturating_add(self.partial_data.len() as u64);
            let partial_blk = (partial_end.saturating_sub(1) / STREAM_BLOCK_BYTES) as u32;
            let tail_in_flight = self.worker_in_flight.contains(&partial_blk);
            let past_partial = offset >= partial_end && (!tail_in_flight || b_idx > partial_blk);
            if past_partial || offset.saturating_add(STREAM_BLOCK_BYTES) < self.partial_start {
                self.partial_start = 0;
                self.partial_data = Vec::new();
            }
        }
        let in_partial = !in_head
            && !in_tail
            && block_pos.is_none()
            && !self.partial_data.is_empty()
            && offset >= self.partial_start
            && offset < self.partial_start.saturating_add(self.partial_data.len() as u64);
        let in_prewarm = !in_head
            && !in_tail
            && block_pos.is_none()
            && !in_partial
            && !self.seek_prewarm_data.is_empty()
            && offset >= self.seek_prewarm_start
            && offset < self.seek_prewarm_start.saturating_add(self.seek_prewarm_data.len() as u64);
        let in_cache = in_head || in_tail || block_pos.is_some() || in_partial || in_prewarm;
        if in_cache && self.waiting_for_block == b_idx as i32 {
            self.waiting_for_block = -1;
        }
        if streaming_mode && (b_idx as i32 != self.last_posted_block || !in_cache) {
            self.last_posted_block = b_idx as i32;
            self.pending_read_req = Some((b_idx, !in_cache));
        }
        if in_head {
            let start = offset as usize;
            dst.copy_from_slice(&self.head_probe[start..start + max_len]);
            return max_len;
        }
        if in_tail {
            let t_off = (offset - self.tail_probe_start) as usize;
            let take = max_len.min(self.tail_probe.len() - t_off);
            dst[..take].copy_from_slice(&self.tail_probe[t_off..t_off + take]);
            return take;
        }
        if let Some(pos) = block_pos {
            let b = &self.blocks[pos];
            let take = max_len.min(b.valid_len - b_off);
            dst[..take].copy_from_slice(&b.data[b_off..b_off + take]);
            return take;
        }
        if !self.partial_data.is_empty() && offset >= self.partial_start {
            let p_off_u64 = offset - self.partial_start;
            if p_off_u64 < self.partial_data.len() as u64 {
                let p_off = p_off_u64 as usize;
                let p_take = max_len.min(self.partial_data.len() - p_off);
                if p_take > 0 {
                    dst[..p_take].copy_from_slice(&self.partial_data[p_off..p_off + p_take]);
                    return p_take;
                }
            }
        }
        if !self.seek_prewarm_data.is_empty() && offset >= self.seek_prewarm_start {
            let pw_off_u64 = offset - self.seek_prewarm_start;
            if pw_off_u64 < self.seek_prewarm_data.len() as u64 {
                let pw_off = pw_off_u64 as usize;
                let pw_take = max_len.min(self.seek_prewarm_data.len() - pw_off);
                if pw_take > 0 {
                    dst[..pw_take].copy_from_slice(&self.seek_prewarm_data[pw_off..pw_off + pw_take]);
                    return pw_take;
                }
            }
        }
        0
    }

    /// Bit 0: has pending readBlock request. Bit 1: force. Bits 2..31: block index.
    pub(crate) fn take_read_req(&mut self) -> u32 {
        if let Some((b_idx, force)) = self.pending_read_req.take() {
            1 | (u32::from(force) << 1) | (b_idx << 2)
        } else {
            0
        }
    }

    pub(crate) fn block_count(&self) -> u32 {
        self.blocks.iter().filter(|b| b.valid_len > 0).count() as u32
    }
    /// Bit 0: yield pump loop. Bit 1: also post non-forced readBlock for `(ret >> 2)`.
    /// Separates early prefetch triggering (at 1.5 MiB remaining) from pump yielding (only when
    /// contiguous cached bytes ahead drop below 128 KiB), eliminating half-block stalls and
    /// duplicate sync XHR deadlocks while Worker streaming fetches are actively arriving.
    pub(crate) fn should_yield_for_next_block(
        &mut self,
        streaming_mode: bool,
        page_hidden: bool,
        stream_len: u64,
        now_ms: f64,
    ) -> u32 {
        if !streaming_mode || page_hidden || self.last_read_offset < 0 || stream_len == 0 {
            return 0;
        }
        let off = self.last_read_offset as u64;
        if off >= stream_len {
            return 0;
        }
        let cur_blk = (off / STREAM_BLOCK_BYTES) as u32;
        let cur_off = (off - u64::from(cur_blk) * STREAM_BLOCK_BYTES) as usize;
        let rem_in_blk = u64::from(cur_blk + 1) * STREAM_BLOCK_BYTES - off;
        let next_blk = cur_blk + 1;

        let (cur_valid, cur_complete) = self
            .find_block_slot(cur_blk)
            .map_or((0usize, false), |slot| {
                let b = &self.blocks[slot];
                (b.valid_len, b.complete)
            });
        let (next_valid, next_complete) = self
            .find_block_slot(next_blk)
            .map_or((0usize, false), |slot| {
                let b = &self.blocks[slot];
                (b.valid_len, b.complete)
            });

        let mut post_flag = 0u32;
        if u64::from(next_blk) * STREAM_BLOCK_BYTES < stream_len
            && self.last_posted_block < cur_blk as i32
        {
            self.last_posted_block = cur_blk as i32;
            post_flag = 2 | (cur_blk << 2);
        }

        // Contiguous cached bytes directly ahead of `off` (including partial_data right after a seek).
        let blk_end = u64::from(cur_blk + 1) * STREAM_BLOCK_BYTES;
        let partial_end = self.partial_start.saturating_add(self.partial_data.len() as u64);
        let partial_covers_off = !self.partial_data.is_empty() && off >= self.partial_start && off < partial_end;
        let tail_end = self.tail_probe_start.saturating_add(self.tail_probe.len() as u64);
        let tail_covers_off = !self.tail_probe.is_empty() && off >= self.tail_probe_start && off < tail_end;
        let cur_reaches_end = cur_complete
            || (partial_covers_off && partial_end >= blk_end)
            || (tail_covers_off && tail_end >= stream_len);
        let mut cur_ahead = cur_valid.saturating_sub(cur_off);
        if cur_ahead == 0 && partial_covers_off {
            cur_ahead = (partial_end - off) as usize;
        }
        if cur_ahead == 0 && tail_covers_off {
            cur_ahead = (tail_end - off) as usize;
        }
        let mut avail_ahead = cur_ahead;
        if cur_reaches_end {
            let next_end = blk_end.saturating_add(next_valid as u64);
            let cur_reach_end = off.saturating_add(cur_ahead as u64);
            if next_end > cur_reach_end {
                avail_ahead = avail_ahead.saturating_add((next_end - cur_reach_end) as usize);
            }
        }
        if partial_covers_off {
            avail_ahead = avail_ahead.max((partial_end - off) as usize);
        }

        // `run_step_inner` checks this guard before every `demuxer.next_packet()` call, so we only
        // need a single-packet cushion (256 KiB on seek partial bursts) while a block/tail is
        // actively streaming to prevent duplicate sync XHRs without delaying playback.
        let need_blk = if !cur_reaches_end { cur_blk } else { next_blk };
        let need_eof = u64::from(need_blk) * STREAM_BLOCK_BYTES >= stream_len;
        let need_complete = if need_blk == cur_blk { cur_reaches_end } else { next_complete };
        let is_inflight = self.worker_in_flight.contains(&need_blk);
        let partial_tail_blk = (partial_end / STREAM_BLOCK_BYTES) as u32;
        let partial_tail_inflight = partial_covers_off
            && !is_inflight
            && partial_end < stream_len
            && self.worker_in_flight.contains(&partial_tail_blk)
            && !self
                .find_block_slot(partial_tail_blk)
                .is_some_and(|slot| self.blocks[slot].complete);
        let next_inflight = !need_eof && !next_complete && self.worker_in_flight.contains(&next_blk);
        let boundary_guard: usize = if cur_blk == 0 && cur_complete {
            65_536
        } else if partial_covers_off && partial_end > blk_end {
            262_144
        } else if cur_blk > 0 {
            if stream_len >= 500_000_000 { 655_360 } else { 393_216 }
        } else {
            393_216
        };
        let boundary_starved = cur_reaches_end
            && next_inflight
            && rem_in_blk <= boundary_guard as u64
            && avail_ahead < boundary_guard;
        // 4K UHD HEVC keyframes at the start of a seek cluster regularly span 400-640 KiB, while
        // subsequent P/B frames are ~100-250 KiB. Requiring 640 KiB only for the first 64 KiB of
        // an active seek burst (where the IDR lives) and 256 KiB for subsequent P/B frames avoids
        // both blocking readAtSync() overruns AND artificial 400ms+ stalls when 2 MiB is already in RAM.
        // Also guard the tail edge of a promoted prewarm buffer while the follow-on tail block is
        // actively streaming so demuxer reads never overrun partial_end into a blocking sync_xhr.
        let rem_to_eof = stream_len.saturating_sub(off).min(usize::MAX as u64) as usize;
        let min_safe_ahead = if is_inflight {
            if partial_covers_off {
                let at_cluster_start = off < self.partial_start.saturating_add(65_536);
                let target = if at_cluster_start {
                    if stream_len >= 500_000_000 {
                        655_360
                    } else {
                        393_216
                    }
                } else {
                    262_144
                };
                target.min(rem_to_eof)
            } else if cur_blk == 0 {
                let target = if !cur_complete && stream_len >= 500_000_000 {
                    393_216
                } else {
                    131_072
                };
                target.min(rem_to_eof)
            } else {
                let target = if stream_len >= 500_000_000 { 655_360 } else { 393_216 };
                target.min(rem_to_eof)
            }
        } else if partial_tail_inflight {
            393_216usize.min(rem_to_eof)
        } else if partial_covers_off {
            0
        } else {
            131_072usize.min(rem_to_eof)
        };
        let wait_blk = if partial_tail_inflight { partial_tail_blk } else { need_blk };
        if !boundary_starved
            && (avail_ahead >= min_safe_ahead || need_eof || (need_complete && !partial_tail_inflight))
        {
            if self.waiting_for_block == wait_blk as i32 {
                self.waiting_for_block = -1;
            }
            return post_flag;
        }

        let max_wait_ms = if is_inflight || partial_tail_inflight || boundary_starved {
            4_500.0
        } else {
            600.0
        };
        if self.waiting_for_block != wait_blk as i32 {
            self.waiting_for_block = wait_blk as i32;
            self.waiting_block_since_ms = now_ms;
            return 1 | post_flag;
        }
        if now_ms - self.waiting_block_since_ms < max_wait_ms {
            1 | post_flag
        } else {
            post_flag
        }
    }

    pub(crate) fn next_hidden_prefetch_block(&mut self, stream_len: u64) -> i32 {
        if self.hidden_in_flight.len() >= 4 || stream_len == 0 {
            return -1;
        }
        let base = self.last_posted_block.max(0) as u32;
        for i in 0..=16 {
            let idx = base + i;
            let start = u64::from(idx) * STREAM_BLOCK_BYTES;
            if start >= stream_len {
                break;
            }
            if self.blocks.iter().any(|b| b.idx == idx && b.valid_len > 0)
                || self.hidden_in_flight.contains(&idx)
            {
                continue;
            }
            self.hidden_in_flight.push(idx);
            return idx as i32;
        }
        -1
    }

    pub(crate) fn hidden_done(&mut self, idx: u32) {
        self.hidden_in_flight.retain(|&x| x != idx);
    }

    pub(crate) fn hidden_clear(&mut self) {
        self.hidden_in_flight.clear();
    }

    pub(crate) fn has_cached_offset(&self, off: u64) -> bool {
        if off < self.head_probe.len() as u64 {
            return true;
        }
        let partial_end = self.partial_start.saturating_add(self.partial_data.len() as u64);
        if !self.partial_data.is_empty() && off >= self.partial_start && off < partial_end {
            return true;
        }
        let blk = (off / STREAM_BLOCK_BYTES) as u32;
        let boff = (off - u64::from(blk) * STREAM_BLOCK_BYTES) as usize;
        self.find_block_slot(blk)
            .is_some_and(|slot| boff < self.blocks[slot].valid_len)
    }

    /// True when every byte in `[start, end)` is currently cached in `head_probe`, `tail_probe`,
    /// `partial_data`, or `blocks`.
    pub(crate) fn has_cached_range(&self, start: u64, end: u64) -> bool {
        if start >= end {
            return true;
        }
        let mut cur = start;
        while cur < end {
            if cur < self.head_probe.len() as u64 {
                cur = (self.head_probe.len() as u64).min(end);
                continue;
            }
            let tail_end = self.tail_probe_start.saturating_add(self.tail_probe.len() as u64);
            if !self.tail_probe.is_empty() && cur >= self.tail_probe_start && cur < tail_end {
                cur = tail_end.min(end);
                continue;
            }
            let partial_end = self.partial_start.saturating_add(self.partial_data.len() as u64);
            if !self.partial_data.is_empty() && cur >= self.partial_start && cur < partial_end {
                cur = partial_end.min(end);
                continue;
            }
            let blk = (cur / STREAM_BLOCK_BYTES) as u32;
            let boff = (cur - u64::from(blk) * STREAM_BLOCK_BYTES) as usize;
            if let Some(slot) = self.find_block_slot(blk)
                && boff < self.blocks[slot].valid_len
            {
                let blk_valid_end = u64::from(blk) * STREAM_BLOCK_BYTES + self.blocks[slot].valid_len as u64;
                cur = blk_valid_end.min(end);
                continue;
            }
            return false;
        }
        true
    }

    /// Avoids rounding a page read backwards below `partial_start` / `seek_prewarm_start` /
    /// `tail_probe_start` when `aligned_start` itself is uncached. Otherwise `HttpRangeSource`
    /// reading a mid-block seek cluster rounds down to a 256 KiB boundary before `partial_start`,
    /// misses `partial_data`, and fires a blocking 2 MiB sync XHR for bytes never requested.
    pub(crate) fn page_start_for(&self, pos: u64, aligned_start: u64) -> u64 {
        if aligned_start >= pos {
            return aligned_start;
        }
        if aligned_start < self.head_probe.len() as u64 {
            return aligned_start;
        }
        let tail_end = self.tail_probe_start.saturating_add(self.tail_probe.len() as u64);
        if !self.tail_probe.is_empty() && aligned_start >= self.tail_probe_start && aligned_start < tail_end {
            return aligned_start;
        }
        let b_idx = (aligned_start / STREAM_BLOCK_BYTES) as u32;
        let b_off = (aligned_start - u64::from(b_idx) * STREAM_BLOCK_BYTES) as usize;
        if let Some(slot) = self.find_block_slot(b_idx)
            && b_off < self.blocks[slot].valid_len
        {
            return aligned_start;
        }
        let partial_end = self.partial_start.saturating_add(self.partial_data.len() as u64);
        if !self.partial_data.is_empty()
            && pos >= self.partial_start
            && pos < partial_end
            && aligned_start < self.partial_start
        {
            return self.partial_start;
        }
        let prewarm_end = self.seek_prewarm_start.saturating_add(self.seek_prewarm_data.len() as u64);
        if !self.seek_prewarm_data.is_empty()
            && pos >= self.seek_prewarm_start
            && pos < prewarm_end
            && aligned_start < self.seek_prewarm_start
        {
            return self.seek_prewarm_start;
        }
        if !self.tail_probe.is_empty()
            && pos >= self.tail_probe_start
            && pos < tail_end
            && aligned_start < self.tail_probe_start
        {
            return self.tail_probe_start;
        }
        aligned_start
    }

    /// Scans cached RAM blocks (ascending from the earliest cached playback block >= `min_off`)
    /// for a valid Matroska Cluster EBML header (`1F 43 B6 75` + VINT size + `E7` Timecode).
    /// Used by `backfill_subtitles_from_cache` when the original seek cue block has been evicted.
    pub(crate) fn find_earliest_cached_mkv_cluster(&self, min_off: u64) -> Option<u64> {
        let mut blks: Vec<(u32, usize)> = self
            .blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| {
                b.idx > 0
                    && b.valid_len >= 16
                    && u64::from(b.idx) * STREAM_BLOCK_BYTES + (b.valid_len as u64) > min_off
            })
            .map(|(slot, b)| (b.idx, slot))
            .collect();
        blks.sort_unstable_by_key(|&(idx, _)| idx);
        // Pick the earliest block in the contiguous run containing `last_read_offset` so the
        // cache-only demuxer can walk forward across cached blocks without hitting an eviction gap.
        let read_blk = if self.last_read_offset >= 0 {
            Some((self.last_read_offset as u64 / STREAM_BLOCK_BYTES) as u32)
        } else {
            None
        };
        let start_pos = if let Some(rb) = read_blk {
            if let Some(mut p) = blks.iter().position(|&(idx, _)| idx == rb) {
                while p > 0 && blks[p - 1].0 + 1 == blks[p].0 {
                    p -= 1;
                }
                p
            } else {
                0
            }
        } else {
            0
        };
        for &(idx, slot) in &blks[start_pos..] {
            let b = &self.blocks[slot];
            let block_start = u64::from(idx) * STREAM_BLOCK_BYTES;
            let data = &b.data[..b.valid_len];
            let scan_from = min_off.saturating_sub(block_start) as usize;
            if scan_from + 12 > data.len() {
                continue;
            }
            let mut i = scan_from;
            while i + 12 <= data.len() {
                if data[i] == 0x1F
                    && data[i + 1] == 0x43
                    && data[i + 2] == 0xB6
                    && data[i + 3] == 0x75
                {
                    let vint = data[i + 4];
                    if vint != 0 {
                        let vint_len = (vint.leading_zeros() as usize) + 1;
                        let body = i + 4 + vint_len;
                        if vint_len <= 8 && body + 2 <= data.len() {
                            let end = (body + 16).min(data.len());
                            if data[body..end].contains(&0xE7) {
                                return Some(block_start + i as u64);
                            }
                        }
                    }
                }
                i += 1;
            }
        }
        None
    }
}


const MAX_TRACKED_KEYFRAMES: usize = 128;
const POST_SEEK_GRACE_MS: f64 = 600.0;

pub const PREFETCH_IN_FLIGHT: usize = 4;
pub const PREFETCH_LOOKAHEAD_BLOCKS: usize = 4;
pub const MAX_CACHE_BLOCKS: usize = 7;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MseTickAction {
    pub(crate) evict_to: f64,
    pub(crate) snap_to: f64,
    pub(crate) playback_rate: f64,
    pub(crate) max_evict_cap: f64,
    pub(crate) exit_rebuffer: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CropRect {
    pub(crate) left: u32,
    pub(crate) top: u32,
    pub(crate) right: u32,
    pub(crate) bottom: u32,
    pub(crate) full: bool,
}

#[derive(Default)]
pub(crate) struct PlayerController {
    pub(crate) has_video: bool,
    pub(crate) has_audio: bool,
    pub(crate) video_mode: VideoOutputMode,
    pub(crate) page_hidden: bool,
    /// True while Software-mode hidden GOP packets are replaying incrementally after tab/window return.
    pub(crate) hidden_replay_pending: bool,
    pub(crate) clock_media: f64,
    pub(crate) clock_wall_ms: f64,
    pub(crate) clock_playing: bool,
    pub(crate) last_credit_wall_ms: f64,
    pub(crate) queued_video_sec: f64,
    pub(crate) queued_audio_sec: f64,
    pub(crate) last_video_pts: Option<f64>,
    pub(crate) last_mse_seg_end: f64,
    pub(crate) mse_keyframes: Vec<f64>,
    pub(crate) stream_crop: Option<CropRect>,
    pub(crate) stream_crop_candidate: Option<CropRect>,
    pub(crate) stream_crop_same: u32,
    pub(crate) stream_crop_frames: u32,
    pub(crate) last_sampled_w: u32,
    pub(crate) crop_readbacks: u32,
    pub(crate) post_seek_grace_pending: bool,
    pub(crate) post_seek_grace_until_ms: f64,
    /// Estimated stream byte rate in bytes/sec (e.g. `file_size / duration_secs`), used to cap
    /// MSE forward buffer and tighten backbuffer eviction on high-bitrate 4K streams.
    pub(crate) media_bps: f64,
    /// Measured effective network link byte rate in bytes/sec from `netEst.effectiveLinkBps()`.
    pub(crate) net_bps: f64,
}

impl PlayerController {
    pub(crate) fn write_rules_json(out: &mut String, duration_secs: f64) {
        use std::fmt::Write;
        let long = duration_secs >= 120.0;
        // Unpause on the first ~0.04 s fMP4 segment + ~0.03 s audio for sub-100ms <video>-class start/seek;
        // background pump builds the full 20 s / 6 s cushion immediately.
        let min_mse = 0.04;
        let min_sw = 2;
        let min_audio = 0.03;
        let rebuf_v = if long { 0.65 } else { 0.30 };
        let rebuf_a = if long { 0.45 } else { 0.20 };
        let _ = write!(
            out,
            r#"{{"minMsePrimeLeadSec":{min_mse},"minSwPrimeFrames":{min_sw},"minAudioPrimeSec":{min_audio},"rebufferVideoSec":{rebuf_v},"rebufferAudioSec":{rebuf_a},"prefetchInFlight":{PREFETCH_IN_FLIGHT},"prefetchLookahead":{PREFETCH_LOOKAHEAD_BLOCKS},"evictTrailBlocks":2}}"#
        );
    }

    pub(crate) fn prefetch_plan(
        base_block: u32,
        total_bytes: u64,
        block_bytes: u32,
    ) -> (u32, u32, u32, u32) {
        let blk_sz = u64::from(block_bytes.max(1));
        let total_blocks = ((total_bytes + blk_sz - 1) / blk_sz) as u32;
        let end_excl = (base_block.saturating_add(PREFETCH_LOOKAHEAD_BLOCKS as u32 + 1)).min(total_blocks);
        let evict_before = base_block.saturating_sub(2);
        (base_block, end_excl, evict_before, PREFETCH_IN_FLIGHT as u32)
    }

    pub(crate) fn reset(
        &mut self,
        start_at: f64,
        wall_ms: f64,
        has_video: bool,
        has_audio: bool,
        video_mode: VideoOutputMode,
    ) {
        let clamped = start_at.max(0.0);
        self.has_video = has_video;
        self.has_audio = has_audio;
        self.video_mode = video_mode;
        self.clock_media = clamped;
        self.clock_wall_ms = wall_ms;
        self.clock_playing = false;
        self.last_credit_wall_ms = wall_ms;
        self.queued_video_sec = 0.0;
        self.queued_audio_sec = 0.0;
        self.last_video_pts = None;
        self.last_mse_seg_end = clamped;
        self.mse_keyframes.clear();
        self.stream_crop = None;
        self.stream_crop_candidate = None;
        self.stream_crop_same = 0;
        self.stream_crop_frames = 0;
        self.crop_readbacks = 0;
        self.post_seek_grace_pending = false;
        self.post_seek_grace_until_ms = 0.0;
        self.hidden_replay_pending = false;
    }

    pub(crate) fn reset_for_seek(
        &mut self,
        start_at: f64,
        wall_ms: f64,
        has_video: bool,
        has_audio: bool,
        video_mode: VideoOutputMode,
    ) {
        self.reset(start_at, wall_ms, has_video, has_audio, video_mode);
        if wall_ms > 0.0 {
            self.post_seek_grace_pending = false;
            self.post_seek_grace_until_ms = wall_ms + POST_SEEK_GRACE_MS;
        } else {
            self.post_seek_grace_pending = true;
            self.post_seek_grace_until_ms = 0.0;
        }
    }

    fn in_post_seek_grace(&mut self) -> bool {
        if self.post_seek_grace_pending {
            return true;
        }
        if self.post_seek_grace_until_ms > 0.0 {
            if self.clock_wall_ms < self.post_seek_grace_until_ms {
                return true;
            }
            self.post_seek_grace_until_ms = 0.0;
        }
        false
    }

    pub(crate) fn media_time(&self, now_wall_ms: f64) -> f64 {
        if !self.clock_playing {
            return self.clock_media;
        }
        let elapsed = ((now_wall_ms - self.clock_wall_ms) / 1000.0).max(0.0);
        self.clock_media + elapsed
    }

    pub(crate) fn register_keyframe(&mut self, key_pts_secs: f64) {
        if !key_pts_secs.is_finite() || key_pts_secs < 0.0 {
            return;
        }
        if self
            .mse_keyframes
            .iter()
            .any(|&kf| (kf - key_pts_secs).abs() < 0.001)
        {
            return;
        }
        self.mse_keyframes.push(key_pts_secs);
        self.mse_keyframes
            .sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        if self.mse_keyframes.len() > MAX_TRACKED_KEYFRAMES {
            self.mse_keyframes.remove(0);
        }
    }

    pub(crate) fn on_mse_segment(&mut self, start: f64, end: f64, key_ms: u32) {
        if end > self.last_mse_seg_end {
            self.last_mse_seg_end = end;
        }
        self.queued_video_sec += (end - start).clamp(0.04, 4.0);
        if key_ms != u32::MAX {
            self.register_keyframe(f64::from(key_ms) / 1000.0);
        }
    }

    pub(crate) fn on_video_frame(&mut self, pts: f64) {
        let step = self
            .last_video_pts
            .map_or(1.0 / 30.0, |prev| (pts - prev).clamp(0.01, 0.2));
        self.last_video_pts = Some(pts);
        self.queued_video_sec += step;
    }

    pub(crate) fn on_audio_chunk(&mut self, rate: u32, samples: u32) {
        if rate > 0 && samples > 0 {
            self.queued_audio_sec += f64::from(samples) / f64::from(rate);
        }
    }

    pub(crate) fn set_audio_queued_sec(&mut self, sec: f64) {
        if sec.is_finite() && sec >= 0.0 {
            self.queued_audio_sec = sec;
        }
    }

    pub(crate) fn set_media_bps(&mut self, bps: f64) {
        self.media_bps = if bps.is_finite() && bps > 0.0 { bps } else { 0.0 };
    }

    pub(crate) fn set_net_bps(&mut self, bps: f64) {
        self.net_bps = if bps.is_finite() && bps > 0.0 { bps } else { 0.0 };
    }

    pub(crate) fn mse_max_video_secs(&self) -> f64 {
        if self.media_bps <= 0.0 {
            return 14.0;
        }
        if self.media_bps >= 5_000_000.0 && self.net_bps > self.media_bps * 1.35 {
            (30_000_000.0 / self.media_bps).clamp(3.0, 12.0)
        } else {
            (48_000_000.0 / self.media_bps).clamp(5.0, 14.0)
        }
    }

    pub(crate) fn apply_clock(
        &mut self,
        media_time: f64,
        wall_ms: f64,
        playing: bool,
        video_consumed_sec: f64,
        audio_consumed_sec: f64,
    ) {
        if self.video_mode != VideoOutputMode::Mse && video_consumed_sec > 0.0 {
            self.queued_video_sec = (self.queued_video_sec - video_consumed_sec).max(0.0);
        }
        if audio_consumed_sec > 0.0 {
            self.queued_audio_sec = (self.queued_audio_sec - audio_consumed_sec).max(0.0);
        }
        self.clock_playing = playing;
        if media_time.is_finite() && media_time >= 0.0 {
            self.clock_media = media_time;
        }
        self.clock_wall_ms = wall_ms;
        self.last_credit_wall_ms = wall_ms;
        if self.post_seek_grace_pending && playing && wall_ms > 0.0 {
            self.post_seek_grace_pending = false;
            self.post_seek_grace_until_ms = wall_ms + POST_SEEK_GRACE_MS;
        }
    }

    pub(crate) fn buffered_ahead(
        &self,
        now_wall_ms: f64,
        wc_queued_span_sec: f64,
        wc_in_flight: u32,
    ) -> bool {
        if !self.has_video && !self.has_audio {
            return false;
        }
        let max_video = match self.video_mode {
            VideoOutputMode::Mse => self.mse_max_video_secs(),
            VideoOutputMode::WebCodecs => 5.0,
            VideoOutputMode::Software => 2.5,
        };
        let max_audio = if self.page_hidden {
            6.5
        } else if self.hidden_replay_pending {
            2.0
        } else if self.video_mode == VideoOutputMode::Mse
            && self.media_bps >= 5_000_000.0
            && self.net_bps > self.media_bps * 1.35
        {
            (max_video + 0.5).min(6.0)
        } else {
            6.0
        };
        let since_credit = if self.clock_playing {
            ((now_wall_ms - self.last_credit_wall_ms) / 1000.0).clamp(0.0, 30.0)
        } else {
            0.0
        };
        let video_sec = match self.video_mode {
            VideoOutputMode::Mse => (self.last_mse_seg_end - self.media_time(now_wall_ms)).max(0.0),
            VideoOutputMode::WebCodecs => wc_queued_span_sec + (f64::from(wc_in_flight) / 24.0),
            VideoOutputMode::Software => (self.queued_video_sec - since_credit).max(0.0),
        };
        let audio_sec = (self.queued_audio_sec - since_credit).max(0.0);
        let v_ok = (self.page_hidden && self.video_mode != VideoOutputMode::Mse)
            || !self.has_video
            || video_sec >= max_video;
        let a_ok = !self.has_audio || audio_sec >= max_audio;
        v_ok && a_ok
    }

    /// Computes a W3C MSE Coded Frame Removal safe eviction cutoff `cut` in `[0, b_end)`.
    /// Never removes at or past the active GOP keyframe `active_kf <= now + 0.08`, preventing
    /// `SourceBuffer.remove(0, cut)` from wiping out the GOP currently playing at `now`.
    pub(crate) fn safe_mse_evict_cut(
        &mut self,
        now: f64,
        keep_behind: f64,
        b0: f64,
        b_end: f64,
    ) -> f64 {
        if !b0.is_finite() || !b_end.is_finite() || b_end <= b0 + 0.2 {
            return 0.0;
        }
        let max_safe = self.max_safe_evict_cap(now, keep_behind);
        let cut = (b_end - 0.5).min(now - keep_behind).min(max_safe);
        if cut > b0 + 0.2 {
            self.mse_keyframes.retain(|&kf| kf >= cut - 0.05);
            cut
        } else {
            0.0
        }
    }

    pub(crate) fn max_safe_evict_cap(&self, now: f64, keep_behind: f64) -> f64 {
        let active_kf = self
            .mse_keyframes
            .iter()
            .copied()
            .filter(|&kf| kf <= now + 0.08)
            .fold(None::<f64>, |acc, x| Some(acc.map_or(x, |a| a.max(x))));
        active_kf.map_or_else(|| (now - keep_behind.max(10.0)).max(0.0), |kf| (kf - 0.05).max(0.0))
    }

    pub(crate) fn evaluate_mse_tick(
        &mut self,
        now: f64,
        vt: f64,
        b0: f64,
        b_end: f64,
        ready_state: u32,
        mse_stalled: bool,
        can_hard_sync: bool,
        duration_secs: f64,
        rebuffering: bool,
        mse_buffered_ahead_sec: f64,
        audio_queued_ahead_sec: f64,
        eof: bool,
    ) -> MseTickAction {
        let max_evict_cap = self.max_safe_evict_cap(now, 1.5);
        let (evict_trigger, keep_behind) = if self.media_bps >= 5_000_000.0 {
            (3.0, 1.5)
        } else {
            (6.0, 3.0)
        };
        let evict_to = if b0.is_finite() && now - b0 > evict_trigger {
            self.safe_mse_evict_cut(now, keep_behind, b0, b_end)
        } else {
            0.0
        };
        let long = duration_secs >= 120.0;
        let v_need = if long { 0.65 } else { 0.30 };
        let a_need = if long { 0.45 } else { 0.20 };
        let exit_rebuffer = rebuffering
            && (eof || mse_buffered_ahead_sec >= v_need)
            && (eof || !self.has_audio || audio_queued_ahead_sec >= a_need);
        let drift = vt - now;
        let mut snap_to = -1.0;
        let mut playback_rate = 1.0;
        let in_grace = self.in_post_seek_grace();
        if exit_rebuffer {
            if b0.is_finite() && b_end.is_finite() && now + 0.35 >= b0 && now + 0.15 <= b_end {
                if vt < b0 || drift.abs() > 0.25 {
                    snap_to = now.max(b0 + 0.02);
                }
            }
        } else if !in_grace
            && (drift.abs() > 1.2 || (mse_stalled && drift.abs() > 0.35))
            && can_hard_sync
            && mse_buffered_ahead_sec >= 0.50
        {
            if b0.is_finite() && b_end.is_finite() && now + 0.35 >= b0 && now + 0.50 <= b_end {
                snap_to = now.max(b0 + 0.02);
            }
        } else if !in_grace && ready_state >= 2 {
            playback_rate = if drift > 0.11 {
                0.98
            } else if drift < -0.11 && mse_buffered_ahead_sec >= 0.80 {
                1.02
            } else {
                1.0
            };
        }
        MseTickAction {
            evict_to,
            snap_to,
            playback_rate,
            max_evict_cap,
            exit_rebuffer,
        }
    }

    pub(crate) fn crop_sample_due(&mut self, w: u32) -> bool {
        if w > 0 {
            self.last_sampled_w = w;
        }
        if self.stream_crop_same >= 3 {
            if self.last_sampled_w >= 1280 || self.stream_crop.is_none() {
                return false;
            }
            self.stream_crop_frames = self.stream_crop_frames.wrapping_add(1);
            return self.stream_crop_frames % 30 == 1;
        }
        self.stream_crop_frames = self.stream_crop_frames.wrapping_add(1);
        self.stream_crop_frames % 4 == 1
    }

    pub(crate) fn detect_letterbox(
        u8_buf: &[u8],
        sw: u32,
        sh: u32,
        full_w: u32,
        full_h: u32,
        rgba: bool,
    ) -> Option<CropRect> {
        let w = sw as usize;
        let h = sh as usize;
        let need = if rgba { w.checked_mul(h)?.checked_mul(4)? } else { w.checked_mul(h)? };
        if w == 0 || h == 0 || full_w == 0 || full_h == 0 || u8_buf.len() < need {
            return None;
        }
        let value = |i: usize| -> u8 {
            if rgba {
                let b = i * 4;
                u8_buf[b].max(u8_buf[b + 1]).max(u8_buf[b + 2])
            } else {
                u8_buf[i]
            }
        };
        let mut sum = 0u64;
        let mut n = 0u64;
        let mut y = 0usize;
        while y < h {
            let mut x = 0usize;
            while x < w {
                sum += u64::from(value(y * w + x));
                n += 1;
                x += 16;
            }
            y += 16;
        }
        if n == 0 || (sum as f64) / (n as f64) < 25.0 {
            return None;
        }
        let black_row = |row: usize| -> bool {
            let mut x = 0usize;
            while x < w {
                if value(row * w + x) > 24 {
                    return false;
                }
                x += 8;
            }
            true
        };
        let mut top = 0usize;
        while top < h && black_row(top) {
            top += 1;
        }
        let mut bottom = h - 1;
        while bottom > top && black_row(bottom) {
            bottom -= 1;
        }
        if ((bottom - top + 1) as f64) < (h as f64) * 0.5 {
            return None;
        }
        let black_col = |col: usize| -> bool {
            let mut r = top;
            while r <= bottom {
                if value(r * w + col) > 24 {
                    return false;
                }
                r += 8;
            }
            true
        };
        let mut left = 0usize;
        while left < w && black_col(left) {
            left += 1;
        }
        let mut right = w - 1;
        while right > left && black_col(right) {
            right -= 1;
        }
        if ((right - left + 1) as f64) < (w as f64) * 0.95 {
            return None;
        }
        let full = (top as f64) < (h as f64) * 0.02
            && ((h - 1 - bottom) as f64) < (h as f64) * 0.02
            && (left as f64) < (w as f64) * 0.02
            && ((w - 1 - right) as f64) < (w as f64) * 0.02;
        if full {
            return Some(CropRect {
                left: 0,
                top: 0,
                right: full_w,
                bottom: full_h,
                full: true,
            });
        }
        let scale_y = |v: usize| -> u32 {
            (((v as f64) * (full_h as f64) / (sh as f64)).round() as u32).min(full_h)
        };
        Some(CropRect {
            left: 0,
            top: scale_y(top),
            right: full_w,
            bottom: scale_y(bottom + 1),
            full: false,
        })
    }

    pub(crate) fn probe_letterbox(
        &mut self,
        u8_buf: &[u8],
        sw: u32,
        sh: u32,
        full_w: u32,
        full_h: u32,
        rgba: bool,
    ) -> Option<CropRect> {
        if rgba {
            self.crop_readbacks = self.crop_readbacks.saturating_add(1);
        }
        let c = Self::detect_letterbox(u8_buf, sw, sh, full_w, full_h, rgba)?;
        let tol = (full_h as f64 / 100.0).round().max(2.0) as i64;
        let same = self.stream_crop_candidate.is_some_and(|p| {
            (i64::from(p.left) - i64::from(c.left)).abs() <= tol
                && (i64::from(p.top) - i64::from(c.top)).abs() <= tol
                && (i64::from(p.right) - i64::from(c.right)).abs() <= tol
                && (i64::from(p.bottom) - i64::from(c.bottom)).abs() <= tol
        });
        self.stream_crop_candidate = Some(c);
        self.stream_crop_same = if same { self.stream_crop_same + 1 } else { 1 };
        if self.stream_crop_same < 3 {
            return None;
        }
        let changed = if c.full {
            self.stream_crop.is_some()
        } else {
            self.stream_crop.is_none_or(|cur| {
                (i64::from(cur.top) - i64::from(c.top)).abs() > tol
                    || (i64::from(cur.bottom) - i64::from(c.bottom)).abs() > tol
            })
        };
        if changed {
            self.stream_crop = if c.full { None } else { Some(c) };
            Some(c)
        } else {
            None
        }
    }

    /// Returns `(mode, target_secs)`:
    /// - `0`: resume normal playback (`pendingReturnSnap = false`)
    /// - `1`: MSE segment is mid-append (`pendingReturnSnap = true`)
    /// - `2`: MSE is buffered at `audio_secs`, snap `video.currentTime = target_secs`
    /// - `3`: unbuffered idle MSE or returning from hidden `avi`, `seekTo(target_secs)`
    pub(crate) fn evaluate_return_sync(
        use_mse: bool,
        was_hidden: bool,
        is_avi: bool,
        audio_secs: f64,
        video_secs: f64,
        mse_buffered_at_audio: f64,
        sb_updating: bool,
    ) -> (u32, f64) {
        if use_mse {
            if mse_buffered_at_audio < 0.15 {
                if sb_updating {
                    return (1, audio_secs);
                }
                return (3, audio_secs);
            }
            if (video_secs - audio_secs).abs() > 0.2 {
                return (2, audio_secs);
            }
            return (0, audio_secs);
        }
        if was_hidden && is_avi {
            return (3, audio_secs);
        }
        (0, audio_secs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mse_evict_cut_never_deletes_active_gop_keyframe() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        for kf in [0.0, 8.0, 16.0, 24.0, 32.0] {
            ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
        }

        // At now = 22.8s (inside the 16..24s GOP) with b0 = 0.0s and QuotaExceeded keep_behind = 1.5s,
        // cut is capped at 15.95s (strictly before active_kf = 16.0s), evicting [0..16s] while keeping [16..24s].
        let cut1 = ctrl.safe_mse_evict_cut(22.8, 1.5, 0.0, 36.0);
        assert!((cut1 - 15.95).abs() < 1e-6, "expected 15.95, got {cut1}");

        // Once b0 is already at 16.0s, a second QuotaExceeded retry at now = 22.8s must return 0.0
        // rather than cutting into the active [16..24s] GOP.
        let cut2 = ctrl.safe_mse_evict_cut(22.8, 1.5, 16.0, 36.0);
        assert_eq!(cut2, 0.0);

        // Once playback advances into the next GOP (now = 26.5s, active_kf = 24.0s), normal trim (keep_behind = 10s)
        // safely evicts [16..24s] with cut = 16.5s (< 23.95s).
        let cut3 = ctrl.safe_mse_evict_cut(26.5, 10.0, 16.0, 36.0);
        assert!((cut3 - 16.5).abs() < 1e-6, "expected 16.5, got {cut3}");
    }

    #[test]
    fn buffer_horizon_gates_mse_webcodecs_and_software_modes() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(10.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(10.0, 1000.0, true, 0.0, 0.0);
        ctrl.on_mse_segment(10.0, 22.0, 10_000);
        ctrl.on_audio_chunk(48_000, 48_000 * 7);
        // Only 12s of MSE video (< 16s target) -> not buffered ahead yet.
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
        ctrl.on_mse_segment(22.0, 27.0, u32::MAX);
        // 17s of MSE video and 7s of audio -> buffered ahead.
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
        // After 2 seconds of wall-clock playback without credit, audio decays to 5s (< 6s) -> needs pump.
        assert!(!ctrl.buffered_ahead(3000.0, 0.0, 0));
    }

    #[test]
    fn repeated_pumps_between_credits_do_not_compound_clock() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(5.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(5.0, 1000.0, true, 0.0, 0.0);
        let mut decoder_clock = 5.0;
        // Simulate 96 pump iterations 200 ms after the last credit anchor (wall = 1200 ms).
        for _ in 0..96 {
            decoder_clock = ctrl.media_time(1200.0);
        }
        assert!((decoder_clock - 5.2).abs() < 1e-6, "expected 5.2s, got {decoder_clock}");
        assert!((ctrl.media_time(1200.0) - 5.2).abs() < 1e-6);
    }

    #[test]
    fn evaluate_mse_tick_computes_eviction_drift_rate_and_stall_snap() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        for kf in [0.0, 8.0, 16.0, 24.0] {
            ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
        }
        // Small positive drift (+0.12s) -> gentle 0.98 rate, no snap.
        let act1 = ctrl.evaluate_mse_tick(10.0, 10.12, 0.0, 24.0, 4, false, true, 180.0, false, 14.0, 4.0, false);
        assert_eq!(act1.snap_to, -1.0);
        assert!((act1.playback_rate - 0.98).abs() < 1e-6);
        assert!(!act1.exit_rebuffer);

        // Stalled MSE with 0.5s drift at now = 18.0s (b0 = 0.0s, active_kf = 16.0s) -> evicts to 15.0s and snaps to 18.0s.
        let act2 = ctrl.evaluate_mse_tick(18.0, 17.4, 0.0, 28.0, 2, true, true, 180.0, false, 10.0, 4.0, false);
        assert!((act2.evict_to - 15.0).abs() < 1e-6);
        assert!((act2.snap_to - 18.0).abs() < 1e-6);
        assert!((act2.max_evict_cap - 15.95).abs() < 1e-6);

        // Rebuffer exit on long stream (duration = 180s >= 120s requires v >= 2.2s and a >= 1.2s).
        let act3 = ctrl.evaluate_mse_tick(18.0, 17.0, 16.0, 24.0, 2, false, true, 180.0, true, 2.5, 1.5, false);
        assert!(act3.exit_rebuffer);
        assert!((act3.snap_to - 18.0).abs() < 1e-6);

        // Prefetch plan bounds 4-block lookahead, 2-block trail eviction, and 4 in flight.
        let (start_b, end_b, evict_b, max_f) = PlayerController::prefetch_plan(10, 200 * 1024 * 1024, 2 * 1024 * 1024);
        assert_eq!((start_b, end_b, evict_b, max_f), (10, 15, 8, 4));
    }

    #[test]
    fn letterbox_detector_settles_after_three_samples_and_stops_on_1080p() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::WebCodecs);
        let (sw, sh, fw, fh) = (160u32, 90u32, 1920u32, 1080u32);
        let mut rgba = vec![0u8; (sw * sh * 4) as usize];
        // Fill middle rows [12..78] with bright gray (120), leaving 12-row black bars top and bottom.
        for y in 12..78 {
            for x in 0..sw as usize {
                let idx = (y * sw as usize + x) * 4;
                rgba[idx] = 120;
                rgba[idx + 1] = 120;
                rgba[idx + 2] = 120;
                rgba[idx + 3] = 255;
            }
        }
        let mut settled = None;
        for _ in 0..16 {
            if ctrl.crop_sample_due(fw) {
                if let Some(c) = ctrl.probe_letterbox(&rgba, sw, sh, fw, fh, true) {
                    settled = Some(c);
                }
            }
        }
        let c = settled.expect("3 agreeing samples must emit crop");
        assert!(!c.full && c.top == 144 && c.bottom == 936);
        assert_eq!(ctrl.crop_readbacks, 3);
        // Subsequent 1080p frames must not trigger any further readbacks.
        for _ in 0..100 {
            assert!(!ctrl.crop_sample_due(fw));
        }
    }

    #[test]
    fn stream_cache_stores_bytes_in_wasm_and_never_evicts_blocks_ahead_of_read_cursor() {
        let mut cache = StreamCache::default();
        cache.last_posted_block = 5;
        for idx in 0..MAX_CACHE_BLOCKS as u32 {
            assert_eq!(cache.put_block_bytes(idx, &[idx as u8; 64]), -1);
        }
        assert_eq!(cache.block_count(), MAX_CACHE_BLOCKS as u32);
        // Read from blocks 1..4 inside WASM so block 0 remains the oldest block behind last_posted_block (5).
        let mut dst = [0u8; 16];
        for idx in 1..5u32 {
            let n = cache.read_cached(u64::from(idx) * STREAM_BLOCK_BYTES, &mut dst, true);
            assert_eq!(n, 16);
            assert_eq!(dst[0], idx as u8);
        }
        cache.last_posted_block = 5;
        // Inserting block MAX_CACHE_BLOCKS (24) must evict block 0 (the oldest block < last_posted_block = 5), never >= 5.
        let next_idx = MAX_CACHE_BLOCKS as u32;
        let evicted = cache.put_block_bytes(next_idx, &[next_idx as u8; 64]);
        assert_eq!(evicted, 0);

        // 4 GiB (1 << 32, block 2048) must never wrap u64 -> 32-bit usize and alias head_probe or partial_data at offset 0.
        cache.put_head_bytes(&[0xAA; 64]);
        cache.set_partial_bytes(0, &[0xBB; 64]);
        cache.put_block_bytes(2048, &[0xCC; 64]);
        let off_4gib = 2048u64 * STREAM_BLOCK_BYTES;
        assert_eq!(off_4gib as u32, 0);
        let n_4gib = cache.read_cached(off_4gib, &mut dst, true);
        assert_eq!(n_4gib, 16);
        assert_eq!(dst, [0xCC; 16]);
        // Uncached block 4096 (8 GiB) must miss (0) rather than aliasing head_probe (0xAA) or partial_data (0xBB).
        assert_eq!(cache.read_cached(4096u64 * STREAM_BLOCK_BYTES, &mut dst, true), 0);

        // Return-sync rules cover MSE buffered snap, mid-append wait, unbuffered seek, and AVI hidden seek.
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
        // Pin tail block (block 99) and put 128 KiB into it.
        assert_eq!(cache.put_block_bytes(99, &[0xEE; 128]), -1);

        // Stream block 0 in two progressive chunks: first 256 KiB is immediately readable before complete.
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

        // With 262_080 bytes (>= 128 KiB) still cached ahead inside block 0, should_yield must NOT stall!
        let y0 = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
        assert_eq!(y0 & 1, 0, "must keep decoding while >= 128 KiB remains cached");

        // Advance near the end of block 0 (200 KiB into the 256 KiB valid prefix -> only 56 KiB left) with block 0 in-flight.
        cache.last_read_offset = 204_800;
        cache.set_worker_inflight(0, true);
        let y1 = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
        assert_eq!(y1 & 1, 1, "must yield when < 128 KiB cached ahead and block 0 is actively streaming");
        // Even 2.5 s later, while Worker fetch is still in-flight, it keeps yielding instead of firing a duplicate sync XHR!
        let y2 = cache.should_yield_for_next_block(true, false, stream_len, 3500.0);
        assert_eq!(y2 & 1, 1, "must hold off sync XHR while Worker streaming fetch is active");

        // Committing the rest of block 0 clears waiting_for_block and marks block complete.
        let p1 = cache.alloc_chunk_slot(0, 262_144, STREAM_BLOCK_BYTES as usize - 262_144);
        assert!(!p1.is_null());
        assert_eq!(cache.commit_chunk_slot(0, STREAM_BLOCK_BYTES as usize, true), -1);
        cache.set_worker_inflight(0, false);
        assert_ne!(cache.block_state(0) & 0x8000_0000, 0, "block 0 marked complete");
        assert_eq!(cache.waiting_for_block, -1, "commit wakes waiting pump");

        // Fill cache past MAX_CACHE_BLOCKS and verify pinned tail block 99 and in-flight block 50 are never evicted.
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
        // Dedicated pinned tail_probe serves multi-megabyte MKV Cues / trailing moov across arbitrary LRU churn.
        let tail_start = stream_len - (8 * 1024 * 1024);
        cache.put_tail_bytes(tail_start, &vec![0xAB; 8 * 1024 * 1024]);
        assert!(cache.has_tail_covering(tail_start, stream_len));
        // Pinned head_probe keeps up to 768 KiB (e.g. 550 KiB UHD MKV header/attachments) across LRU churn.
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

        // Boundary guard: within 384 KiB of end of complete block 10 while block 11 is in-flight
        // with 0 bytes arrived -> yield instead of crossing into block 11 and firing a duplicate sync XHR.
        let mut cache2 = StreamCache::default();
        cache2.set_stream_len(stream_len);
        cache2.put_block_bytes(10, &vec![0x10; STREAM_BLOCK_BYTES as usize]);
        cache2.set_worker_inflight(11, true);
        cache2.last_read_offset = (11 * STREAM_BLOCK_BYTES - 256 * 1024) as i64;
        let y_guard = cache2.should_yield_for_next_block(true, false, stream_len, 1000.0);
        assert_eq!(y_guard & 1, 1, "must yield near 2 MiB boundary when next_blk is in-flight with 0 bytes");

        // Once >= 512 KiB of block 11 arrives (256 KiB rem + 512 KiB next = 768 KiB), boundary guard clears immediately.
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

        // Prewarm starts 256 KiB before block 11 boundary and spans 2.5 MiB into block 11.
        let prewarm_start = 11 * STREAM_BLOCK_BYTES - 256 * 1024;
        let prewarm_len = 2 * 1024 * 1024 + 512 * 1024;
        let mut payload = vec![0x5Au8; prewarm_len];
        payload[0] = 0x12;
        payload[prewarm_len - 1] = 0x34;
        cache.set_prewarm_bytes(prewarm_start, &payload);
        assert_eq!(cache.prewarm_end(), prewarm_start + prewarm_len as u64);

        // Readable directly via read_cached before promotion (and no 4 GiB aliasing).
        let mut probe = [0u8; 4];
        assert_eq!(cache.read_cached(prewarm_start, &mut probe, false), 4);
        assert_eq!(probe, [0x12, 0x5A, 0x5A, 0x5A]);
        assert_eq!(cache.read_cached(prewarm_start + prewarm_len as u64 - 1, &mut probe[..1], false), 1);
        assert_eq!(probe[0], 0x34);

        // Promote moves seek_prewarm_data into partial_data with zero copy (same backing ptr).
        let orig_ptr = cache.seek_prewarm_data.as_ptr();
        assert!(cache.promote_prewarm());
        assert_eq!(cache.partial_data.as_ptr(), orig_ptr, "promote_prewarm must move buffer with 0 memcpy");
        assert_eq!(cache.partial_start, prewarm_start);
        assert_eq!(cache.prewarm_end(), 0);
        assert!(!cache.promote_prewarm(), "second promote on empty prewarm returns false");

        // Cross-block partial_data spanning blk 10 tail + blk 11 must NOT yield at blk 10 boundary
        // even when blk 11 is in-flight with 0 bytes committed in `blocks`.
        cache.set_worker_inflight(11, true);
        cache.last_read_offset = prewarm_start as i64;
        let y_cross = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
        assert_eq!(y_cross & 1, 0, "cross-block partial_data (2.5 MiB ahead) must not stall at blk_end");

        // Appending another 3 MiB into partial_data stays within 6 MiB MAX_PARTIAL_BYTES.
        let append_start = prewarm_start + prewarm_len as u64;
        cache.append_partial_bytes(append_start, &vec![0x77u8; 3 * 1024 * 1024]);
        assert_eq!(cache.partial_data.len(), prewarm_len + 3 * 1024 * 1024);

        // clear_prewarm and clear_all reset prewarm state.
        cache.set_prewarm_bytes(1024, &[0xAA; 64]);
        assert_eq!(cache.prewarm_end(), 1088);
        cache.clear_prewarm();
        assert_eq!(cache.prewarm_end(), 0);
    }

    #[test]
    fn seek_burst_partial_yield_guards_large_and_small_streams_and_drains_when_complete() {
        // Large 4K stream (>= 500 MB): cluster-start IDR requires >= 640 KiB; post-IDR P/B frames need 256 KiB.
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
        // Past the first 64 KiB (P/B frames): 256 KiB ahead suffices so prewarmed/streaming Seg 0 does not stall.
        big.last_read_offset = (seek_off + 384 * 1024) as i64;
        assert_eq!(
            big.should_yield_for_next_block(true, false, big_len, 1015.0) & 1,
            0,
            "256 KiB ahead past IDR on active seek burst resumes without stalling"
        );
        // Near EOF on large stream: min_safe_ahead clamps to stream_len - off.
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

        // Promoted prewarm buffer approaching partial_end while follow-on tail block is in flight:
        // yield before crossing partial_end so demuxer reads never trigger a blocking sync_xhr.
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

        // Smaller stream (< 500 MB): active seek burst requires 384 KiB; completed partial drains immediately.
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
        // Once !is_inflight, even tiny remaining partial_data drains immediately with no yield.
        small.set_worker_inflight(10, false);
        small.last_read_offset = (s_off + 350 * 1024) as i64;
        assert_eq!(
            small.should_yield_for_next_block(true, false, small_len, 1020.0) & 1,
            0,
            "completed partial_data (!is_inflight) must drain immediately without yielding"
        );
    }

    #[test]
    fn post_seek_grace_window_suppresses_rate_bend_and_soft_snap_for_600ms() {
        let mut ctrl = PlayerController::default();
        // Simulate pt_seek_ex calling reset_for_seek with wall_ms == 0.0 (latches on first playing clock).
        ctrl.reset_for_seek(100.0, 0.0, true, true, VideoOutputMode::Mse);
        for kf in [84.0, 92.0, 100.0, 108.0] {
            ctrl.on_mse_segment(kf, kf + 8.0, (kf * 1000.0) as u32);
        }
        // Before playing starts, grace is already pending -> rate stays 1.0, soft snap suppressed.
        ctrl.apply_clock(100.0, 5000.0, false, 0.0, 0.0);
        let pre_play = ctrl.evaluate_mse_tick(100.0, 100.5, 84.0, 116.0, 4, true, true, 300.0, false, 16.0, 4.0, false);
        assert_eq!(pre_play.playback_rate, 1.0);
        assert_eq!(pre_play.snap_to, -1.0);
        // Eviction still works during grace.
        assert!(pre_play.evict_to > 0.0);

        // Playing begins at wall_ms = 5100.0 -> 600 ms grace until 5700.0.
        ctrl.apply_clock(100.0, 5100.0, true, 0.0, 0.0);
        ctrl.apply_clock(100.3, 5400.0, true, 0.0, 0.0);
        let in_grace = ctrl.evaluate_mse_tick(100.3, 100.8, 84.0, 116.0, 4, true, true, 300.0, false, 15.0, 4.0, false);
        assert_eq!(in_grace.playback_rate, 1.0);
        assert_eq!(in_grace.snap_to, -1.0);
        // Rebuffer exit still functions during grace.
        let rebuf_exit = ctrl.evaluate_mse_tick(100.3, 100.8, 100.0, 116.0, 2, false, true, 300.0, true, 2.0, 1.0, false);
        assert!(rebuf_exit.exit_rebuffer);

        // After 600 ms (wall_ms = 5700.0), normal rate-bending and soft hard-sync snaps resume.
        ctrl.apply_clock(100.6, 5700.0, true, 0.0, 0.0);
        let after_rate = ctrl.evaluate_mse_tick(100.6, 100.75, 100.0, 116.0, 4, false, true, 300.0, false, 15.0, 4.0, false);
        assert!((after_rate.playback_rate - 0.98).abs() < 1e-6);
        let after_snap = ctrl.evaluate_mse_tick(100.6, 101.2, 100.0, 116.0, 2, true, true, 300.0, false, 15.0, 4.0, false);
        assert!((after_snap.snap_to - 100.6).abs() < 1e-6);

        // Rules JSON emits single-flush minAudioPrimeSec = 0.03 while preserving rebufferAudioSec = 0.45.
        let mut rules = String::new();
        PlayerController::write_rules_json(&mut rules, 600.0);
        assert!(rules.contains(r#""minAudioPrimeSec":0.03"#), "rules={rules}");
        assert!(rules.contains(r#""rebufferAudioSec":0.45"#), "rules={rules}");
    }

    #[test]
    fn continuous_progressive_chunks_across_consecutive_blocks_never_stall_mid_block() {
        let mut cache = StreamCache::default();
        let stream_len = 50 * STREAM_BLOCK_BYTES;
        cache.set_stream_len(stream_len);

        // Block 0 completes via progressive 512 KiB chunks; block 1 starts streaming concurrently.
        for step in 0..4usize {
            let off = step * 524_288;
            let p = cache.alloc_chunk_slot(0, off, 524_288);
            assert!(!p.is_null());
            let b = cache.blocks.iter_mut().find(|b| b.idx == 0).unwrap();
            b.data[off..off + 524_288].fill(0xA0 + step as u8);
            assert_eq!(cache.commit_chunk_slot(0, off + 524_288, step == 3), -1);
        }
        assert_ne!(cache.block_state(0) & 0x8000_0000, 0);

        // Stream first 1 MiB of block 1 progressively while block 1 is still in-flight (not complete).
        cache.set_worker_inflight(1, true);
        for step in 0..2usize {
            let off = step * 524_288;
            let p = cache.alloc_chunk_slot(1, off, 524_288);
            assert!(!p.is_null());
            let b = cache.blocks.iter_mut().find(|b| b.idx == 1).unwrap();
            b.data[off..off + 524_288].fill(0xB0 + step as u8);
            assert_eq!(cache.commit_chunk_slot(1, off + 524_288, false), -1);
        }

        // Demuxer crosses into block 1 at +128 KiB (896 KiB cached ahead >= 768 KiB):
        // must keep decoding without stalling for 1.5 MiB / full block completion.
        cache.last_read_offset = (STREAM_BLOCK_BYTES + 131_072) as i64;
        let y_mid = cache.should_yield_for_next_block(true, false, stream_len, 1000.0);
        assert_eq!(y_mid & 1, 0, "block 1 with 896 KiB progressive chunks ahead must not stall");

        // Verify bytes at the block 0 -> block 1 seam read cleanly with zero corruption.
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

        // Fill all 10 block slots with 1024-byte blocks and verify total_bytes tracks them.
        for idx in 0..MAX_CACHE_BLOCKS as u32 {
            assert_eq!(cache.put_block_bytes(idx, &vec![idx as u8; 1024]), -1);
        }
        assert_eq!(cache.block_count(), MAX_CACHE_BLOCKS as u32);
        let base_bytes = (MAX_CACHE_BLOCKS * 1024) as u32;
        assert_eq!(cache.total_bytes(), base_bytes);

        // Zero-copy direct-write slots for tail, prewarm, and partial.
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
        // Reading past partial_end drops partial_data and frees its capacity immediately.
        let mut tmp = [0u8; 16];
        assert_eq!(cache.read_cached(500 * STREAM_BLOCK_BYTES + 2048, &mut tmp, true), 0);
        assert_eq!(cache.partial_data.capacity(), 0);
        assert_eq!(cache.total_bytes(), base_bytes);

        // Consumed-block-first streaming ring eviction: when cur_block = 5 (last_read_offset in block 5)
        // and block 6..9 were fetched ahead, evict_lru prioritizes blocks with idx + 1 < cur_block
        // (0..3) even if block 3 was read more recently than an untouched ahead block.
        cache.last_posted_block = 0;
        cache.last_read_offset = (5 * STREAM_BLOCK_BYTES + 64) as i64;
        let evicted = cache.put_block_bytes(10, &[10u8; 1024]);
        assert!(evicted >= 0 && evicted <= 3, "must evict already-consumed block (< cur_block - 1), got {evicted}");

        // WouldBlock miss recording and reset.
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
    fn bitrate_aware_mse_caps_and_high_bitrate_eviction() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
        ctrl.on_audio_chunk(48_000, 48_000 * 8);

        // 24 Mbps (3.0 MB/s) -> 48 MB / 3.0 MB/s = 16.0 -> clamped to 14.0 s cap.
        ctrl.set_media_bps(3_000_000.0);
        ctrl.on_mse_segment(0.0, 10.0, 0);
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "10s < 14s at 24 Mbps");
        ctrl.on_mse_segment(10.0, 14.5, 10_000);
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "14.5s >= 14s at 24 Mbps");

        // 36 Mbps (4.5 MB/s) -> 48 MB / 4.5 MB/s = 10.67 s cap.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
        ctrl.set_media_bps(4_500_000.0);
        ctrl.on_audio_chunk(48_000, 48_000 * 8);
        ctrl.on_mse_segment(0.0, 10.0, 0);
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "10s < 10.67s at 36 Mbps");
        ctrl.on_mse_segment(10.0, 11.0, 10_000);
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "11.0s >= 10.67s at 36 Mbps");

        // 80 Mbps 4K (10 MB/s) -> 48 MB / 10 MB/s = 4.8 -> clamped to 5.0 s floor.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
        ctrl.set_media_bps(10_000_000.0);
        ctrl.on_audio_chunk(48_000, 48_000 * 8);
        ctrl.on_mse_segment(0.0, 4.8, 0);
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "4.8s < 5.0s floor at 80 Mbps");
        ctrl.on_mse_segment(4.8, 5.2, 4_000);
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "5.2s >= 5.0s floor at 80 Mbps");

        // 160 Mbps (20 MB/s) -> clamped to minimum 5.0 s.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
        ctrl.set_media_bps(20_000_000.0);
        ctrl.on_audio_chunk(48_000, 48_000 * 8);
        ctrl.on_mse_segment(0.0, 4.8, 0);
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "4.8s < 5.0s floor");
        ctrl.on_mse_segment(4.8, 5.2, 4_000);
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "5.2s >= 5.0s floor");

        // Healthy LAN on 80 Mbps 4K (net_bps > media_bps * 1.35) tightens forward cap to 30 MB / 10 MB/s = 3.0 s
        // and pairs audio horizon at (max_video + 0.5) = 3.5 s so interleaved containers stop pumping promptly.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.apply_clock(0.0, 1000.0, true, 0.0, 0.0);
        ctrl.set_media_bps(10_000_000.0);
        ctrl.set_net_bps(40_000_000.0);
        assert!((ctrl.mse_max_video_secs() - 3.0).abs() < 1e-6);
        ctrl.on_audio_chunk(48_000, 48_000 * 4);
        ctrl.on_mse_segment(0.0, 2.8, 0);
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0), "2.8s < 3.0s on healthy LAN 4K");
        ctrl.on_mse_segment(2.8, 3.1, 2_800);
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0), "3.1s video + 4s audio >= 3.0s/3.5s cap on healthy LAN 4K");

        // Tight link (net_bps <= media_bps * 1.35) keeps the safer 5.0 s floor.
        ctrl.set_net_bps(12_000_000.0);
        assert!((ctrl.mse_max_video_secs() - 5.0).abs() < 1e-6);
        ctrl.set_net_bps(0.0);

        // Mid-bitrate (< 5 MB/s) tightens backbuffer eviction to trigger > 6.0s and trim to now - 3.0s.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.set_media_bps(3_500_000.0);
        for kf in [0.0, 2.0, 4.0, 6.0, 8.0, 10.0] {
            ctrl.on_mse_segment(kf, kf + 2.0, (kf * 1000.0) as u32);
        }
        let act_mid_early = ctrl.evaluate_mse_tick(5.5, 5.5, 0.0, 14.0, 4, false, true, 180.0, false, 8.5, 4.0, false);
        assert_eq!(act_mid_early.evict_to, 0.0, "5.5s <= 6.0s trigger on < 5 MB/s must not evict yet");
        let act_mid = ctrl.evaluate_mse_tick(9.5, 9.5, 0.0, 14.0, 4, false, true, 180.0, false, 4.5, 4.0, false);
        assert!((act_mid.evict_to - 6.5).abs() < 1e-6, "expected evict_to=6.5 (9.5 - 3.0), got {}", act_mid.evict_to);

        // High-bitrate (>= 5 MB/s) tightens backbuffer eviction to trigger > 3.0s and trim to now - 1.5s.
        ctrl.reset(0.0, 1000.0, true, true, VideoOutputMode::Mse);
        ctrl.set_media_bps(10_000_000.0);
        for kf in [0.0, 2.0, 4.0, 6.0, 8.0, 10.0] {
            ctrl.on_mse_segment(kf, kf + 2.0, (kf * 1000.0) as u32);
        }
        let act_hi_early = ctrl.evaluate_mse_tick(2.8, 2.8, 0.0, 14.0, 4, false, true, 180.0, false, 11.2, 4.0, false);
        assert_eq!(act_hi_early.evict_to, 0.0, "2.8s <= 3.0s trigger on >= 5 MB/s must not evict yet");
        let act = ctrl.evaluate_mse_tick(8.5, 8.5, 0.0, 14.0, 4, false, true, 180.0, false, 5.5, 4.0, false);
        assert!((act.evict_to - 7.0).abs() < 1e-6, "expected evict_to=7.0 (8.5 - 1.5), got {}", act.evict_to);
    }

    #[test]
    fn partial_data_releases_on_backward_seek_and_grows_without_2x_overshoot() {
        let mut cache = StreamCache::default();
        let base = 100 * STREAM_BLOCK_BYTES;
        cache.set_partial_bytes(base, &vec![0xAA; 256 * 1024]);
        // Append 4 MiB in 256 KiB chunks: capacity stays within 512 KiB increments, never 8 MiB.
        for i in 1..17usize {
            cache.append_partial_bytes(base + (i * 256 * 1024) as u64, &vec![0xBB; 256 * 1024]);
        }
        assert_eq!(cache.partial_data.len(), 17 * 256 * 1024);
        assert!(
            cache.partial_data.capacity() <= 5 * 1024 * 1024,
            "expected bounded 512 KiB step growth <= 5 MiB, got {}",
            cache.partial_data.capacity()
        );

        // Reading from head_probe (offset 0) must not drop active seek partial_data.
        cache.put_head_bytes(&[0x11; 1024]);
        let mut tmp = [0u8; 16];
        assert_eq!(cache.read_cached(0, &mut tmp, true), 16);
        assert!(!cache.partial_data.is_empty());

        // Seeking backward > 1 block before partial_start drops partial_data immediately.
        assert_eq!(cache.read_cached(50 * STREAM_BLOCK_BYTES, &mut tmp, true), 0);
        assert_eq!(cache.partial_data.capacity(), 0);
    }

    #[test]
    fn mid_block_partial_preserved_on_reopen_and_clamps_page_start() {
        let mut cache = StreamCache::default();
        // Simulate an MKV whose pre-cluster header spans 550 KiB (> 256 KiB head_probe) stored in block 0.
        cache.put_head_bytes(&vec![0x1A; 600 * 1024]);
        // Simulate mid-block seek cluster at offset 45_711_933_723 (not 256 KiB aligned).
        let cluster_off: u64 = 45_711_933_723;
        cache.append_partial_bytes(cluster_off, &vec![0xCC; 128 * 1024]);

        // Non-streaming reopen reading block 0 past head_probe (offset 300 KiB) MUST keep partial_data.
        let mut hdr = [0u8; 64];
        assert_eq!(cache.read_cached(300 * 1024, &mut hdr, false), 64);
        assert_eq!(cache.partial_start, cluster_off);
        assert_eq!(cache.partial_data.len(), 128 * 1024);

        // Streaming read at cluster_off hits partial_data with in_cache=true (no forced read_req).
        let mut out = [0u8; 64];
        assert_eq!(cache.read_cached(cluster_off, &mut out, true), 64);
        assert_eq!(out[0], 0xCC);
        let req = cache.take_read_req();
        assert_eq!(req & 2, 0, "partial_data hit must not set force=true readBlock request");
        // While trailing stripes for the partial block are still in flight, hitting `partial_end`
        // must preserve `partial_data` so subsequent stripes append cleanly instead of forcing sync XHRs.
        let blk = (cluster_off / STREAM_BLOCK_BYTES) as u32;
        cache.set_worker_inflight(blk, true);
        assert_eq!(cache.read_cached(cluster_off + 128 * 1024, &mut out, true), 0);
        assert_eq!(cache.partial_data.len(), 128 * 1024);
        cache.set_worker_inflight(blk, false);

        // page_start_for clamps uncached 256 KiB aligned_start up to partial_start.
        let aligned = (cluster_off / (256 * 1024)) * (256 * 1024);
        assert!(aligned < cluster_off);
        assert_eq!(cache.page_start_for(cluster_off, aligned), cluster_off);
        // Once block 21797 is cached from byte 0, aligned_start is kept.
        let _ = cache.put_block_bytes(blk, &vec![0xDD; STREAM_BLOCK_BYTES as usize]);
        assert_eq!(cache.page_start_for(cluster_off, aligned), aligned);

        // has_cached_range verifies contiguous coverage across head + blocks.
        assert!(cache.has_cached_range(0, 600 * 1024));
        assert!(!cache.has_cached_range(550 * 1024, 550 * 1024 + 256 * 1024));
    }

    #[test]
    fn hidden_replay_pending_paces_sw_video_while_audio_cushion_holds() {
        let mut ctrl = PlayerController::default();
        ctrl.reset(600.0, 1000.0, true, true, VideoOutputMode::Software);
        ctrl.hidden_replay_pending = true;
        ctrl.queued_audio_sec = 5.2;
        ctrl.queued_video_sec = 1.0;
        // Below 2.5s video lead -> keep pumping hidden replay frames immediately.
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
        // Once 2.5s of software video is queued and audio still has >=2.0s cushion, pause pumping
        // so main-thread swFrames does not burst to 130+ decoded frames while draining hidden replay.
        ctrl.queued_video_sec = 2.6;
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
        // If audio cushion drops below 2.0s, immediately resume pumping so demux reaches audio in time.
        ctrl.queued_audio_sec = 1.9;
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
        // Once hidden replay finishes, standard 6.0s audio target resumes.
        ctrl.hidden_replay_pending = false;
        ctrl.queued_audio_sec = 4.5;
        assert!(!ctrl.buffered_ahead(1000.0, 0.0, 0));
        ctrl.queued_audio_sec = 6.1;
        assert!(ctrl.buffered_ahead(1000.0, 0.0, 0));
    }
}
