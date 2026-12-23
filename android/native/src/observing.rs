//! What the video sink presented, for the app's state: the wrappers around
//! the player's backend and its video sink that count the presented pictures
//! and follow the seek generations.
//!
//! This file has no Android type. The rest of the library builds only for
//! Android, so `tests/observing.rs` compiles this one file and runs its tests
//! on a development host.

use oxideav_core::{Packet, VideoFrame};
use player::backend::{
    AudioSink, Backend, Clock, FrameDecision, FrameRateMode, PictureReady, PreparedFrameId,
    ProducerId, SubtitleSink, VideoError, VideoMode, VideoOutput, VideoRequest, VideoSink,
    VideoTarget,
};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::Poll;
use std::time::Duration;

pub(crate) struct PresentationTelemetry {
    pub(crate) requested_seek_gen: AtomicU64,
    observed_seek_gen: AtomicU64,
    pub(crate) presented_seek_gen: AtomicU64,
    pub(crate) presented_frames: AtomicU64,
    pub(crate) last_presented_pts_ms: AtomicU64,
}

impl PresentationTelemetry {
    pub(crate) fn new() -> Self {
        Self {
            requested_seek_gen: AtomicU64::new(0),
            observed_seek_gen: AtomicU64::new(0),
            presented_seek_gen: AtomicU64::new(0),
            presented_frames: AtomicU64::new(0),
            last_presented_pts_ms: AtomicU64::new(u64::MAX),
        }
    }

    pub(crate) fn bump_requested_seek_gen(&self) -> u64 {
        let floor = self
            .observed_seek_gen
            .load(Ordering::Acquire)
            .max(self.presented_seek_gen.load(Ordering::Acquire));
        let mut cur = self.requested_seek_gen.load(Ordering::Acquire);
        loop {
            let next = cur.max(floor).saturating_add(1);
            match self.requested_seek_gen.compare_exchange_weak(
                cur,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return next,
                Err(actual) => cur = actual,
            }
        }
    }

    fn note_observed_seek_gen(&self, seek_gen: u64) {
        self.observed_seek_gen.fetch_max(seek_gen, Ordering::AcqRel);
    }

    fn note_presented(&self, seek_gen: u64, pts: Duration) {
        let pts_ms = pts.as_millis().min((u64::MAX - 1) as u128) as u64;
        self.last_presented_pts_ms.store(pts_ms, Ordering::Release);
        self.presented_seek_gen.fetch_max(seek_gen, Ordering::AcqRel);
        self.presented_frames.fetch_add(1, Ordering::AcqRel);
    }
}

struct ObservingVideoSink {
    inner: Box<dyn VideoSink>,
    telemetry: Arc<PresentationTelemetry>,
}

impl VideoSink for ObservingVideoSink {
    fn output(&self) -> VideoOutput {
        self.inner.output()
    }

    fn platform_decoder(&self) -> &'static str {
        self.inner.platform_decoder()
    }

    fn prefer_software_decoder(&mut self, prefer: bool) -> bool {
        self.inner.prefer_software_decoder(prefer)
    }

    fn poll_transition(&mut self, request: &VideoRequest) -> Poll<Result<VideoMode, VideoError>> {
        let seek_gen = request.seek_generation;
        self.telemetry.note_observed_seek_gen(seek_gen);
        let target = match &request.target {
            VideoTarget::Compressed { params, ready, present_from } => {
                let orig = ready.clone();
                let telemetry = Arc::clone(&self.telemetry);
                let control = Arc::clone(&request.control);
                let producer = request.producer;
                let wrapped = PictureReady::new(move |pts| {
                    if !control.cancelled(producer, seek_gen) {
                        telemetry.note_presented(seek_gen, pts);
                    }
                    orig.ready(pts);
                });
                VideoTarget::Compressed {
                    params: Arc::clone(params),
                    ready: wrapped,
                    present_from: *present_from,
                }
            }
            VideoTarget::Frames { params, ready, reset } => {
                let orig = ready.clone();
                let telemetry = Arc::clone(&self.telemetry);
                let control = Arc::clone(&request.control);
                let producer = request.producer;
                let wrapped = PictureReady::new(move |pts| {
                    if !control.cancelled(producer, seek_gen) {
                        telemetry.note_presented(seek_gen, pts);
                    }
                    orig.ready(pts);
                });
                VideoTarget::Frames {
                    params: Arc::clone(params),
                    ready: wrapped,
                    reset: *reset,
                }
            }
            VideoTarget::Retired => VideoTarget::Retired,
        };
        let wrapped_req = VideoRequest {
            producer: request.producer,
            seek_generation: request.seek_generation,
            output_revision: request.output_revision,
            target,
            deadline: request.deadline,
            control: Arc::clone(&request.control),
        };
        self.inner.poll_transition(&wrapped_req)
    }

    fn push_packet(
        &mut self,
        producer: ProducerId,
        packet: &mut Option<Packet>,
        pts: Duration,
        random_access: bool,
    ) -> Result<(), VideoError> {
        self.inner.push_packet(producer, packet, pts, random_access)
    }

    fn push_frame(
        &mut self,
        producer: ProducerId,
        frame: &mut Option<VideoFrame>,
        pts: Duration,
    ) -> Result<(), VideoError> {
        self.inner.push_frame(producer, frame, pts)
    }

    // A preview is not playback: it reports no presented picture, so the
    // position and the seek state that the app reads stay as they are.
    fn push_preview(
        &mut self,
        producer: ProducerId,
        frame: &mut Option<VideoFrame>,
        pts: Duration,
    ) -> Result<(), VideoError> {
        self.inner.push_preview(producer, frame, pts)
    }

    fn prepare_frame(
        &mut self,
        producer: ProducerId,
        frame: &mut Option<VideoFrame>,
        pts: Duration,
    ) -> Result<PreparedFrameId, VideoError> {
        self.inner.prepare_frame(producer, frame, pts)
    }

    fn decide_frame(
        &mut self,
        producer: ProducerId,
        frame: PreparedFrameId,
        decision: FrameDecision,
    ) -> Result<(), VideoError> {
        self.inner.decide_frame(producer, frame, decision)
    }

    fn present_from(&mut self, producer: ProducerId, start: Duration) -> Result<(), VideoError> {
        self.inner.present_from(producer, start)
    }

    fn set_playing(&mut self, producer: ProducerId, playing: bool) -> Result<(), VideoError> {
        self.inner.set_playing(producer, playing)
    }

    fn frame_lead(&self) -> Duration {
        self.inner.frame_lead()
    }

    fn poll_finish(&mut self, producer: ProducerId) -> Poll<Result<(), VideoError>> {
        self.inner.poll_finish(producer)
    }
}

pub(crate) struct ObservingBackend {
    pub(crate) inner: Arc<dyn Backend>,
    pub(crate) telemetry: Arc<PresentationTelemetry>,
}

impl Backend for ObservingBackend {
    fn audio(&self) -> Box<dyn AudioSink> {
        self.inner.audio()
    }

    fn video(&self, clock: Arc<dyn Clock>) -> Box<dyn VideoSink> {
        Box::new(ObservingVideoSink {
            inner: self.inner.video(clock),
            telemetry: Arc::clone(&self.telemetry),
        })
    }

    fn video_with_frame_rate(
        &self,
        clock: Arc<dyn Clock>,
        mode: FrameRateMode,
    ) -> Box<dyn VideoSink> {
        Box::new(ObservingVideoSink {
            inner: self.inner.video_with_frame_rate(clock, mode),
            telemetry: Arc::clone(&self.telemetry),
        })
    }

    fn subtitles(&self) -> Box<dyn SubtitleSink> {
        self.inner.subtitles()
    }

    fn suspend(&self) {
        self.inner.suspend();
    }

    fn resume(&self) {
        self.inner.resume();
    }

    fn player_scope(&self) -> Option<Arc<dyn Backend>> {
        self.inner.player_scope().map(|scoped| {
            Arc::new(ObservingBackend {
                inner: scoped,
                telemetry: Arc::clone(&self.telemetry),
            }) as Arc<dyn Backend>
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxideav_core::VideoPlane;
    use std::sync::Mutex;

    type Previews = Arc<Mutex<Vec<(ProducerId, VideoFrame, Duration)>>>;

    /// An inner sink that records each preview and gives `answer`. It takes
    /// the frame only when it accepts the preview, as a real sink does.
    struct FakeSink {
        previews: Previews,
        answer: Result<(), VideoError>,
    }

    impl VideoSink for FakeSink {
        fn push_preview(
            &mut self,
            producer: ProducerId,
            frame: &mut Option<VideoFrame>,
            pts: Duration,
        ) -> Result<(), VideoError> {
            self.answer.clone()?;
            let frame = frame.take().expect("a preview carries a frame");
            self.previews.lock().unwrap().push((producer, frame, pts));
            Ok(())
        }

        // A preview must reach `push_preview` and nothing else.
        fn output(&self) -> VideoOutput {
            unreachable!()
        }
        fn poll_transition(&mut self, _: &VideoRequest) -> Poll<Result<VideoMode, VideoError>> {
            unreachable!()
        }
        fn push_packet(
            &mut self,
            _: ProducerId,
            _: &mut Option<Packet>,
            _: Duration,
            _: bool,
        ) -> Result<(), VideoError> {
            unreachable!()
        }
        fn push_frame(
            &mut self,
            _: ProducerId,
            _: &mut Option<VideoFrame>,
            _: Duration,
        ) -> Result<(), VideoError> {
            unreachable!()
        }
        fn present_from(&mut self, _: ProducerId, _: Duration) -> Result<(), VideoError> {
            unreachable!()
        }
        fn set_playing(&mut self, _: ProducerId, _: bool) -> Result<(), VideoError> {
            unreachable!()
        }
        fn frame_lead(&self) -> Duration {
            unreachable!()
        }
        fn poll_finish(&mut self, _: ProducerId) -> Poll<Result<(), VideoError>> {
            unreachable!()
        }
    }

    fn observing(answer: Result<(), VideoError>) -> (ObservingVideoSink, Previews) {
        let previews = Previews::default();
        let inner = Box::new(FakeSink { previews: Arc::clone(&previews), answer });
        let telemetry = Arc::new(PresentationTelemetry::new());
        (ObservingVideoSink { inner, telemetry }, previews)
    }

    /// Every value that the app reads from the record of presentation.
    fn record(sink: &ObservingVideoSink) -> [u64; 5] {
        let t = &sink.telemetry;
        [
            t.requested_seek_gen.load(Ordering::Acquire),
            t.observed_seek_gen.load(Ordering::Acquire),
            t.presented_seek_gen.load(Ordering::Acquire),
            t.presented_frames.load(Ordering::Acquire),
            t.last_presented_pts_ms.load(Ordering::Acquire),
        ]
    }

    fn picture() -> Option<VideoFrame> {
        let plane = VideoPlane { stride: 2, data: vec![7; 4] };
        Some(VideoFrame { pts: Some(41), planes: vec![plane] })
    }

    #[test]
    fn a_preview_reaches_the_sink_and_is_not_recorded_as_presented() {
        let (mut sink, previews) = observing(Ok(()));
        let before = record(&sink);
        let mut frame = picture();

        let answer = sink.push_preview(ProducerId(3), &mut frame, Duration::from_millis(1234));

        assert!(answer.is_ok(), "{answer:?}");
        assert!(frame.is_none(), "the sink took the frame");
        let previews = previews.lock().unwrap();
        assert_eq!(previews.len(), 1);
        let (producer, frame, pts) = &previews[0];
        assert_eq!(*producer, ProducerId(3));
        assert_eq!(frame.pts, Some(41));
        assert_eq!((frame.planes[0].stride, &frame.planes[0].data), (2, &vec![7; 4]));
        assert_eq!(*pts, Duration::from_millis(1234));
        assert_eq!(record(&sink), before, "a preview is not a presented picture");
    }

    #[test]
    fn a_refused_preview_gives_the_answer_of_the_sink_and_keeps_the_frame() {
        let (mut sink, previews) = observing(Err(VideoError::Superseded));
        let before = record(&sink);
        let mut frame = picture();

        let answer = sink.push_preview(ProducerId(3), &mut frame, Duration::from_millis(1234));

        assert!(matches!(answer, Err(VideoError::Superseded)), "{answer:?}");
        assert!(frame.is_some(), "a refused preview leaves the frame with the caller");
        assert!(previews.lock().unwrap().is_empty());
        assert_eq!(record(&sink), before);
    }
}
