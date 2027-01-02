use super::*;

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

fn stage_bytes(slot: &mut Option<(u64, Vec<u8>)>, start: u64, len: usize) -> *mut u8 {
    let mut buf = Vec::new();
    if buf.try_reserve_exact(len).is_err() {
        return core::ptr::null_mut();
    }
    buf.resize(len, 0);
    let ptr = buf.as_mut_ptr();
    *slot = Some((start, buf));
    ptr
}

fn commit_bytes(
    slot: &mut Option<(u64, Vec<u8>)>,
    start: u64,
    len: usize,
    base: &mut u64,
    data: &mut Vec<u8>,
) -> i32 {
    let Some((staged_start, mut buf)) = slot.take() else { return -1 };
    if staged_start != start {
        return -1;
    }
    buf.truncate(len);
    *base = if buf.is_empty() { 0 } else { start };
    *data = if buf.is_empty() { Vec::new() } else { buf };
    data.len() as i32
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

    pub(crate) fn alloc_tail_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > TAIL_PROBE_MAX_BYTES {
            return core::ptr::null_mut();
        }
        self.clear_tail_probe();
        stage_bytes(&mut self.staged_tail, start, len)
    }

    pub(crate) fn commit_tail_slot(&mut self, start: u64, len: usize) -> i32 {
        commit_bytes(
            &mut self.staged_tail, start, len,
            &mut self.tail_probe_start, &mut self.tail_probe,
        )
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

    pub(crate) fn alloc_partial_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > MAX_PARTIAL_BYTES {
            return core::ptr::null_mut();
        }
        self.partial_start = 0;
        self.partial_data = Vec::new();
        self.staged_partial = None;
        stage_bytes(&mut self.staged_partial, start, len)
    }

    pub(crate) fn commit_partial_slot(&mut self, start: u64, len: usize) -> i32 {
        let valid = commit_bytes(
            &mut self.staged_partial, start, len,
            &mut self.partial_start, &mut self.partial_data,
        );
        if valid > 0 && self.waiting_for_block == (start / STREAM_BLOCK_BYTES) as i32 {
            self.waiting_for_block = -1;
        }
        valid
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

    pub(crate) fn alloc_prewarm_slot(&mut self, start: u64, len: usize) -> *mut u8 {
        if len == 0 || len > MAX_PREWARM_BYTES {
            return core::ptr::null_mut();
        }
        self.clear_prewarm();
        stage_bytes(&mut self.staged_prewarm, start, len)
    }

    pub(crate) fn commit_prewarm_slot(&mut self, start: u64, len: usize) -> i32 {
        commit_bytes(
            &mut self.staged_prewarm, start, len,
            &mut self.seek_prewarm_start, &mut self.seek_prewarm_data,
        )
    }

    pub(crate) fn clear_prewarm(&mut self) {
        self.seek_prewarm_start = 0;
        self.seek_prewarm_data = Vec::new();
        self.staged_prewarm = None;
    }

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
        // Keep one block of history before evicting ahead of the read cursor.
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
        let (slot, evicted, reused) = if let Some(pos) = self.find_block_slot(idx) {
            (pos, -1, true)
        } else if self.blocks.len() >= MAX_CACHE_BLOCKS {
            let Some(pos) = self.select_evict_slot() else {
                return core::ptr::null_mut();
            };
            let ev = self.blocks[pos].idx as i32;
            (pos, ev, false)
        } else {
            let alloc_cap = STREAM_BLOCK_BYTES as usize;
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
            let target_cap = STREAM_BLOCK_BYTES as usize;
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

    pub(crate) fn alloc_block_slot(&mut self, idx: u32, len: usize) -> *mut u8 {
        if len == 0 {
            return core::ptr::null_mut();
        }
        self.staged_slot = None;
        let (slot, evicted) = if let Some(pos) = self.find_block_slot(idx) {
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
        let slot = match self.find_block_slot(idx) {
            None if self.blocks.len() >= MAX_CACHE_BLOCKS => self.select_evict_slot(),
            slot => slot,
        };
        let evicted = if let Some(slot) = slot {
            let b = &mut self.blocks[slot];
            if b.data.len() < bytes.len() {
                let need = bytes.len() - b.data.len();
                if b.data.try_reserve(need).is_err() {
                    return -1;
                }
                b.data.resize(bytes.len(), 0);
            }
            let old = if b.idx == idx { -1 } else { b.idx as i32 };
            b.idx = idx;
            b.stamp = self.stamp;
            b.data[..bytes.len()].copy_from_slice(bytes);
            b.valid_len = bytes.len();
            b.complete = true;
            old
        } else {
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
            -1
        };
        if self.waiting_for_block == idx as i32 {
            self.waiting_for_block = -1;
        }
        evicted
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
        // Non-streaming reads during reopen must not discard an active partial block.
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

        // Yield only when there is no safe packet-sized window ahead.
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
        // UHD keyframes can span hundreds of KiB at a seek boundary.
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

    // Never round the page start behind the available seek window.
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
        // Reopen at the start of the cached run containing the playback cursor.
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

#[cfg(test)]
mod tests;
