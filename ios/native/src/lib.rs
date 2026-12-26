use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_void};
use std::io;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use oxideav_core::RuntimeContext;
use player::{AppleBackend, ByteSource, Player, PlayerOptions, TrackKind};
use serde_json::json;

type SourceReadFn = unsafe extern "C" fn(*mut c_void, u64, *mut u8, usize) -> i64;
type SourceCancelFn = unsafe extern "C" fn(*mut c_void);
type SourceReleaseFn = unsafe extern "C" fn(*mut c_void);

struct CByteSource {
    ctx: usize,
    size: Option<u64>,
    ext_hint: Option<String>,
    read_fn: SourceReadFn,
    cancel_fn: Option<SourceCancelFn>,
    release_fn: Option<SourceReleaseFn>,
    cancelled: AtomicBool,
}

impl ByteSource for CByteSource {
    fn size(&self) -> Option<u64> {
        self.size
    }

    fn read_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.cancelled.load(Ordering::Acquire) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "source cancelled"));
        }
        let n = unsafe { (self.read_fn)(self.ctx as *mut c_void, offset, buf.as_mut_ptr(), buf.len()) };
        if n < 0 {
            if self.cancelled.load(Ordering::Acquire) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "source cancelled"));
            }
            return Err(io::Error::other("host ByteSource read failed"));
        }
        Ok((n as usize).min(buf.len()))
    }

    fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::AcqRel)
            && let Some(cancel_fn) = self.cancel_fn
        {
            unsafe { cancel_fn(self.ctx as *mut c_void) };
        }
    }

    fn extension_hint(&self) -> Option<&str> {
        self.ext_hint.as_deref()
    }
}

impl Drop for CByteSource {
    fn drop(&mut self) {
        self.cancel();
        if let Some(release_fn) = self.release_fn {
            unsafe { release_fn(self.ctx as *mut c_void) };
        }
    }
}

static CODECS: LazyLock<Arc<RuntimeContext>> = LazyLock::new(|| Arc::new(codecs::context()));
thread_local! { static ERROR: RefCell<String> = const { RefCell::new(String::new()) }; }

pub struct PearTubePlayer {
    backend: Arc<AppleBackend>,
    player: Option<Player>,
}

fn fail(message: impl ToString) { ERROR.with(|error| *error.borrow_mut() = message.to_string()); }
fn guarded<T>(fallback: T, body: impl FnOnce() -> Result<T, String>) -> T {
    match catch_unwind(AssertUnwindSafe(body)) {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => { fail(error); fallback }
        Err(_) => { fail("The native player panicked"); fallback }
    }
}
fn main_thread() -> Result<(), String> {
    if unsafe { libc::pthread_main_np() } != 0 { Ok(()) }
    else { Err("Player bridge calls must run on the main thread".into()) }
}
unsafe fn handle<'a>(ptr: *mut PearTubePlayer) -> Result<&'a mut PearTubePlayer, String> {
    main_thread()?;
    unsafe { ptr.as_mut() }.ok_or_else(|| "No native player".into())
}
unsafe fn text(ptr: *const c_char) -> Result<String, String> {
    if ptr.is_null() { return Err("Missing string".into()); }
    unsafe { CStr::from_ptr(ptr) }.to_str().map(str::to_owned).map_err(|e| e.to_string())
}
fn string(value: String) -> Result<*mut c_char, String> {
    CString::new(value).map(CString::into_raw).map_err(|e| e.to_string())
}
fn command(ptr: *mut PearTubePlayer, body: impl FnOnce(&Player)) -> i32 {
    guarded(-1, || {
        let h = unsafe { handle(ptr)? };
        let player = h.player.as_ref().ok_or("Playback has not opened")?;
        body(player);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_create(view: *mut c_void) -> *mut PearTubePlayer {
    guarded(std::ptr::null_mut(), || {
        main_thread()?;
        if view.is_null() { return Err("A live UIView is required".into()); }
        let backend = AppleBackend::new();
        unsafe { backend.attach(view); }
        Ok(Box::into_raw(Box::new(PearTubePlayer { backend, player: None })))
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_open(ptr: *mut PearTubePlayer, url: *const c_char, sf2: *const c_char) -> i32 {
    guarded(-1, || {
        let h = unsafe { handle(ptr)? };
        if h.player.is_some() { return Err("Create a new backend before changing media".into()); }
        let url = unsafe { text(url)? };
        let soundfont = if sf2.is_null() { None } else { Some(PathBuf::from(unsafe { text(sf2)? })) };
        h.player = Some(Player::open(&url, h.backend.clone(), CODECS.clone(), PlayerOptions { soundfont, ..Default::default() }, |_| {}));
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_open_source(
    ptr: *mut PearTubePlayer,
    known_size: i64,
    extension_hint: *const c_char,
    sf2: *const c_char,
    source_ctx: *mut c_void,
    read_at: Option<SourceReadFn>,
    cancel: Option<SourceCancelFn>,
    release: Option<SourceReleaseFn>,
) -> i32 {
    struct ReleaseGuard(usize, Option<SourceReleaseFn>);
    impl ReleaseGuard {
        fn disarm(&mut self) { self.1 = None; }
    }
    impl Drop for ReleaseGuard {
        fn drop(&mut self) {
            if let Some(release_fn) = self.1.take() {
                unsafe { release_fn(self.0 as *mut c_void) };
            }
        }
    }
    let mut guard_ctx = ReleaseGuard(source_ctx as usize, release);
    guarded(-1, || {
        let h = unsafe { handle(ptr)? };
        if h.player.is_some() { return Err("Create a new backend before changing media".into()); }
        let read_fn = read_at.ok_or_else(|| "Missing ByteSource read callback".to_owned())?;
        let ext_hint = if extension_hint.is_null() {
            None
        } else {
            Some(unsafe { text(extension_hint)? }).filter(|s| !s.is_empty())
        };
        let soundfont = if sf2.is_null() { None } else { Some(PathBuf::from(unsafe { text(sf2)? })) };
        guard_ctx.disarm();
        let source: Arc<dyn ByteSource> = Arc::new(CByteSource {
            ctx: source_ctx as usize,
            size: (known_size >= 0).then_some(known_size as u64),
            ext_hint,
            read_fn,
            cancel_fn: cancel,
            release_fn: release,
            cancelled: AtomicBool::new(false),
        });
        h.player = Some(Player::open_source(
            source,
            h.backend.clone(),
            CODECS.clone(),
            PlayerOptions { soundfont, ..Default::default() },
            |_| {},
        ));
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_frame(ptr: *mut PearTubePlayer, width: f64, height: f64) -> i32 {
    guarded(-1, || {
        let h = unsafe { handle(ptr)? };
        if !width.is_finite() || !height.is_finite() || width < 0.0 || height < 0.0 { return Err("Invalid player bounds".into()); }
        h.backend.set_frame([0.0, 0.0, width, height]);
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_play(p: *mut PearTubePlayer) -> i32 { command(p, Player::play) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_pause(p: *mut PearTubePlayer) -> i32 { command(p, Player::pause) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_seek(p: *mut PearTubePlayer, ms: i64) -> i32 { command(p, |p| p.seek(Duration::from_millis(ms.max(0) as u64))) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_select_audio(p: *mut PearTubePlayer, stream: i32) -> i32 { command(p, |p| p.select_audio(u32::try_from(stream).ok())) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_select_subtitle(p: *mut PearTubePlayer, stream: i32) -> i32 { command(p, |p| p.select_subtitle(u32::try_from(stream).ok())) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_suspend(p: *mut PearTubePlayer) -> i32 { command(p, Player::suspend) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_resume(p: *mut PearTubePlayer) -> i32 { command(p, Player::resume) }
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_state(ptr: *mut PearTubePlayer) -> *mut c_char {
    guarded(std::ptr::null_mut(), || {
        let h = unsafe { handle(ptr)? };
        let st = h.player.as_ref().ok_or("Playback has not opened")?.state();
        let tracks: Vec<_> = st.tracks.iter().map(|t| json!({
            "stream": t.stream, "kind": match t.kind { TrackKind::Audio => "audio", TrackKind::Video => "video", TrackKind::Subtitle => "subtitle" },
            "codec": t.codec, "language": t.language, "title": t.title, "default": t.default,
        })).collect();
        let chapters: Vec<_> = st.chapters.iter().enumerate().map(|(i, c)| json!({
            "title": c.title.clone().unwrap_or_else(|| format!("Chapter {}", i + 1)),
            "startMs": c.start.as_millis() as u64,
            "endMs": c.end.map(|e| e.as_millis() as u64),
        })).collect();
        string(json!({
            "positionMs": st.position.as_millis() as u64, "durationMs": st.duration.map(|d| d.as_millis() as u64),
            "playing": st.playing, "buffering": st.buffering, "ended": st.ended, "error": st.error,
            "tracks": tracks, "chapters": chapters, "audio": st.audio, "subtitle": st.subtitle,
            "videoWidth": st.video_size.map(|s| s.0), "videoHeight": st.video_size.map(|s| s.1),
            "videoDecoder": st.video_decoder, "droppedFrames": st.dropped_frames,
        }).to_string())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_last_error() -> *mut c_char {
    guarded(std::ptr::null_mut(), || ERROR.with(|error| string(error.borrow().clone())))
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_string_free(ptr: *mut c_char) {
    let _ = guarded((), || { if !ptr.is_null() { drop(unsafe { CString::from_raw(ptr) }); } Ok(()) });
}
#[unsafe(no_mangle)]
pub extern "C" fn peartube_player_destroy(ptr: *mut PearTubePlayer) {
    guarded((), || {
        if ptr.is_null() { return Ok(()); }
        main_thread()?;
        let h = unsafe { Box::from_raw(ptr) };
        // Detach while UIKit is still retained. Joining the pipelines must never
        // block main: the pipeline may itself be waiting for a main-queue job.
        let detached = catch_unwind(AssertUnwindSafe(|| h.backend.detach()));
        let owned = Box::into_raw(h) as usize;
        // Keep the allocation owned even if OS thread creation fails: leaking
        // one failed retirement is safer than joining a Player on UIKit's thread.
        std::thread::Builder::new().name("peartube-player-retire".into()).spawn(move || {
            let _ = catch_unwind(AssertUnwindSafe(|| drop(unsafe { Box::from_raw(owned as *mut PearTubePlayer) })));
        }).map_err(|error| format!("Cannot retire player off-main: {error}"))?;
        detached.map_err(|_| "The player could not detach".to_string())?;
        Ok(())
    });
}
