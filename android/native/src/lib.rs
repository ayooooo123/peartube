//! libpeartube.so: peartube-media's player for the Kotlin app, behind JNI for
//! `com.peartube.app.player.NativePlayer`. OxideAV codecs plus the platform's
//! own decoders; MediaCodec draws onto the app's SurfaceViews, AAudio plays.
//!
//! A player is a handle (a boxed `Player`). Surfaces belong to the one
//! `AndroidBackend` and outlive single playbacks: the activity re-creates them
//! on stop/start, whichever player is open.

use jni::objects::{GlobalRef, JClass, JMethodID, JObject, JString, JValue};
use jni::signature::{Primitive, ReturnType};
use jni::sys::{jboolean, jint, jlong, jstring};
use jni::{JNIEnv, JavaVM};
use oxideav_core::{Packet, RuntimeContext, VideoFrame};
use player::android::surface::{SurfaceBinding, SurfaceRegistry, SurfaceRetirement};
use player::backend::{
    AudioSink, Backend, Clock, FrameDecision, PictureReady, PreparedFrameId, ProducerId,
    SubtitleSink, VideoError, VideoMode, VideoOutput, VideoRequest, VideoSink, VideoTarget,
};
use player::{
    AndroidBackend, AudioOutputMode, ByteSource, FrameRateMode, Player, PlayerOptions, State,
    TrackKind,
};
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

#[cfg(any(feature = "engine-rust-static", test))]
mod engine_jni;

/// The player's allocator. The software decoders allocate and free a lot each
/// frame: on a Pixel 5a, 720p XviD took 23 ms a frame with Android's own
/// allocator and 11 ms with mimalloc.
#[global_allocator]
static ALLOCATOR: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Every container and decoder the player can use, built once.
static CODECS: LazyLock<Arc<RuntimeContext>> = LazyLock::new(|| Arc::new(codecs::context()));

static BACKEND: LazyLock<Arc<AndroidBackend>> = LazyLock::new(AndroidBackend::new);

// ---- Playback ----

struct PresentationTelemetry {
    requested_seek_gen: AtomicU64,
    observed_seek_gen: AtomicU64,
    presented_seek_gen: AtomicU64,
    presented_frames: AtomicU64,
    last_presented_pts_ms: AtomicU64,
}

impl PresentationTelemetry {
    fn new() -> Self {
        Self {
            requested_seek_gen: AtomicU64::new(0),
            observed_seek_gen: AtomicU64::new(0),
            presented_seek_gen: AtomicU64::new(0),
            presented_frames: AtomicU64::new(0),
            last_presented_pts_ms: AtomicU64::new(u64::MAX),
        }
    }

    fn bump_requested_seek_gen(&self) -> u64 {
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

struct ObservingBackend {
    inner: Arc<dyn Backend>,
    telemetry: Arc<PresentationTelemetry>,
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

struct PlayerHandle {
    player: Player,
    telemetry: Arc<PresentationTelemetry>,
}

fn player_handle<'a>(handle: jlong) -> &'a PlayerHandle {
    // SAFETY: handles come from `open` and stay valid until `close`, which the
    // Kotlin side calls once, after its last use.
    unsafe { &*(handle as *const PlayerHandle) }
}

fn player<'a>(handle: jlong) -> &'a Player {
    &player_handle(handle).player
}

fn parse_player_options(
    env: &mut JNIEnv,
    soundfont: &JString,
    audio_mode: &JString,
    frame_rate_mode: &JString,
    prefer_fel_12bit: jboolean,
) -> PlayerOptions {
    let soundfont = if soundfont.is_null() {
        None
    } else {
        env.get_string(soundfont).ok().map(|path| PathBuf::from(String::from(path)))
    };
    let am_str = (!audio_mode.is_null())
        .then(|| env.get_string(audio_mode).ok().map(String::from))
        .flatten()
        .unwrap_or_default();
    let fr_str = (!frame_rate_mode.is_null())
        .then(|| env.get_string(frame_rate_mode).ok().map(String::from))
        .flatten()
        .unwrap_or_default();
    let audio_mode = match am_str.to_ascii_lowercase().as_str() {
        "passthrough" => AudioOutputMode::Passthrough,
        "bitperfect" | "bit_perfect" => AudioOutputMode::BitPerfectPcm,
        "stereo" => AudioOutputMode::Stereo,
        _ => AudioOutputMode::Auto,
    };
    let frame_rate_mode = match fr_str.to_ascii_lowercase().as_str() {
        "exact" => FrameRateMode::Exact,
        "off" => FrameRateMode::Off,
        _ => FrameRateMode::Seamless,
    };
    PlayerOptions {
        soundfont,
        audio_mode,
        frame_rate_mode,
        prefer_fel_12bit: prefer_fel_12bit != 0,
        steep_dsd_filter: true,
        audio_languages: device_languages(env).unwrap_or_else(|_| {
            // A Java exception left pending aborts the app at the next JNI call.
            let _ = env.exception_clear();
            Vec::new()
        }),
        ..PlayerOptions::default()
    }
}

/// The languages set on the device, best first: `en-US`, `hi-IN`.
fn device_languages(env: &mut JNIEnv) -> jni::errors::Result<Vec<String>> {
    let locales = env.call_static_method("android/os/LocaleList", "getDefault", "()Landroid/os/LocaleList;", &[])?.l()?;
    let tags = env.call_method(&locales, "toLanguageTags", "()Ljava/lang/String;", &[])?.l()?;
    let tags = String::from(env.get_string(&JString::from(tags))?);
    Ok(tags.split(',').map(str::to_owned).collect())
}

struct JniByteSource {
    vm: JavaVM,
    source: GlobalRef,
    read_at_mid: JMethodID,
    cancel_mid: JMethodID,
    release_mid: JMethodID,
    known_size: Option<u64>,
    ext_hint: Option<String>,
    cancelled: AtomicBool,
    released: AtomicBool,
}

// SAFETY: `GlobalRef` and `JavaVM` are Send+Sync; `JMethodID` is a process-wide
// immutable method identifier for the pinned `ByteSourceCallback` interface.
unsafe impl Send for JniByteSource {}
unsafe impl Sync for JniByteSource {}

impl ByteSource for JniByteSource {
    fn size(&self) -> Option<u64> {
        self.known_size
    }

    fn extension_hint(&self) -> Option<&str> {
        self.ext_hint.as_deref()
    }

    fn read_at(&self, offset: u64, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled"));
        }
        if buf.is_empty() {
            return Ok(0);
        }
        let mut env = self
            .vm
            .attach_current_thread_as_daemon()
            .map_err(|e| std::io::Error::other(format!("JNI attach failed: {e}")))?;
        let len = buf.len().min(i32::MAX as usize);
        let res = env.with_local_frame(8, |env| -> jni::errors::Result<i32> {
            // SAFETY: `buf` stays pinned and valid for the synchronous duration of `readAt`.
            let jbuf = unsafe { env.new_direct_byte_buffer(buf.as_mut_ptr(), len)? };
            let args = [
                JValue::Long(offset as jlong).as_jni(),
                JValue::Object(&jbuf).as_jni(),
                JValue::Int(len as jint).as_jni(),
            ];
            let ret = unsafe {
                env.call_method_unchecked(
                    self.source.as_obj(),
                    self.read_at_mid,
                    ReturnType::Primitive(Primitive::Int),
                    &args,
                )
            };
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
                return Ok(-1);
            }
            ret?.i()
        });
        if self.cancelled.load(Ordering::Acquire) {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled"));
        }
        match res {
            Ok(n) if n >= 0 => Ok((n as usize).min(len)),
            Ok(-2) => Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled")),
            Ok(_) => Err(std::io::Error::other("IPC media read failed")),
            Err(e) => Err(std::io::Error::other(format!("JNI readAt failed: {e}"))),
        }
    }

    fn cancel(&self) {
        if self.cancelled.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut env) = self.vm.attach_current_thread_as_daemon() {
            let _ = env.with_local_frame(4, |env| -> jni::errors::Result<()> {
                let _ = unsafe {
                    env.call_method_unchecked(
                        self.source.as_obj(),
                        self.cancel_mid,
                        ReturnType::Primitive(Primitive::Void),
                        &[],
                    )
                };
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                Ok(())
            });
        }
    }
}

impl Drop for JniByteSource {
    fn drop(&mut self) {
        self.cancel();
        if !self.released.swap(true, Ordering::AcqRel)
            && let Ok(mut env) = self.vm.attach_current_thread_as_daemon()
        {
            let _ = env.with_local_frame(4, |env| -> jni::errors::Result<()> {
                let _ = unsafe {
                    env.call_method_unchecked(
                        self.source.as_obj(),
                        self.release_mid,
                        ReturnType::Primitive(Primitive::Void),
                        &[],
                    )
                };
                if env.exception_check().unwrap_or(false) {
                    let _ = env.exception_clear();
                }
                Ok(())
            });
        }
    }
}

/// Opens `url` with explicit audio routing (`"auto"`, `"passthrough"`, `"bitperfect"`, `"stereo"`),
/// display frame-rate matching (`"seamless"`, `"exact"`, `"off"`), and optional 12-bit DV FEL mode.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_openWithOptions(
    mut env: JNIEnv,
    _class: JClass,
    url: JString,
    soundfont: JString,
    audio_mode: JString,
    frame_rate_mode: JString,
    prefer_fel_12bit: jboolean,
    is_bittorrent: jboolean,
) -> jlong {
    let url: String = match env.get_string(&url) {
        Ok(url) => url.into(),
        Err(err) => {
            let _ = env.throw_new("java/lang/IllegalArgumentException", err.to_string());
            return 0;
        }
    };
    let mut options = parse_player_options(
        &mut env,
        &soundfont,
        &audio_mode,
        &frame_rate_mode,
        prefer_fel_12bit,
    );
    if is_bittorrent != 0 {
        options.first_byte_timeouts = Some(player::source::FirstByteTimeouts::BITTORRENT);
    }
    let telemetry = Arc::new(PresentationTelemetry::new());
    let backend: Arc<dyn Backend> = Arc::new(ObservingBackend {
        inner: BACKEND.clone(),
        telemetry: Arc::clone(&telemetry),
    });
    let player = Player::open(&url, backend, CODECS.clone(), options, |_| {});
    Box::into_raw(Box::new(PlayerHandle { player, telemetry })) as jlong
}

/// Opens a custom host-supplied `ByteSourceCallback` directly without loopback HTTP.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_openWithSource(
    mut env: JNIEnv,
    _class: JClass,
    known_size: jlong,
    extension_hint: JString,
    soundfont: JString,
    audio_mode: JString,
    frame_rate_mode: JString,
    prefer_fel_12bit: jboolean,
    source: JObject,
) -> jlong {
    if source.is_null() {
        let _ = env.throw_new("java/lang/IllegalArgumentException", "ByteSourceCallback is null");
        return 0;
    }
    let vm = match env.get_java_vm() {
        Ok(vm) => vm,
        Err(err) => {
            let _ = env.throw_new("java/lang/IllegalStateException", err.to_string());
            return 0;
        }
    };
    let cls = match env.get_object_class(&source) {
        Ok(cls) => cls,
        Err(err) => {
            let _ = env.throw_new("java/lang/IllegalStateException", err.to_string());
            return 0;
        }
    };
    let read_at_mid = env.get_method_id(&cls, "readAt", "(JLjava/nio/ByteBuffer;I)I");
    let cancel_mid = env.get_method_id(&cls, "cancel", "()V");
    let release_mid = env.get_method_id(&cls, "release", "()V");
    let _ = env.delete_local_ref(cls);
    let read_at_mid = match read_at_mid {
        Ok(mid) => mid,
        Err(err) => {
            let _ = env.throw_new("java/lang/NoSuchMethodError", err.to_string());
            return 0;
        }
    };
    let cancel_mid = match cancel_mid {
        Ok(mid) => mid,
        Err(err) => {
            let _ = env.throw_new("java/lang/NoSuchMethodError", err.to_string());
            return 0;
        }
    };
    let release_mid = match release_mid {
        Ok(mid) => mid,
        Err(err) => {
            let _ = env.throw_new("java/lang/NoSuchMethodError", err.to_string());
            return 0;
        }
    };
    let global = match env.new_global_ref(&source) {
        Ok(g) => g,
        Err(err) => {
            let _ = env.throw_new("java/lang/OutOfMemoryError", err.to_string());
            return 0;
        }
    };
    let ext_hint = (!extension_hint.is_null())
        .then(|| env.get_string(&extension_hint).ok().map(String::from))
        .flatten()
        .filter(|s| !s.is_empty());
    let options = parse_player_options(&mut env, &soundfont, &audio_mode, &frame_rate_mode, prefer_fel_12bit);
    let byte_source = Arc::new(JniByteSource {
        vm,
        source: global,
        read_at_mid,
        cancel_mid,
        release_mid,
        known_size: (known_size >= 0).then_some(known_size as u64),
        ext_hint,
        cancelled: AtomicBool::new(false),
        released: AtomicBool::new(false),
    });
    let telemetry = Arc::new(PresentationTelemetry::new());
    let backend: Arc<dyn Backend> = Arc::new(ObservingBackend {
        inner: BACKEND.clone(),
        telemetry: Arc::clone(&telemetry),
    });
    let player = Player::open_source(byte_source, backend, CODECS.clone(), options, |_| {});
    Box::into_raw(Box::new(PlayerHandle { player, telemetry })) as jlong
}

/// Stops playback and frees the handle. Joining the pipeline can take a moment,
/// so it happens off the caller's thread.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_close(_env: JNIEnv, _class: JClass, handle: jlong) {
    if handle == 0 {
        return;
    }
    // SAFETY: see `player_handle`; this is the handle's last use.
    let handle_box = unsafe { Box::from_raw(handle as *mut PlayerHandle) };
    std::thread::spawn(move || drop(handle_box));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_play(_env: JNIEnv, _class: JClass, handle: jlong) {
    player(handle).play();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_pause(_env: JNIEnv, _class: JClass, handle: jlong) {
    player(handle).pause();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_seek(_env: JNIEnv, _class: JClass, handle: jlong, ms: jlong) {
    let h = player_handle(handle);
    h.telemetry.bump_requested_seek_gen();
    h.player.seek(Duration::from_millis(ms.max(0) as u64));
}

/// `stream` < 0 means no audio.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_selectAudio(_env: JNIEnv, _class: JClass, handle: jlong, stream: jint) {
    player(handle).select_audio(u32::try_from(stream).ok());
}

/// `stream` < 0 turns subtitles off.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_selectSubtitle(_env: JNIEnv, _class: JClass, handle: jlong, stream: jint) {
    player(handle).select_subtitle(u32::try_from(stream).ok());
}

/// The worklet serving the stream suspends with the app; so does the player.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_suspend(_env: JNIEnv, _class: JClass, handle: jlong) {
    player(handle).suspend();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_resume(_env: JNIEnv, _class: JClass, handle: jlong) {
    player(handle).resume();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_resumePaused(_env: JNIEnv, _class: JClass, handle: jlong) {
    player(handle).resume_paused();
}

/// Drains video packets paced to the clock without requiring a video surface,
/// letting audio continue uninterrupted with zero buffering across screen lock.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_setBackgroundAudio(
    _env: JNIEnv,
    _class: JClass,
    handle: jlong,
    enabled: jboolean,
) {
    player(handle).set_background_audio(enabled != 0);
}

/// The player's state as JSON (see PlayerState.kt).
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_state(env: JNIEnv, _class: JClass, handle: jlong) -> jstring {
    let h = player_handle(handle);
    let text = state_json(&h.player.state(), &h.telemetry);
    env.new_string(text).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

fn state_json(st: &State, telemetry: &PresentationTelemetry) -> String {
    let tracks: Vec<_> = st.tracks.iter().map(|t| json!({
        "stream": t.stream,
        "kind": match t.kind { TrackKind::Audio => "audio", TrackKind::Video => "video", TrackKind::Subtitle => "subtitle" },
        "codec": t.codec,
        "language": t.language,
        "title": t.title,
        "default": t.default,
    })).collect();
    let chapters: Vec<_> = st
        .chapters
        .iter()
        .enumerate()
        .map(|(i, c)| {
            json!({
                "title": c.title.clone().unwrap_or_else(|| format!("Chapter {}", i + 1)),
                "startMs": c.start.as_millis() as u64,
                "endMs": c.end.map(|e| e.as_millis() as u64),
            })
        })
        .collect();
    json!({
        "positionMs": st.position.as_millis() as u64,
        "durationMs": st.duration.map(|d| d.as_millis() as u64),
        "playing": st.playing,
        "buffering": st.buffering,
        "ended": st.ended,
        "error": st.error,
        "tracks": tracks,
        "chapters": chapters,
        "audio": st.audio,
        "subtitle": st.subtitle,
        "videoWidth": st.video_size.map(|(w, _)| w),
        "videoHeight": st.video_size.map(|(_, h)| h),
        "videoPixelAspect": st.video_pixel_aspect.map(|(h, v)| [h, v]),
        "videoFps": st.video_fps,
        "videoDecoder": st.video_decoder,
        "videoDynamicRange": st.video_dynamic_range,
        "videoBitDepth": st.video_bit_depth,
        "videoChroma": st.video_chroma,
        "audioOutput": st.audio_output,
        "droppedFrames": st.dropped_frames,
        "presentedFrames": telemetry.presented_frames.load(Ordering::Acquire),
        "presentedSeekGeneration": telemetry.presented_seek_gen.load(Ordering::Acquire),
        "requestedSeekGeneration": telemetry.requested_seek_gen.load(Ordering::Acquire),
        "lastPresentedPtsMs": match telemetry.last_presented_pts_ms.load(Ordering::Acquire) {
            u64::MAX => serde_json::Value::Null,
            pts => json!(pts),
        },
    })
    .to_string()
}

// ---- Surfaces ----
//
// The activity keeps two SurfaceViews (video, subtitles above it) and hands
// their surfaces here as they come and go. Surface import and the last native
// release happen on the player's bounded owner, never inside SurfaceHolder
// callbacks; only source admission happens in these calls.

// JNI handles are never reused. Keep at most the registry's sixteen admitted
// bindings, including those whose native retirement has not yet completed.
struct Registration {
    id: jlong,
    role: usize,
    binding: Arc<SurfaceBinding>,
    retirement: Option<SurfaceRetirement>,
    caller_released: bool,
    bind_error: Option<String>,
}

struct Surfaces {
    entries: [Option<Registration>; 16],
    current: [Option<jlong>; 2],
}

static SURFACES: LazyLock<Mutex<Surfaces>> = LazyLock::new(|| Mutex::new(Surfaces {
    entries: std::array::from_fn(|_| None),
    current: [None; 2],
}));
static NEXT_SURFACE: AtomicI64 = AtomicI64::new(1);

fn retirement_status(entry: &Registration) -> jint {
    let Some(retirement) = &entry.retirement else { return 0 };
    // The activity owns one coalesced polling callback; this observation must
    // not claim success merely because retirement was requested.
    match retirement.poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(_)) => 1,
        Poll::Ready(Err(_)) => 2,
        Poll::Pending => 0,
    }
}

impl Surfaces {
    fn retire(&mut self, id: jlong) -> Result<(), String> {
        let entry = self.entries.iter_mut().flatten().find(|entry| entry.id == id)
            .ok_or_else(|| "Unknown player Surface registration".to_owned())?;
        if self.current[entry.role] == Some(id) {
            // A delayed callback for an old binding must not clear its successor.
            self.current[entry.role] = None;
            if entry.role == 0 {
                BACKEND.clear_video_surface();
            } else {
                BACKEND.clear_subtitle_surface();
            }
        }
        if entry.retirement.is_none() {
            entry.retirement = Some(entry.binding.retire());
        }
        Ok(())
    }

    fn observe(&mut self, id: jlong, abandon: bool) -> Result<jint, String> {
        let entry = self.entries.iter_mut().flatten().find(|entry| entry.id == id)
            .ok_or_else(|| "Unknown player Surface registration".to_owned())?;
        let status = retirement_status(entry);
        entry.caller_released |= abandon || status == 1;
        Ok(status)
    }

    fn prune_retired(&mut self) {
        for entry in &mut self.entries {
            if entry.as_ref().is_some_and(|entry| entry.caller_released && retirement_status(entry) == 1) {
                *entry = None;
            }
        }
    }
}

/// Admits a surface for `role` (1 video, 2 subtitles) and returns its registration id.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_registerSurface(
    mut env: JNIEnv, _class: JClass, surface: JObject, role: jint,
) -> jlong {
    let result = (|| -> Result<jlong, String> {
        let role = match role {
            1 => 0,
            2 => 1,
            _ => return Err("Unknown player Surface role".into()),
        };
        let mut surfaces = SURFACES.lock().map_err(|_| "Player Surface state is unavailable")?;
        surfaces.prune_retired();
        let reservation = SurfaceRegistry::global().reserve_java(&mut env, &surface)
            .map_err(|error| format!("Cannot admit player Surface: {error:?}"))?;
        // Reserve app-side bookkeeping before committing native ownership.
        let slot = surfaces.entries.iter().position(Option::is_none)
            .ok_or_else(|| "Player Surface retirement capacity is occupied".to_owned())?;
        let id = NEXT_SURFACE.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| "Player Surface registration identifiers exhausted")?;
        let previous_slot = surfaces.current[role].map(|previous| {
            surfaces.entries.iter().position(|entry| entry.as_ref().is_some_and(|entry| entry.id == previous))
                .ok_or_else(|| "Current player Surface registration is missing".to_owned())
        }).transpose()?;
        let binding = reservation.commit();
        if let Some(existing) = surfaces.entries.iter().flatten()
            .find(|entry| entry.binding.id() == binding.id())
        {
            if existing.role != role || existing.retirement.is_some() {
                return Err("Player Surface is already assigned or retiring".into());
            }
            return Ok(existing.id);
        }
        surfaces.entries[slot] = Some(Registration {
            id, role, binding: Arc::clone(&binding), retirement: None, caller_released: false, bind_error: None,
        });
        let bound = if role == 0 {
            BACKEND.set_video_surface(binding).map(|_| ())
        } else {
            BACKEND.set_subtitle_surface(binding)
        };
        if let Err(error) = bound {
            // A committed binding must reach Kotlin even when binding fails:
            // its view remains gated by this registration's cleanup receipt.
            let entry = surfaces.entries[slot].as_mut().unwrap();
            entry.bind_error = Some(format!("Cannot bind player Surface: {error:?}"));
            entry.retirement = Some(entry.binding.retire());
            return Ok(id);
        }
        surfaces.current[role] = Some(id);
        if let Some(previous_slot) = previous_slot {
            let entry = surfaces.entries[previous_slot].as_mut().unwrap();
            if entry.retirement.is_none() {
                entry.retirement = Some(entry.binding.retire());
            }
        }
        Ok(id)
    })();
    match result {
        Ok(id) => id,
        Err(error) => {
            let _ = env.throw_new("java/lang/IllegalStateException", error);
            0
        }
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_surfaceRegistrationError(
    mut env: JNIEnv, _class: JClass, id: jlong,
) -> jstring {
    let result = (|| -> Result<jstring, String> {
        let surfaces = SURFACES.lock().map_err(|_| "Player Surface state is unavailable")?;
        let entry = surfaces.entries.iter().flatten().find(|entry| entry.id == id)
            .ok_or_else(|| "Unknown player Surface registration".to_owned())?;
        match &entry.bind_error {
            Some(error) => env.new_string(error).map(|value| value.into_raw()).map_err(|error| error.to_string()),
            None => Ok(std::ptr::null_mut()),
        }
    })();
    match result {
        Ok(error) => error,
        Err(error) => {
            let _ = env.throw_new("java/lang/IllegalStateException", error);
            std::ptr::null_mut()
        }
    }
}

/// Starts retiring a registration; 0 pending, 1 retired, 2 failed.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_retireSurface(
    mut env: JNIEnv, _class: JClass, id: jlong, keep_receipt: jboolean,
) -> jint {
    let result = SURFACES.lock().map_err(|_| "Player Surface state is unavailable".to_owned())
        .and_then(|mut surfaces| {
            surfaces.retire(id)?;
            surfaces.observe(id, keep_receipt == 0)
        });
    surface_result(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_surfaceRetirementStatus(
    mut env: JNIEnv, _class: JClass, id: jlong,
) -> jint {
    let result = SURFACES.lock().map_err(|_| "Player Surface state is unavailable".to_owned())
        .and_then(|mut surfaces| surfaces.observe(id, false));
    surface_result(&mut env, result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_peartube_app_player_NativePlayer_setDisplayVsync(
    _env: JNIEnv, _class: JClass, hw_vsync_ns: jlong, period_ns: jlong,
) {
    if period_ns > 0 {
        BACKEND.set_display_vsync(hw_vsync_ns, period_ns);
    } else {
        BACKEND.clear_display_vsync();
    }
}

fn surface_result(env: &mut JNIEnv, result: Result<jint, String>) -> jint {
    match result {
        Ok(status) => status,
        Err(error) => {
            let _ = env.throw_new("java/lang/IllegalStateException", error);
            2
        }
    }
}
