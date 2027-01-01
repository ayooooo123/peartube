use crate::{controller, ffi};
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const PROBE_PAGE_SIZE: usize = 64 * 1024;
const STREAM_PAGE_SIZE: usize = 256 * 1024;
const MAX_PAGES: usize = 4;

struct CachePage {
    start: u64,
    valid: usize,
    stamp: u64,
    data: Vec<u8>,
}

pub(crate) const DEFER_TAIL_MAX_SPAN: u64 = 16 * 1024 * 1024;
pub(crate) const DEFER_TAIL_CUTOFF: u64 = 4 * 1024 * 1024;

pub(crate) struct DeferTailState {
    pub(crate) active: AtomicBool,
    pub(crate) cutoff: AtomicU64,
    pub(crate) min_offset: AtomicU64,
    pub(crate) void_base: AtomicU64,
}

impl DeferTailState {
    pub(crate) fn new(cutoff: u64) -> Self {
        Self {
            active: AtomicBool::new(true),
            cutoff: AtomicU64::new(cutoff),
            min_offset: AtomicU64::new(u64::MAX),
            void_base: AtomicU64::new(u64::MAX),
        }
    }

    pub(crate) fn recorded_offset(&self) -> Option<u64> {
        let v = self.min_offset.load(Ordering::Relaxed);
        (v < u64::MAX).then_some(v)
    }
}

pub(crate) struct SyntheticOverlay {
    pub(crate) active: AtomicBool,
    pub(crate) start: u64,
    pub(crate) data: Vec<u8>,
}

impl SyntheticOverlay {
    pub(crate) fn new(start: u64, data: Vec<u8>) -> Self {
        Self {
            active: AtomicBool::new(true),
            start,
            data,
        }
    }
}

pub(crate) enum ExtraSlice {
    Owned { base: u64, data: Arc<[u8]> },
    /// Host-backed JS slice `[base..base+len)` served via `ffi::read_at` without growing WASM memory.
    HostRange { base: u64, len: usize },
}

impl ExtraSlice {
    pub(super) fn base(&self) -> u64 {
        match self {
            Self::Owned { base, .. } | Self::HostRange { base, .. } => *base,
        }
    }

    pub(super) fn len(&self) -> usize {
        match self {
            Self::Owned { data, .. } => data.len(),
            Self::HostRange { len, .. } => *len,
        }
    }
}

pub(super) struct HttpRangeSource {
    pub(super) len: u64,
    pos: u64,
    clock: u64,
    pub(super) streaming: Arc<AtomicBool>,
    cache_only: bool,
    pub(super) defer_tail: Option<Arc<DeferTailState>>,
    pub(super) overlay: Option<Arc<SyntheticOverlay>>,
    pub(super) extra_slice: Option<ExtraSlice>,
    pub(super) miss_offset: Option<Arc<AtomicU64>>,
    pages: Vec<CachePage>,
}

impl HttpRangeSource {
    pub(super) fn new(streaming: Arc<AtomicBool>) -> Self {
        let len = ffi::stream_len();
        Self {
            len,
            pos: 0,
            clock: 0,
            streaming,
            cache_only: false,
            defer_tail: None,
            overlay: None,
            extra_slice: None,
            miss_offset: None,
            pages: Vec::with_capacity(MAX_PAGES),
        }
    }

    pub(super) fn new_cache_only(streaming: Arc<AtomicBool>) -> Self {
        let mut s = Self::new(streaming);
        s.cache_only = true;
        s
    }

    fn fetch_at(&mut self, pos: u64) -> io::Result<usize> {
        self.clock = self.clock.wrapping_add(1);
        if let Some(idx) = self
            .pages
            .iter()
            .position(|p| p.valid > 0 && pos >= p.start && pos < p.start + p.valid as u64)
        {
            self.pages[idx].stamp = self.clock;
            return Ok(idx);
        }
        let chunk_size = if self.streaming.load(Ordering::Relaxed) {
            STREAM_PAGE_SIZE
        } else {
            PROBE_PAGE_SIZE
        };
        let aligned_start = (pos / chunk_size as u64) * chunk_size as u64;
        let page_start = controller::CACHE.with(|c| c.borrow().page_start_for(pos, aligned_start));
        if page_start >= self.len {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "past stream end"));
        }
        let want = (self.len - page_start).min(chunk_size as u64) as usize;
        let slot = if self.pages.len() < MAX_PAGES {
            let idx = self.pages.len();
            self.pages.push(CachePage {
                start: 0,
                valid: 0,
                stamp: 0,
                data: Vec::with_capacity(STREAM_PAGE_SIZE),
            });
            idx
        } else {
            self.pages
                .iter()
                .enumerate()
                .min_by_key(|(_, p)| p.stamp)
                .map(|(i, _)| i)
                .unwrap_or(0)
        };
        let page = &mut self.pages[slot];
        if page.data.len() < want {
            page.data.resize(want, 0);
        }
        let streaming = self.streaming.load(Ordering::Relaxed);
        let mut filled = 0usize;
        let need_past_pos = (pos - page_start) as usize;
        while filled < want {
            let cur_off = page_start + filled as u64;
            let cached_got = controller::CACHE.with(|c| {
                c.borrow_mut().read_cached(cur_off, &mut page.data[filled..want], streaming)
            });
            if cached_got > 0 {
                filled += cached_got;
                continue;
            }
            // A short cache hit must not trigger a synchronous host read for the rest.
            if self.cache_only || filled > need_past_pos {
                break;
            }
            let req_len = want - filled;
            let got = ffi::read_at(cur_off, &mut page.data[filled..want]);
            if got == ffi::HOST_WOULD_BLOCK {
                page.valid = 0;
                controller::CACHE.with(|c| c.borrow_mut().record_miss(cur_off, req_len));
                return Err(io::Error::new(io::ErrorKind::WouldBlock, "would block"));
            }
            if got < 0 {
                page.valid = 0;
                return Err(io::Error::other("HTTP Range read failed"));
            }
            if got == 0 {
                break;
            }
            filled += got as usize;
        }
        if filled == 0 {
            page.valid = 0;
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "empty Range response"));
        }
        page.start = page_start;
        page.valid = filled;
        page.stamp = self.clock;
        Ok(slot)
    }
}

impl Read for HttpRangeSource {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() || self.pos >= self.len {
            return Ok(0);
        }
        let avail = (self.len - self.pos).min(out.len() as u64) as usize;
        if let Some(ov) = self.overlay.as_ref()
            && ov.active.load(Ordering::Relaxed)
            && self.pos >= ov.start
            && self.pos < ov.start.saturating_add(ov.data.len() as u64)
        {
            let rel = (self.pos - ov.start) as usize;
            let n = avail.min(ov.data.len() - rel);
            out[..n].copy_from_slice(&ov.data[rel..rel + n]);
            self.pos += n as u64;
            return Ok(n);
        }
        if let Some(extra) = &self.extra_slice {
            match extra {
                ExtraSlice::Owned { base, data }
                    if self.pos >= *base && self.pos < base.saturating_add(data.len() as u64) =>
                {
                    let rel = (self.pos - *base) as usize;
                    let n = avail.min(data.len() - rel);
                    out[..n].copy_from_slice(&data[rel..rel + n]);
                    self.pos += n as u64;
                    return Ok(n);
                }
                ExtraSlice::HostRange { base, len }
                    if self.pos >= *base && self.pos < base.saturating_add(*len as u64) =>
                {
                    let rem = (base.saturating_add(*len as u64) - self.pos) as usize;
                    let n = avail.min(rem);
                    let got = ffi::read_at(self.pos, &mut out[..n]);
                    if got > 0 {
                        let got = (got as usize).min(n);
                        self.pos += got as u64;
                        return Ok(got);
                    }
                }
                _ => {}
            }
        }
        let streaming = self.streaming.load(Ordering::Relaxed);
        let direct = controller::CACHE.with(|c| {
            c.borrow_mut().read_cached(self.pos, &mut out[..avail], streaming)
        });
        if direct > 0 {
            self.pos += direct as u64;
            return Ok(direct);
        }
        // Defer far-tail MKV Cues until the worker has prefetched them.
        if let Some(dt) = self.defer_tail.as_ref()
            && dt.active.load(Ordering::Relaxed)
            && self.pos >= dt.cutoff.load(Ordering::Relaxed)
        {
            if self.len.saturating_sub(self.pos) <= DEFER_TAIL_MAX_SPAN {
                dt.min_offset.fetch_min(self.pos, Ordering::Relaxed);
            }
            const VOID_HDR: [u8; 2] = [0xEC, 0x80];
            let base = dt.void_base.load(Ordering::Relaxed);
            let rel = if base != u64::MAX && self.pos == base + 1 {
                1usize
            } else {
                dt.void_base.store(self.pos, Ordering::Relaxed);
                0usize
            };
            let n = avail.min(VOID_HDR.len() - rel);
            out[..n].copy_from_slice(&VOID_HDR[rel..rel + n]);
            self.pos += n as u64;
            return Ok(n);
        }
        if self.cache_only {
            if let Some(m) = self.miss_offset.as_ref() {
                if m.load(Ordering::Relaxed) == u64::MAX {
                    m.store(self.pos, Ordering::Relaxed);
                }
            }
            return Ok(0);
        }
        let slot = match self.fetch_at(self.pos) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(0),
            Err(e) => return Err(e),
        };
        let page = &self.pages[slot];
        let page_off = (self.pos - page.start) as usize;
        if page_off >= page.valid {
            return Ok(0);
        }
        let n = avail.min(page.valid - page_off);
        out[..n].copy_from_slice(&page.data[page_off..page_off + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for HttpRangeSource {
    fn seek(&mut self, style: SeekFrom) -> io::Result<u64> {
        let next: i128 = match style {
            SeekFrom::Start(off) => i128::from(off),
            SeekFrom::Current(rel) => i128::from(self.pos) + i128::from(rel),
            SeekFrom::End(rel) => i128::from(self.len) + i128::from(rel),
        };
        if next < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "negative seek"));
        }
        self.pos = (next as u64).min(self.len);
        controller::CACHE.with(|c| {
            c.borrow_mut().last_seek_offset = self.pos as i64;
        });
        Ok(self.pos)
    }
}
