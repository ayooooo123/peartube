use super::*;

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_all() {
    controller::CACHE.with(|c| c.borrow_mut().clear_all());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_reset_stream() {
    controller::CACHE.with(|c| c.borrow_mut().reset_stream_state());
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_head(ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_head_bytes(slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_tail(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_tail_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_tail(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_tail_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_tail(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_tail_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_prewarm(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_prewarm_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_prewarm(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_prewarm_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_partial(start: u64, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_partial_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_partial(start: u64, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_partial_slot(start, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_bytes() -> u32 {
    controller::CACHE.with(|c| c.borrow().total_bytes())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_miss_offset() -> u64 {
    controller::CACHE.with(|c| c.borrow().miss_offset())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_miss_len() -> u32 {
    controller::CACHE.with(|c| c.borrow().miss_len())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_seek_offset() -> i64 {
    controller::CACHE.with(|c| c.borrow().last_seek_offset)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_set_partial(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().set_partial_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_append_partial(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().append_partial_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_set_prewarm(start: u64, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        controller::CACHE.with(|c| c.borrow_mut().clear_prewarm());
        return;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().set_prewarm_bytes(start, slice));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_prewarm() {
    controller::CACHE.with(|c| c.borrow_mut().clear_prewarm());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_promote_prewarm() -> i32 {
    controller::CACHE.with(|c| i32::from(c.borrow_mut().promote_prewarm()))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_prewarm_end() -> u64 {
    controller::CACHE.with(|c| c.borrow().prewarm_end())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_put_block(idx: u32, ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len == 0 {
        return -1;
    }
    let slice = unsafe { ffi::bytes(ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().put_block_bytes(idx, slice))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_block(idx: u32, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_block_slot(idx, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_block(idx: u32, len: usize) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_block_slot(idx, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_alloc_chunk(idx: u32, write_off: usize, len: usize) -> *mut u8 {
    controller::CACHE.with(|c| c.borrow_mut().alloc_chunk_slot(idx, write_off, len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_commit_chunk(idx: u32, new_valid_len: usize, complete: i32) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().commit_chunk_slot(idx, new_valid_len, complete != 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_block_state(idx: u32) -> u32 {
    controller::CACHE.with(|c| c.borrow().block_state(idx))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_set_stream_len(stream_len: u64) {
    controller::CACHE.with(|c| c.borrow_mut().set_stream_len(stream_len));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_set_inflight(idx: u32, active: i32) {
    controller::CACHE.with(|c| c.borrow_mut().set_worker_inflight(idx, active != 0));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_clear_inflight() {
    controller::CACHE.with(|c| c.borrow_mut().clear_worker_inflight());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_take_read_req() -> u32 {
    controller::CACHE.with(|c| c.borrow_mut().take_read_req())
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_block_count() -> u32 {
    controller::CACHE.with(|c| c.borrow().block_count())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pt_cache_read_cached(
    offset: u64,
    dst_ptr: *mut u8,
    len: usize,
    streaming_mode: i32,
) -> usize {
    if dst_ptr.is_null() || len == 0 {
        return 0;
    }
    let dst = unsafe { std::slice::from_raw_parts_mut(dst_ptr, len) };
    controller::CACHE.with(|c| c.borrow_mut().read_cached(offset, dst, streaming_mode != 0))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_should_yield(
    streaming_mode: i32,
    page_hidden: i32,
    stream_len: u64,
    now_ms: f64,
) -> u32 {
    controller::CACHE.with(|c| {
        c.borrow_mut()
            .should_yield_for_next_block(streaming_mode != 0, page_hidden != 0, stream_len, now_ms)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_next_hidden_block(stream_len: u64) -> i32 {
    controller::CACHE.with(|c| c.borrow_mut().next_hidden_prefetch_block(stream_len))
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_hidden_done(idx: u32) {
    controller::CACHE.with(|c| c.borrow_mut().hidden_done(idx));
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_hidden_clear() {
    controller::CACHE.with(|c| c.borrow_mut().hidden_clear());
}

#[unsafe(no_mangle)]
pub extern "C" fn pt_cache_last_posted_block() -> i32 {
    controller::CACHE.with(|c| c.borrow().last_posted_block)
}
