//! Asks the engine for the player's next reads before the player wants them.
//!
//! The player reads a film 512 KiB at a time, and the engine fetches no further than the end of a read. One read at a
//! time therefore costs a round trip to the peer for each 512 KiB. Several reads in flight share that round trip.
//!
//! A seek has to wait for what was asked before it: Hypercore does not take back a request. So no more reads are in
//! flight than fit the connection without slowing each other down, and a slow connection stays at one.
#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::time::Duration;
#[cfg(not(test))]
use std::time::Instant;

use bytes::{Buf, Bytes};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
// The tests run on tokio's paused clock: it moves only when every task waits, so a busy machine changes no result.
#[cfg(test)]
use tokio::time::Instant;

use crate::ipc_hrpc::HrpcClient;
use crate::ipc_schema::peartube_ipc::MediaReadReq;

/// 4 MiB of the player's reads, which is also the most that is held here.
const MAX_READS: usize = 8;
/// A read that takes longer than this would hold up a seek too long.
const SLOW_READ: Duration = Duration::from_millis(500);
/// Player reads before one more read in flight is tried again after it slowed the others down.
const HOLD: u32 = 32;
/// A player that stays away this long is full or paused. How long its reads took says nothing about the connection.
const AWAY: Duration = Duration::from_millis(50);

struct Read {
    chunks: mpsc::UnboundedReceiver<bare_rpc::Result<Bytes>>,
    /// Takes the chunks as they come, so that a read ends in the engine even while the player is paused.
    taker: JoinHandle<()>,
    /// Bytes of a chunk that the player has not taken yet.
    rest: Bytes,
    left: usize,
    asked: Instant,
    /// How many reads were in flight with this one, or `None` when its time does not count.
    depth: Option<usize>,
    /// Asked for before the player wanted it.
    early: bool,
}

impl Drop for Read {
    /// Drops the stream, which stops the read in the engine.
    fn drop(&mut self) {
        self.taker.abort();
    }
}

pub struct MediaAhead {
    reads: VecDeque<Read>,
    /// The next byte the player wants if it reads on in order.
    next: u64,
    /// The end of the last read in `reads`.
    end: u64,
    /// How many reads may be in flight.
    depth: usize,
    /// How long a read takes when it is the only one.
    alone: Duration,
    /// Reads to go before `depth` may grow again.
    hold: u32,
    /// When the player got its last read.
    served: Instant,
}

impl Default for MediaAhead {
    fn default() -> Self {
        Self::at(0)
    }
}

impl MediaAhead {
    fn at(offset: u64) -> Self {
        Self {
            reads: VecDeque::new(),
            next: offset,
            end: offset,
            depth: 1,
            alone: Duration::ZERO,
            hold: 0,
            served: Instant::now(),
        }
    }

    /// Fills `buf` from `offset`, or up to the end of the film. Any other offset than the next one drops the reads
    /// that are in flight, which stops them in the engine.
    pub async fn read_at(
        &mut self,
        hrpc: &HrpcClient,
        handle: u64,
        size: Option<u64>,
        offset: u64,
        buf: &mut [u8],
    ) -> Result<usize, String> {
        if offset != self.next {
            *self = Self::at(offset);
        }
        let away = self.served.elapsed() > AWAY;
        for read in &mut self.reads {
            read.early = true;
            if away {
                read.depth = None;
            }
        }
        let mut written = 0;
        while written < buf.len() {
            self.ask(hrpc, handle, size, buf.len(), buf.len() - written)
                .await?;
            let read = &mut self.reads[0];
            if read.rest.is_empty() {
                match read.chunks.recv().await {
                    Some(Ok(chunk)) => read.rest = chunk,
                    ended => {
                        // An engine that was suspended or closed the film meanwhile ended the early reads. What it
                        // says now counts, so ask once more, as if nothing had been asked early. The player hears
                        // only of a second failure.
                        let early = read.early;
                        *self = Self::at(self.next);
                        match ended {
                            _ if early => continue,
                            Some(Err(err)) => return Err(err.to_string()),
                            // The player takes 0 bytes as the end of the film and asks no more.
                            _ if written == 0 && size.is_some_and(|size| self.next < size) => {
                                return Err("the read ended before the film's end".into());
                            }
                            _ => break,
                        }
                    }
                }
            }
            let take = read.rest.len().min(read.left).min(buf.len() - written);
            read.rest.copy_to_slice(&mut buf[written..written + take]);
            read.left -= take;
            written += take;
            self.next += take as u64;
            if read.left == 0 {
                let (took, depth) = (read.asked.elapsed(), read.depth);
                self.reads.pop_front();
                if let Some(depth) = depth {
                    self.pace(took, depth);
                }
            }
        }
        self.served = Instant::now();
        Ok(written)
    }

    /// Asks for reads until `depth` are in flight: the first for the `want` bytes the player waits for, the others for
    /// the player's `step`, up to the end of the film.
    async fn ask(
        &mut self,
        hrpc: &HrpcClient,
        handle: u64,
        size: Option<u64>,
        step: usize,
        want: usize,
    ) -> Result<(), String> {
        while self.reads.len() < self.depth {
            let early = !self.reads.is_empty();
            let length = if early {
                (step as u64).min(size.unwrap_or(0).saturating_sub(self.end))
            } else {
                want as u64
            };
            if length == 0 {
                break;
            }
            let req = MediaReadReq {
                handle,
                offset: self.end,
                length,
            };
            let mut stream = match hrpc.media_read(&req).await {
                Ok(stream) => stream,
                Err(_) if early => break,
                Err(err) => return Err(err.to_string()),
            };
            let (tx, chunks) = mpsc::unbounded_channel();
            let taker = tokio::spawn(async move {
                while let Some(chunk) = stream.next().await {
                    if tx.send(chunk).is_err() {
                        break;
                    }
                }
            });
            self.reads.push_back(Read {
                chunks,
                taker,
                rest: Bytes::new(),
                left: length as usize,
                asked: Instant::now(),
                depth: Some(self.reads.len() + 1),
                early,
            });
            self.end += length;
        }
        Ok(())
    }

    /// One more read in flight while they do not slow each other down, one fewer once they do.
    fn pace(&mut self, took: Duration, depth: usize) {
        if depth > self.depth {
            // Asked for before the last step down.
            return;
        }
        if self.depth == 1 {
            if took > self.alone * 3 / 2 {
                // Another connection, or the end of what was on the device: what was learned no longer holds.
                self.hold = 0;
            }
            self.alone = took;
        }
        if took > SLOW_READ || took > self.alone * 3 / 2 {
            if self.depth > 1 {
                self.depth -= 1;
                self.hold = HOLD;
            }
        } else if self.hold > 0 {
            self.hold -= 1;
        } else if took <= self.alone * 5 / 4 {
            self.depth = (self.depth + 1).min(MAX_READS);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use bare_rpc::{CommandRouter, RemoteError, Rpc};
    use parking_lot::Mutex;
    use tokio::sync::{Mutex as Turn, Notify};

    const STEP: usize = 4096;
    const SIZE: u64 = 64 * STEP as u64 + 100;

    fn byte(at: u64) -> u8 {
        (at.wrapping_mul(0x9e37_79b1) >> 13) as u8
    }

    /// An engine on the other end of a real bare-rpc session. Each read answers after `delay`; `one_by_one` lets no
    /// two reads share it, like a slow connection.
    #[derive(Default)]
    struct Engine {
        delay: Duration,
        one_by_one: bool,
        turn: Turn<()>,
        asked: Mutex<Vec<(u64, u64)>>,
        open: AtomicUsize,
        most: AtomicUsize,
        /// What every read gets from now on instead of its bytes: an error, or an early end.
        fault: Mutex<Option<Option<&'static str>>>,
        faulted: Notify,
        /// Reads of these offsets fail, once for each entry.
        broken: Mutex<Vec<u64>>,
        /// Every read ends cleanly at this byte.
        cut: Mutex<Option<u64>>,
    }

    impl Engine {
        fn start(self) -> (Arc<Self>, HrpcClient) {
            let engine = Arc::new(self);
            let mut router = CommandRouter::new();
            let served = Arc::clone(&engine);
            router.on_request(
                crate::ipc_hrpc::commands::MEDIA_READ,
                move |mut incoming| {
                    let engine = Arc::clone(&served);
                    async move {
                        let req: MediaReadReq =
                            compact_encoding::decode(incoming.into_data()).expect("a read");
                        let mut out = incoming.create_response_stream().await.expect("a stream");
                        engine.asked.lock().push((req.offset, req.length));
                        let open = engine.open.fetch_add(1, Ordering::SeqCst) + 1;
                        engine.most.fetch_max(open, Ordering::SeqCst);
                        let fault = engine.serve(&req, &mut out).await;
                        engine.open.fetch_sub(1, Ordering::SeqCst);
                        if let Some(Some(why)) = fault {
                            let _ = out.abort(RemoteError::new(why)).await;
                        }
                    }
                },
            );
            let (to_engine, engine_rx) = mpsc::unbounded_channel();
            let (to_app, app_rx) = mpsc::unbounded_channel();
            let opts = bare_rpc::Options::default;
            // The engine's half ends with its channel.
            let _ = Rpc::from_channels(to_app, engine_rx, Arc::new(router), opts());
            let app = Rpc::from_channels(to_engine, app_rx, Arc::new(CommandRouter::new()), opts());
            (engine, HrpcClient::new(app))
        }

        async fn serve(
            &self,
            req: &MediaReadReq,
            out: &mut bare_rpc::OutgoingStream,
        ) -> Option<Option<&'static str>> {
            let faulted = self.faulted.notified();
            if let Some(fault) = *self.fault.lock() {
                return Some(fault);
            }
            let bytes = async {
                let wait = async {
                    let turn = if self.one_by_one {
                        Some(self.turn.lock().await)
                    } else {
                        None
                    };
                    tokio::time::sleep(self.delay).await;
                    turn
                };
                let _turn = tokio::select! {
                    () = out.cancelled() => return None,
                    turn = wait => turn,
                };
                {
                    let mut broken = self.broken.lock();
                    if let Some(at) = broken.iter().position(|offset| *offset == req.offset) {
                        broken.swap_remove(at);
                        return Some(Some("broken"));
                    }
                }
                let end = (req.offset + req.length).min(self.cut.lock().unwrap_or(SIZE));
                let bytes: Vec<u8> = (req.offset..end).map(byte).collect();
                for chunk in bytes.chunks(1000) {
                    if out.write(Bytes::copy_from_slice(chunk)).await.is_err() {
                        return None;
                    }
                }
                None
            };
            tokio::select! {
                fault = bytes => fault,
                () = faulted => *self.fault.lock(),
            }
        }

        fn fail(&self, fault: Option<&'static str>) {
            *self.fault.lock() = Some(fault);
            self.faulted.notify_waiters();
        }
    }

    async fn read(ahead: &mut MediaAhead, hrpc: &HrpcClient, offset: u64) -> Result<usize, String> {
        let mut buf = [0; STEP];
        let n = ahead.read_at(hrpc, 1, Some(SIZE), offset, &mut buf).await?;
        for (i, got) in buf[..n].iter().enumerate() {
            assert_eq!(*got, byte(offset + i as u64), "byte {}", offset + i as u64);
        }
        Ok(n)
    }

    /// Lets the messages that are under way arrive.
    async fn settle() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn reads_in_order_share_the_round_trip() {
        let (engine, hrpc) = Engine {
            delay: Duration::from_millis(60),
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        let mut offset = 0;
        while offset < SIZE {
            offset += read(&mut ahead, &hrpc, offset).await.expect("read") as u64;
        }
        assert_eq!(read(&mut ahead, &hrpc, offset).await, Ok(0));
        let most = engine.most.load(Ordering::SeqCst);
        assert!(
            (4..=MAX_READS).contains(&most),
            "{most} reads were in flight"
        );
        let asked = engine.asked.lock().clone();
        assert_eq!(
            asked[0],
            (0, STEP as u64),
            "the first read asks for no more than the player"
        );
        assert_eq!(
            asked
                .iter()
                .take_while(|read| read.0 < SIZE)
                .map(|read| read.1)
                .sum::<u64>(),
            SIZE
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_connection_gets_one_read_at_a_time() {
        let slow = SLOW_READ + Duration::from_millis(20);
        let (engine, hrpc) = Engine {
            delay: slow,
            one_by_one: true,
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        for i in 0..3 {
            assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
        }
        assert_eq!(engine.most.load(Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_full_connection_gets_no_more_reads() {
        let (engine, hrpc) = Engine {
            delay: Duration::from_millis(40),
            one_by_one: true,
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        for i in 0..24 {
            if i == 8 {
                let most = engine.most.swap(0, Ordering::SeqCst);
                assert!(most <= 3, "{most} reads waited for each other");
            }
            assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
        }
        assert_eq!(
            engine.most.load(Ordering::SeqCst),
            1,
            "it did not try again at once"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_paused_player_does_not_look_like_a_slow_connection() {
        let (_engine, hrpc) = Engine {
            delay: Duration::from_millis(60),
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        let mut offset = 0;
        for _ in 0..12 {
            offset += read(&mut ahead, &hrpc, offset).await.expect("read") as u64;
        }
        let depth = ahead.depth;
        assert!(depth > 1);
        tokio::time::sleep(Duration::from_millis(400)).await;
        for _ in 0..depth {
            offset += read(&mut ahead, &hrpc, offset).await.expect("read") as u64;
        }
        assert!(
            ahead.depth >= depth,
            "{} reads, {depth} before the pause",
            ahead.depth
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_seek_ends_the_reads_ahead() {
        let (engine, hrpc) = Engine {
            delay: Duration::from_millis(20),
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        for i in 0..8 {
            assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
        }
        let asked = engine.asked.lock().len();
        // Forward, back, and into bytes that were asked for before.
        for offset in [40 * STEP as u64, 7, 9 * STEP as u64] {
            assert_eq!(read(&mut ahead, &hrpc, offset).await, Ok(STEP));
        }
        settle().await;
        assert_eq!(
            engine.asked.lock().len(),
            asked + 3,
            "each seek asks for one read"
        );
        assert_eq!(engine.open.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_dropped_reader_leaves_no_read_open() {
        let (engine, hrpc) = Engine {
            delay: Duration::from_millis(100),
            ..Engine::default()
        }
        .start();
        let mut ahead = MediaAhead::default();
        for i in 0..4 {
            assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
        }
        let stalled =
            tokio::time::timeout(Duration::from_millis(10), read(&mut ahead, &hrpc, 0)).await;
        assert!(stalled.is_err());
        drop(ahead);
        settle().await;
        assert_eq!(engine.open.load(Ordering::SeqCst), 0);
    }

    /// The player already waits for a read that was asked early when it fails.
    #[tokio::test(start_paused = true)]
    async fn an_early_read_that_fails_is_asked_once_more() {
        let at = 3 * STEP as u64;
        for failures in [1, 2] {
            let (engine, hrpc) = Engine {
                delay: Duration::from_millis(60),
                broken: Mutex::new(vec![at; failures]),
                ..Engine::default()
            }
            .start();
            let mut ahead = MediaAhead::default();
            for i in 0..3 {
                assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
            }
            let asked = || {
                engine
                    .asked
                    .lock()
                    .iter()
                    .filter(|read| read.0 == at)
                    .count()
            };
            settle().await;
            assert_eq!(asked(), 1, "asked early");
            let first = read(&mut ahead, &hrpc, at).await;
            assert_eq!(asked(), 2);
            if failures == 2 {
                assert!(first.is_err(), "{first:?}");
                assert_eq!(read(&mut ahead, &hrpc, at).await, Ok(STEP));
            } else {
                assert_eq!(first, Ok(STEP));
            }
            for i in 4..12 {
                assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
            }
        }
    }

    /// A clean end before the film's size, with none of the bytes of a read and with a part of them.
    #[tokio::test(start_paused = true)]
    async fn an_end_before_the_films_size_is_an_error() {
        for part in [0, 1000] {
            let cut = 8 * STEP + part;
            let (engine, hrpc) = Engine {
                delay: Duration::from_millis(60),
                cut: Mutex::new(Some(cut as u64)),
                ..Engine::default()
            }
            .start();
            let mut ahead = MediaAhead::default();
            for i in 0..8 {
                assert_eq!(read(&mut ahead, &hrpc, i * STEP as u64).await, Ok(STEP));
            }
            if part > 0 {
                assert_eq!(read(&mut ahead, &hrpc, 8 * STEP as u64).await, Ok(part));
            }
            for _ in 0..2 {
                let end = read(&mut ahead, &hrpc, cut as u64).await;
                assert!(end.is_err(), "{part} bytes, then {end:?}");
            }
            // Without the film's size, a clean end is all there is to go by.
            let mut buf = [0; STEP];
            let end = ahead.read_at(&hrpc, 1, None, cut as u64, &mut buf).await;
            assert_eq!(end, Ok(0));
            *engine.cut.lock() = None;
            let mut offset = cut as u64;
            while offset < SIZE {
                offset += read(&mut ahead, &hrpc, offset).await.expect("read on") as u64;
            }
            assert_eq!(read(&mut ahead, &hrpc, SIZE).await, Ok(0));
        }
    }

    /// A suspended engine ends its reads with an error, and one that closes the film ends them early. The player was
    /// paused, so it must read on as if the reads ahead had never been.
    #[tokio::test(start_paused = true)]
    async fn an_end_while_the_player_is_paused_is_not_the_next_reads_end() {
        for fault in [Some("suspending"), None] {
            let (engine, hrpc) = Engine {
                delay: Duration::from_millis(60),
                ..Engine::default()
            }
            .start();
            let mut ahead = MediaAhead::default();
            let mut offset = 0;
            for _ in 0..8 {
                offset += read(&mut ahead, &hrpc, offset).await.expect("read") as u64;
            }
            assert!(ahead.reads.len() > 1);
            engine.fail(fault);
            settle().await;
            // Still suspended: the player hears what the engine says now.
            let now = loop {
                match read(&mut ahead, &hrpc, offset).await {
                    Ok(STEP) => offset += STEP as u64,
                    other => break other,
                }
            };
            assert!(now.is_err(), "{now:?}");
            *engine.fault.lock() = None;
            for _ in 0..12 {
                assert_eq!(read(&mut ahead, &hrpc, offset).await, Ok(STEP));
                offset += STEP as u64;
            }
        }
    }
}
