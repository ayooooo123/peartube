//! Direct `bare-rpc` / HRPC `ByteSource` and download streamer for `peartube-media`.
//!
//! Replaces loopback `http://127.0.0.1:<ephemeral_port>/?key=...&blob=...` playback
//! with logical P2P entry keys opened over `Worker` HRPC (`mediaOpen` / `mediaRead`
//! / `mediaClose`), making stale-port `os error 61` failures impossible across
//! restarts, node reopens, and persisted music queue restores.

#![forbid(unsafe_code)]

use std::io::{self, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

use bytes::Bytes;
use parking_lot::Mutex;
use player::backend::Backend;
use player::{ByteSource, Event, Player, PlayerOptions};

use crate::ipc_schema::peartube_ipc::{MediaOpenReq, MediaReadReq};
use crate::playback::CODECS;
use crate::worker::{Entry, worker};

/// Returns `true` when `entry` is a P2P library/channel/watch blob that should
/// stream directly over HRPC `MediaSession` instead of HTTP.
pub fn is_p2p_entry(entry: &Entry) -> bool {
    let key = entry.key.trim();
    if key.is_empty()
        || key.starts_with("discover-")
        || key.starts_with("external:")
        || key.starts_with("http://")
        || key.starts_with("https://")
    {
        return false;
    }
    let url = entry.stream_url.trim();
    if url.is_empty() || url.starts_with("/v1/blob") {
        return true;
    }
    if url.contains("/v1/discover/") || url.contains("/v1/external/") {
        return false;
    }
    if url.starts_with("https://") {
        return false;
    }
    if url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:") {
        return true;
    }
    !url.starts_with("http://")
}

fn infer_extension_from_title(title: &str) -> Option<String> {
    let trimmed = title.trim();
    let (_, ext) = trimmed.rsplit_once('.')?;
    let lower = ext.to_ascii_lowercase();
    let known = matches!(
        lower.as_str(),
        "mkv"
            | "webm"
            | "mp4"
            | "m4v"
            | "m4a"
            | "mov"
            | "avi"
            | "wav"
            | "ogg"
            | "opus"
            | "flac"
            | "mp3"
            | "aac"
            | "flv"
            | "wmv"
            | "mpg"
            | "mpeg"
            | "ts"
            | "m2ts"
    );
    known.then_some(lower)
}

/// `peartube-media` `ByteSource` backed by a worker HRPC `MediaSession`.
///
/// Opens the session lazily on the first `read_at` call inside
/// `peartube-media`'s background `"peartube-source-readahead"` thread so
/// `Player::open_source` never blocks the GPUI main thread.
pub struct IpcByteSource {
    open_req: MediaOpenReq,
    size: AtomicI64,
    ext_hint: Option<String>,
    handle: Mutex<Option<u64>>,
    cancelled: Arc<AtomicBool>,
    cancel_notify: Arc<tokio::sync::Notify>,
}

impl IpcByteSource {
    pub fn from_entry(entry: &Entry) -> Self {
        let initial_size = if entry.size > 0 {
            i64::try_from(entry.size).unwrap_or(-1)
        } else {
            -1
        };
        Self {
            open_req: MediaOpenReq {
                kind: "p2p".into(),
                key: entry.key.clone(),
                blobs: String::new(),
                blob_spec: Bytes::new(),
                purpose: "play".into(),
            },
            size: AtomicI64::new(initial_size),
            ext_hint: infer_extension_from_title(&entry.title),
            handle: Mutex::new(None),
            cancelled: Arc::new(AtomicBool::new(false)),
            cancel_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    fn ensure_open(&self) -> io::Result<u64> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "source cancelled",
            ));
        }
        let mut guard = self.handle.lock();
        if let Some(h) = *guard {
            return Ok(h);
        }
        let w = worker().map_err(|e| io::Error::other(format!("worker unavailable: {e}")))?;
        let opened = w
            .media_open_blocking(self.open_req.clone())
            .map_err(|e| io::Error::other(format!("IPC mediaOpen failed: {e}")))?;
        if opened.size >= 0 {
            self.size.store(opened.size, Ordering::Release);
        }
        *guard = Some(opened.handle);
        Ok(opened.handle)
    }
}

impl Drop for IpcByteSource {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancel_notify.notify_waiters();
        if let Some(h) = self.handle.lock().take()
            && let Ok(w) = worker()
        {
            w.media_close_async(h);
        }
    }
}

impl ByteSource for IpcByteSource {
    fn size(&self) -> Option<u64> {
        let raw = self.size.load(Ordering::Acquire);
        (raw >= 0).then_some(raw as u64)
    }

    fn read_at(&self, offset: u64, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.cancelled.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "source cancelled",
            ));
        }
        let handle = self.ensure_open()?;
        let w = worker().map_err(|e| io::Error::other(format!("worker unavailable: {e}")))?;
        let mut written = 0usize;
        let max_len = buf.len();
        let res = w.media_read_stream_blocking(
            MediaReadReq {
                handle,
                offset,
                length: max_len as u64,
            },
            &self.cancelled,
            &self.cancel_notify,
            |chunk| {
                let take = chunk.len().min(max_len - written);
                if take > 0 {
                    buf[written..written + take].copy_from_slice(&chunk[..take]);
                    written += take;
                }
                Ok(written < max_len)
            },
        );
        match res {
            Ok(()) => Ok(written),
            Err(msg) if self.cancelled.load(Ordering::Acquire) || msg == "cancelled" => Err(
                io::Error::new(io::ErrorKind::Interrupted, "source cancelled"),
            ),
            Err(msg) => Err(io::Error::other(format!("IPC mediaRead failed: {msg}"))),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancel_notify.notify_waiters();
    }

    fn extension_hint(&self) -> Option<&str> {
        self.ext_hint.as_deref()
    }
}

/// Opens a `peartube-media` `Player` for `entry`, routing P2P entries directly
/// through HRPC `IpcByteSource` and non-P2P HTTP/HTTPS streams through `Player::open`.
pub fn open_player_for_entry(
    entry: &Entry,
    backend: Arc<dyn Backend>,
    options: PlayerOptions,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> Player {
    if is_p2p_entry(entry) {
        let source: Arc<dyn ByteSource> = Arc::new(IpcByteSource::from_entry(entry));
        Player::open_source(source, backend, CODECS.clone(), options, on_event)
    } else {
        Player::open(
            &entry.stream_url,
            backend,
            CODECS.clone(),
            options,
            on_event,
        )
    }
}

/// Reads a small byte range from a P2P entry via HRPC (e.g. for embedded cover art).
pub fn read_p2p_range(entry_key: &str, offset: u64, length: u64) -> Option<Vec<u8>> {
    if entry_key.trim().is_empty() || length == 0 {
        return None;
    }
    let w = worker().ok()?;
    let opened = w
        .media_open_blocking(MediaOpenReq {
            kind: "p2p".into(),
            key: entry_key.to_owned(),
            blobs: String::new(),
            blob_spec: Bytes::new(),
            purpose: "probe".into(),
        })
        .ok()?;
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_notify = Arc::new(tokio::sync::Notify::new());
    let mut out = Vec::with_capacity((length as usize).min(2 * 1024 * 1024));
    let res = w.media_read_stream_blocking(
        MediaReadReq {
            handle: opened.handle,
            offset,
            length,
        },
        &cancel_flag,
        &cancel_notify,
        |chunk| {
            out.extend_from_slice(chunk);
            Ok(out.len() < length as usize)
        },
    );
    w.media_close_async(opened.handle);
    res.ok().map(|()| out)
}

fn downloads_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not set".to_owned())?;
    let dir = PathBuf::from(home).join("Downloads");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create Downloads folder: {e}"))?;
    Ok(dir)
}

fn unique_download_path(dir: &std::path::Path, filename: &str) -> PathBuf {
    let clean = filename.trim();
    let name = if clean.is_empty() { "media.mkv" } else { clean };
    // Treat any final file and any in-flight `.part`/`.part-*` sibling as occupied so two
    // overlapping attempts never share a destination (#4).
    let occupied: std::collections::HashSet<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| e.file_name().to_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let is_taken = |n: &str| {
        occupied.contains(n)
            || occupied
                .iter()
                .any(|e| e.starts_with(&format!("{n}.part")))
    };
    let first = dir.join(name);
    if !is_taken(name) {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
        _ => (name, None),
    };
    for n in 2..10_000 {
        let candidate = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        if !is_taken(&candidate) {
            return dir.join(candidate);
        }
    }
    first
}

fn remove_partial_download(path: &std::path::Path) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("media_source: failed to remove partial download {}: {e}", path.display());
    }
}

/// Streams a P2P entry directly over HRPC `mediaOpen` + `mediaRead` into `~/Downloads/`.
pub fn download_p2p_entry(
    entry: &Entry,
    downloaded: &Arc<AtomicU64>,
    cancel: &Arc<AtomicBool>,
    attempt: u64,
    cancel_notify: &Arc<tokio::sync::Notify>,
) -> Result<PathBuf, String> {
    let w = worker()?;
    let opened = w.media_open_blocking(MediaOpenReq {
        kind: "p2p".into(),
        key: entry.key.clone(),
        blobs: String::new(),
        blob_spec: Bytes::new(),
        purpose: "download".into(),
    })?;
    let dir = downloads_dir()?;
    let filename = if opened.suggested_filename.is_empty() {
        format!("{}.mkv", entry.title.trim())
    } else {
        opened.suggested_filename.clone()
    };
    let final_path = unique_download_path(&dir, &filename);
    // Attempt-exclusive partial path: `{name}.part-{attempt}`. Never shared with a concurrent or
    // retried attempt, so a cancel can only ever remove its own partial (#4).
    let file_name = final_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("media.mkv");
    let part_path = dir.join(format!("{file_name}.part-{attempt}"));

    let mut file = std::fs::File::create(&part_path)
        .map_err(|e| format!("Cannot create {}: {e}", part_path.display()))?;
    let mut written = 0u64;
    let res = w.media_read_stream_blocking(
        MediaReadReq {
            handle: opened.handle,
            offset: 0,
            length: if opened.size > 0 {
                opened.size as u64
            } else {
                0
            },
        },
        cancel,
        cancel_notify,
        |chunk| {
            if cancel.load(Ordering::Acquire) {
                return Err("cancelled".into());
            }
            file.write_all(chunk)
                .map_err(|e| format!("Write download failed: {e}"))?;
            written = written.saturating_add(chunk.len() as u64);
            downloaded.store(written, Ordering::Relaxed);
            Ok(true)
        },
    );
    w.media_close_async(opened.handle);
    drop(file);

    if let Err(err) = res {
        remove_partial_download(&part_path);
        return Err(err);
    }
    // Cancel that lands after the final read but before the rename must not publish a file (#4).
    if cancel.load(Ordering::Acquire) {
        remove_partial_download(&part_path);
        return Err("cancelled".into());
    }
    // JS audit #11: verify length/completion before committing the final path.
    if let Err(err) = verify_p2p_download_size(opened.size, written) {
        remove_partial_download(&part_path);
        return Err(err);
    }
    std::fs::rename(&part_path, &final_path).map_err(|e| {
        remove_partial_download(&part_path);
        format!("Cannot save download {}: {e}", final_path.display())
    })?;
    Ok(final_path)
}

/// Verifies a completed P2P byte count against the opened size before committing the final path.
/// A known size requires an exact byte count (early EOF and overlong both fail); an unknown size
/// (`<= 0`; the core uses `-1`) has no trustworthy completion signal and fails closed.
fn verify_p2p_download_size(known_size: i64, written: u64) -> Result<(), String> {
    if known_size > 0 {
        if written != known_size as u64 {
            return Err(format!("Truncated P2P download: wrote {written} of {known_size}"));
        }
        Ok(())
    } else {
        Err("Unknown-size P2P download has no trustworthy completion signal".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_p2p_download_size_requires_exact_length_and_rejects_unknown() {
        // Exact length is the only success case.
        assert!(verify_p2p_download_size(100, 100).is_ok());
        // Early EOF and overlong both fail with a length error.
        assert!(verify_p2p_download_size(100, 99).is_err());
        assert!(verify_p2p_download_size(100, 101).is_err());
        // Unknown size (core uses -1) and zero have no trustworthy completion signal.
        assert!(verify_p2p_download_size(-1, 500).is_err());
        assert!(verify_p2p_download_size(0, 0).is_err());
        assert!(verify_p2p_download_size(0, 1234).is_err());
    }

    #[test]
    fn unique_download_path_avoids_in_flight_part_siblings() {
        let dir = std::env::temp_dir().join(format!("pt-dl-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // A completed file occupies its name.
        std::fs::write(dir.join("Movie.mkv"), b"x").unwrap();
        // An in-flight partial for "Other.mkv" must also reserve that name.
        std::fs::write(dir.join("Other.mkv.part-1"), b"y").unwrap();

        let p1 = unique_download_path(&dir, "Movie.mkv");
        assert_ne!(p1, dir.join("Movie.mkv"), "existing final file must be avoided");

        let p2 = unique_download_path(&dir, "Other.mkv");
        assert_ne!(
            p2,
            dir.join("Other.mkv"),
            "an in-flight .part-1 sibling must reserve the destination name"
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn p2p_detection_handles_stale_loopback_and_external_urls() {
        let stale_music = Entry {
            key: "channel:aa/album:123:s01e05".into(),
            title: "X".into(),
            stream_url: "http://127.0.0.1:49343/?key=inm&blob=yd6".into(),
            ..Entry::default()
        };
        assert!(is_p2p_entry(&stale_music));

        let empty_url = Entry {
            key: "imdb:tt0133093".into(),
            title: "The Matrix.mkv".into(),
            stream_url: String::new(),
            ..Entry::default()
        };
        assert!(is_p2p_entry(&empty_url));

        let discover = Entry {
            key: "discover-song:abc".into(),
            title: "Clip".into(),
            stream_url: "http://127.0.0.1:8174/v1/discover/stream/tok".into(),
            ..Entry::default()
        };
        assert!(!is_p2p_entry(&discover));

        let https = Entry {
            key: "ext-1".into(),
            title: "Remote".into(),
            stream_url: "https://cdn.example.com/file.mp4".into(),
            ..Entry::default()
        };
        assert!(!is_p2p_entry(&https));
    }
}
