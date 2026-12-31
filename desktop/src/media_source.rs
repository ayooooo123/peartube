//! Direct `bare-rpc` / HRPC `ByteSource` and download streamer for `peartube-media`.
//!
//! Replaces loopback `http://127.0.0.1:<ephemeral_port>/?key=...&blob=...` playback
//! with logical P2P entry keys opened over `Worker` HRPC (`mediaOpen` / `mediaRead`
//! / `mediaClose`), making stale-port `os error 61` failures impossible across
//! restarts, node reopens, and persisted music queue restores.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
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

#[derive(Debug, PartialEq, Eq)]
pub enum DownloadSource {
    P2p,
    Http(String),
}

pub fn download_source(entry: &Entry) -> Option<DownloadSource> {
    // The worklet opens library blobs by key, even without a local HTTP server.
    if is_p2p_entry(entry) {
        return Some(DownloadSource::P2p);
    }
    let url = entry
        .download_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .unwrap_or_else(|| entry.stream_url.trim());
    (!url.is_empty()).then(|| DownloadSource::Http(url.to_owned()))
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

/// Where the player reads an entry from.
#[derive(Debug, PartialEq, Eq)]
pub enum PlaySource<'a> {
    /// The engine opens the entry by its key. It has no stream URL.
    Ipc,
    Url(&'a str),
}

pub fn play_source(entry: &Entry) -> PlaySource<'_> {
    if is_p2p_entry(entry) { PlaySource::Ipc } else { PlaySource::Url(&entry.stream_url) }
}

/// Opens a `peartube-media` `Player` for `entry`, routing P2P entries directly
/// through HRPC `IpcByteSource` and non-P2P HTTP/HTTPS streams through `Player::open`.
pub fn open_player_for_entry(
    entry: &Entry,
    backend: Arc<dyn Backend>,
    options: PlayerOptions,
    on_event: impl Fn(Event) + Send + Sync + 'static,
) -> Player {
    match play_source(entry) {
        PlaySource::Ipc => {
            let source: Arc<dyn ByteSource> = Arc::new(IpcByteSource::from_entry(entry));
            Player::open_source(source, backend, CODECS.clone(), options, on_event)
        }
        PlaySource::Url(url) => Player::open(url, backend, CODECS.clone(), options, on_event),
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

/// The files that running downloads write, in lower case: a Mac disk takes `Film.mkv` and `film.mkv` as one file.
static DOWNLOADS_IN_USE: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// A file name that one running download has for itself, with its `.part` file. Dropping it makes the name free
/// again, and deletes the `.part` file of a download that did not finish.
pub struct DownloadName {
    path: PathBuf,
    part: PathBuf,
    finished: bool,
}

impl DownloadName {
    /// Takes the first of `names` that no running download has and whose `.part` file is new. The disk decides that:
    /// a Mac takes two spellings of é as one file. A finished name never ends in `.part`, so it is never a `.part` file.
    pub fn reserve(
        dir: &Path,
        names: impl Iterator<Item = String>,
    ) -> Result<(Self, File), String> {
        let mut in_use = DOWNLOADS_IN_USE.lock();
        for mut name in names {
            if name.to_lowercase().ends_with(".part") {
                name.push_str(".mkv");
            }
            let (path, part) = (dir.join(&name), dir.join(format!("{name}.part")));
            if in_use.contains(&Self::key(&path)) || path.exists() {
                continue;
            }
            match File::create_new(&part) {
                Ok(file) => {
                    in_use.insert(Self::key(&path));
                    let name = Self {
                        path,
                        part,
                        finished: false,
                    };
                    return Ok((name, file));
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(format!("Cannot create {}: {e}", part.display())),
            }
        }
        Err("Downloads has too many files with this name".to_owned())
    }

    /// Gives the whole file its final name, under the lock, so that `reserve` sees either the `.part` file or this one.
    pub fn finish(mut self) -> io::Result<PathBuf> {
        let _in_use = DOWNLOADS_IN_USE.lock();
        let name = self.path.file_name().unwrap_or_default().to_string_lossy();
        let (stem, ext) = name.split_at(name.rfind('.').unwrap_or(name.len()));
        let (mut path, mut n) = (self.path.clone(), 2);
        while path.exists() {
            path.set_file_name(format!("{stem} ({n}){ext}"));
            n += 1;
        }
        std::fs::rename(&self.part, &path)?;
        self.finished = true;
        Ok(path)
    }

    fn key(path: &Path) -> String {
        path.to_string_lossy().to_lowercase()
    }
}

impl Drop for DownloadName {
    fn drop(&mut self) {
        let mut in_use = DOWNLOADS_IN_USE.lock();
        if !self.finished
            && let Err(e) = std::fs::remove_file(&self.part)
        {
            eprintln!("peartube: an unfinished download was not deleted: {e}");
        }
        in_use.remove(&Self::key(&self.path));
    }
}

pub fn unique_download_path(dir: &Path, filename: &str) -> Result<(DownloadName, File), String> {
    let clean = filename.trim();
    let name = if clean.is_empty() { "media.mkv" } else { clean };
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
        _ => (name, None),
    };
    let numbered = (2..10_000).map(|n| match ext {
        Some(e) => format!("{stem} ({n}).{e}"),
        None => format!("{stem} ({n})"),
    });
    let names = std::iter::once(name.to_owned()).chain(numbered);
    DownloadName::reserve(dir, names)
}

/// Streams a P2P entry directly over HRPC `mediaOpen` + `mediaRead` into `~/Downloads/`.
pub fn download_p2p_entry(
    entry: &Entry,
    downloaded: &Arc<AtomicU64>,
    cancel: &Arc<AtomicBool>,
) -> Result<PathBuf, String> {
    let w = worker()?;
    let dir = downloads_dir()?;
    let opened = w.media_open_blocking(MediaOpenReq {
        kind: "p2p".into(),
        key: entry.key.clone(),
        blobs: String::new(),
        blob_spec: Bytes::new(),
        purpose: "download".into(),
    })?;
    let filename = if opened.suggested_filename.is_empty() {
        format!("{}.mkv", entry.title.trim())
    } else {
        opened.suggested_filename.clone()
    };
    let res = save_download(
        &dir,
        &filename,
        opened.size,
        downloaded,
        cancel,
        |on_chunk| {
            w.media_read_stream_blocking(
                MediaReadReq {
                    handle: opened.handle,
                    offset: 0,
                    length: opened.size as u64,
                },
                cancel,
                &Arc::new(tokio::sync::Notify::new()),
                on_chunk,
            )
        },
    );
    w.media_close_async(opened.handle);
    res
}

/// Writes what `read` delivers to a `.part` file in `dir`, and gives it its final name when all `size` bytes came.
fn save_download(
    dir: &Path,
    filename: &str,
    size: i64,
    downloaded: &AtomicU64,
    cancel: &AtomicBool,
    read: impl FnOnce(&mut dyn FnMut(&[u8]) -> Result<bool, String>) -> Result<(), String>,
) -> Result<PathBuf, String> {
    if size <= 0 {
        return Err("This title has no size, so it cannot be downloaded".into());
    }
    let (name, mut file) = unique_download_path(dir, filename)?;
    let mut written = 0u64;
    read(&mut |chunk| {
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        file.write_all(chunk)
            .map_err(|e| format!("Write download failed: {e}"))?;
        written = written.saturating_add(chunk.len() as u64);
        downloaded.store(written, Ordering::Relaxed);
        Ok(true)
    })?;
    // A stream that closes early can end without an error.
    if written != size as u64 {
        return Err(format!("Incomplete download ({written} of {size} bytes)"));
    }
    file.sync_all()
        .and_then(|()| name.finish())
        .map_err(|e| format!("Cannot save download {filename}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Saves `chunks` as a film of `size` bytes, from a stream that then closes without an error. Returns the result
    /// and the files left in the folder.
    fn save(
        size: i64,
        chunks: &[&[u8]],
        cancel: bool,
    ) -> (Result<PathBuf, String>, Vec<(String, Vec<u8>)>) {
        let dir = crate::test_files::TestDir::new();
        let cancelled = AtomicBool::new(false);
        let res = save_download(
            &dir.0,
            "film.mkv",
            size,
            &AtomicU64::new(0),
            &cancelled,
            |on_chunk| {
                for chunk in chunks {
                    on_chunk(chunk)?;
                    cancelled.store(cancel, Ordering::Release);
                }
                Ok(())
            },
        );
        (res, files_in(&dir.0))
    }

    fn files_in(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|file| {
                let path = file.unwrap().path();
                let name = path.file_name().unwrap().to_string_lossy().into_owned();
                (name, std::fs::read(path).unwrap())
            })
            .collect();
        files.sort();
        files
    }

    /// Saves `bytes` as a film of 8 bytes, and calls `midway` after the first half.
    fn save_as(
        dir: &Path,
        name: &str,
        bytes: &[u8],
        midway: impl FnOnce(),
    ) -> Result<PathBuf, String> {
        save_download(
            dir,
            name,
            8,
            &AtomicU64::new(0),
            &AtomicBool::new(false),
            |on_chunk| {
                on_chunk(&bytes[..4])?;
                midway();
                on_chunk(&bytes[4..])?;
                Ok(())
            },
        )
    }

    #[test]
    fn two_downloads_with_one_name_at_a_time_are_both_whole() {
        for second_name in ["film.mkv", "Film.mkv"] {
            let dir = crate::test_files::TestDir::new();
            let mut second = None;
            let first = save_as(&dir.0, "film.mkv", b"abcdefgh", || {
                second = Some(save_as(&dir.0, second_name, b"ijklmnop", || {}));
            });
            let second_file = second_name.replace(".mkv", " (2).mkv");
            let mut whole = vec![
                ("film.mkv".to_owned(), b"abcdefgh".to_vec()),
                (second_file.clone(), b"ijklmnop".to_vec()),
            ];
            whole.sort();
            assert_eq!(files_in(&dir.0), whole);
            assert_eq!(first, Ok(dir.0.join("film.mkv")));
            assert_eq!(second, Some(Ok(dir.0.join(second_file))));
        }
    }

    #[test]
    fn a_finished_name_is_never_a_part_file() {
        let dir = crate::test_files::TestDir::new();
        let (web, mut file) = unique_download_path(&dir.0, "film.mkv.part").unwrap();
        file.write_all(b"abcdefgh").unwrap();
        let peer = save_as(&dir.0, "film.mkv", b"ijklmnop", || {
            web.finish().unwrap();
        });
        assert_eq!(
            files_in(&dir.0),
            vec![
                ("film.mkv".to_owned(), b"ijklmnop".to_vec()),
                ("film.mkv.part.mkv".to_owned(), b"abcdefgh".to_vec()),
            ]
        );
        assert_eq!(peer, Ok(dir.0.join("film.mkv")));
    }

    #[test]
    fn a_changed_name_is_reserved_like_any_other() {
        let dir = crate::test_files::TestDir::new();
        let names = ["a.part.part", ".part", "b.PART", "b.PART.mkv", "b.PART"];
        let taken = names.map(|name| unique_download_path(&dir.0, name).unwrap());
        let taken = taken.each_ref().map(|(name, _)| {
            let name = name.path.file_name().unwrap();
            name.to_string_lossy().into_owned()
        });
        assert_eq!(
            taken,
            [
                "a.part.part.mkv",
                ".part.mkv",
                "b.PART.mkv",
                "b.PART (2).mkv",
                "b (2).PART.mkv"
            ]
        );
    }

    #[test]
    fn a_file_that_appears_during_a_download_stays_whole() {
        let dir = crate::test_files::TestDir::new();
        let saved = save_as(&dir.0, "film.mkv", b"abcdefgh", || {
            std::fs::write(dir.0.join("film.mkv"), b"theirs").unwrap();
            std::fs::write(dir.0.join("film (2).mkv"), b"theirs").unwrap();
        });
        assert_eq!(
            files_in(&dir.0),
            vec![
                ("film (2).mkv".to_owned(), b"theirs".to_vec()),
                ("film (3).mkv".to_owned(), b"abcdefgh".to_vec()),
                ("film.mkv".to_owned(), b"theirs".to_vec()),
            ]
        );
        assert_eq!(saved, Ok(dir.0.join("film (3).mkv")));
    }

    /// A Mac disk takes the two spellings of é as one file. On a disk that takes them as two, as most Linux disks do,
    /// this test cannot fail.
    #[test]
    fn two_spellings_of_one_name_at_a_time_are_both_whole() {
        let dir = crate::test_files::TestDir::new();
        let mut second = None;
        let first = save_as(&dir.0, "Caf\u{e9}.mkv", b"abcdefgh", || {
            second = save_as(&dir.0, "Cafe\u{301}.mkv", b"ijklmnop", || {}).ok();
        });
        let bytes = |path: Option<PathBuf>| path.and_then(|path| std::fs::read(path).ok());
        assert_eq!(
            (bytes(first.ok()), bytes(second), files_in(&dir.0).len()),
            (Some(b"abcdefgh".to_vec()), Some(b"ijklmnop".to_vec()), 2)
        );
    }

    #[test]
    fn a_part_file_of_another_owner_is_never_touched() {
        let dir = crate::test_files::TestDir::with("film.mkv.part", b"theirs");
        let theirs = ("film.mkv.part".to_owned(), b"theirs".to_vec());
        assert!(save_as(&dir.0, "film.mkv", b"abcdef", || {}).is_err());
        assert_eq!(files_in(&dir.0), vec![theirs.clone()]);
        assert_eq!(
            save_as(&dir.0, "film.mkv", b"abcdefgh", || {}),
            Ok(dir.0.join("film (2).mkv"))
        );
        assert_eq!(
            files_in(&dir.0),
            vec![("film (2).mkv".to_owned(), b"abcdefgh".to_vec()), theirs]
        );
    }

    #[test]
    fn a_failed_download_gives_its_name_back() {
        let dir = crate::test_files::TestDir::new();
        assert!(save_as(&dir.0, "film.mkv", b"abcdef", || {}).is_err());
        let panicked = std::panic::catch_unwind(|| {
            save_as(&dir.0, "film.mkv", b"abcdefgh", || panic!("stop"))
        });
        assert!(panicked.is_err());
        assert_eq!(
            save_as(&dir.0, "film.mkv", b"abcdefgh", || {}),
            Ok(dir.0.join("film.mkv"))
        );
        assert_eq!(
            files_in(&dir.0),
            vec![("film.mkv".to_owned(), b"abcdefgh".to_vec())]
        );
    }

    #[test]
    fn a_download_that_closes_early_leaves_no_file() {
        let (res, files) = save(8, &[b"abcd"], false);
        assert_eq!(files, vec![]);
        assert_eq!(res, Err("Incomplete download (4 of 8 bytes)".into()));
    }

    #[test]
    fn a_download_that_closes_before_its_first_byte_leaves_no_file() {
        let (res, files) = save(8, &[], false);
        assert_eq!(files, vec![]);
        assert_eq!(res, Err("Incomplete download (0 of 8 bytes)".into()));
    }

    #[test]
    fn a_download_longer_than_its_film_leaves_no_file() {
        let (res, files) = save(8, &[b"abcd", b"efghi"], false);
        assert_eq!(files, vec![]);
        assert_eq!(res, Err("Incomplete download (9 of 8 bytes)".into()));
    }

    #[test]
    fn a_title_without_a_size_is_not_downloaded() {
        for size in [0, -1] {
            let (res, files) = save(size, &[], false);
            assert_eq!(files, vec![]);
            assert_eq!(
                res,
                Err("This title has no size, so it cannot be downloaded".into())
            );
        }
    }

    #[test]
    fn a_whole_download_is_kept_under_its_final_name() {
        let (res, files) = save(8, &[b"abcd", b"efgh"], false);
        assert!(res.unwrap().ends_with("film.mkv"));
        assert_eq!(files, vec![("film.mkv".to_owned(), b"abcdefgh".to_vec())]);
    }

    #[test]
    fn a_cancelled_download_leaves_no_file() {
        let (res, files) = save(8, &[b"abcd", b"efgh"], true);
        assert_eq!(files, vec![]);
        assert_eq!(res, Err("cancelled".into()));
    }

    #[test]
    fn downloads_open_library_entries_by_key_without_a_stream_server() {
        let entry = Entry {
            key: "channel:aa/album:123:s01e05".into(),
            ..Entry::default()
        };
        assert_eq!(download_source(&entry), Some(DownloadSource::P2p));
        assert_eq!(download_source(&Entry::default()), None);
    }

    #[test]
    fn external_downloads_prefer_the_download_url_and_require_a_source() {
        let mut entry = Entry {
            key: "external:track".into(),
            ..Entry::default()
        };
        assert_eq!(download_source(&entry), None);
        let download = "http://127.0.0.1:8174/v1/external/download/track";
        entry.download_url = Some(download.into());
        assert_eq!(download_source(&entry), Some(DownloadSource::Http(download.into())));
        let stream = "http://127.0.0.1:8174/v1/external/stream/track";
        entry.stream_url = stream.into();
        assert_eq!(download_source(&entry), Some(DownloadSource::Http(download.into())));
        entry.download_url = Some(" ".into());
        assert_eq!(download_source(&entry), Some(DownloadSource::Http(stream.into())));
    }

    #[test]
    fn a_library_song_plays_over_ipc_and_an_external_one_by_its_url() {
        let library = Entry { key: "channel:aa/album:demo:s01e01".into(), ..Entry::default() };
        assert_eq!(play_source(&library), PlaySource::Ipc);
        let url = "http://192.0.2.1/song.flac";
        let external = Entry { key: "external:song".into(), stream_url: url.into(), ..Entry::default() };
        assert_eq!(play_source(&external), PlaySource::Url(url));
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
