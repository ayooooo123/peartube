//! Download state machine and stream-to-downloads helpers for desktop.
//! Fixes stale completion races (#4) and extracts the download path from the app.rs god file (G9 ratchet).

use std::io::{BufWriter, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Arc, atomic::{AtomicBool, AtomicU64, Ordering}};
use std::time::Duration;

/// Active download tracking with generation ID to reject stale results from cancelled/retry attempts.
#[derive(Clone)]
pub struct ActiveDownload {
    pub downloaded: Arc<AtomicU64>,
    pub total: u64,
    pub cancel: Arc<AtomicBool>,
    /// Generation/attempt ID to reject stale completions from previous cancel+retry (#4).
    pub generation: u64,
    /// Wakes a blocked P2P read when the download is cancelled (the read parks on this Notify).
    pub cancel_notify: Arc<tokio::sync::Notify>,
}

fn sanitize_download_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "PearTube Media".into()
    } else {
        collapsed.chars().take(160).collect()
    }
}

fn unique_download_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let lower = stem.to_ascii_lowercase();
    let known = [".mkv", ".mp4", ".webm", ".mov", ".avi", ".m4v", ".ts", ".ogv", ".ogg", ".flac", ".mp3"];
    let (base, suffix) = known
        .iter()
        .find(|e| lower.ends_with(*e))
        .map(|e| (&stem[..stem.len() - e.len()], *e))
        .unwrap_or((stem, ext));
    available_download_path(dir, &format!("{base}{suffix}"))
}

fn numbered_path(path: &Path, n: u32) -> PathBuf {
    let mut name = path.file_stem().unwrap_or_default().to_owned();
    name.push(format!(" ({n})"));
    if let Some(ext) = path.extension() {
        name.push(".");
        name.push(ext);
    }
    path.with_file_name(name)
}

pub(crate) fn available_download_path(dir: &Path, filename: &str) -> PathBuf {
    let name = Path::new(filename.trim()).file_name().unwrap_or("media.mkv".as_ref());
    let first = dir.join(name);
    // This snapshot is only a naming hint. Publication must be exclusive even if it is stale.
    let mut occupied = std::collections::HashSet::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if let Some((base, tail)) = name.rsplit_once(".part")
                && (tail.is_empty() || tail.starts_with('-'))
            {
                occupied.insert(base.to_owned());
            }
            occupied.insert(name);
        }
    }
    let taken = |path: &Path| occupied.contains(&path.file_name().unwrap().to_string_lossy().to_lowercase());
    if !taken(&first) {
        return first;
    }
    for n in 2..10_000 {
        let path = numbered_path(&first, n);
        if !taken(&path) {
            return path;
        }
    }
    first
}

pub(crate) fn publish_download(part: &Path, first: PathBuf, cancel: &AtomicBool) -> Result<PathBuf, String> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    let mut path = first.clone();
    for n in 2..=10_000 {
        if cancel.load(Ordering::Acquire) {
            remove_partial(part);
            return Err("cancelled".into());
        }
        match renameat_with(CWD, part, CWD, &path, RenameFlags::NOREPLACE) {
            Ok(()) => return Ok(path),
            Err(rustix::io::Errno::EXIST) => path = numbered_path(&first, n),
            Err(err) => {
                remove_partial(part);
                return Err(format!("Cannot save download {}: {err}", path.display()));
            }
        }
    }
    remove_partial(part);
    Err(format!("No free download name for {}", first.display()))
}

/// Removes a partial download file, logging (never silently swallowing) a cleanup failure. The
/// primary error is returned separately by the caller.
pub(crate) fn remove_partial(path: &Path) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("download: failed to remove partial file {}: {e}", path.display());
    }
}

fn read_http(sock: &mut TcpStream, buf: &mut [u8], cancel: &AtomicBool) -> Result<usize, String> {
    let start = std::time::Instant::now();
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        match sock.read(buf) {
            Ok(n) => return Ok(n),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut)
                && start.elapsed() < Duration::from_secs(45) => continue,
            Err(e) => return Err(format!("Stream read: {e}")),
        }
    }
}

pub fn stream_entry_to_downloads(
    download_url: &str,
    title: &str,
    expected_size: u64,
    downloaded: &AtomicU64,
    cancel: &AtomicBool,
    attempt: u64,
) -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME directory unavailable".to_string())?;
    stream_to_dir(download_url, title, expected_size, downloaded, cancel, attempt, &home.join("Downloads"))
}

fn stream_to_dir(
    download_url: &str,
    title: &str,
    expected_size: u64,
    downloaded: &AtomicU64,
    cancel: &AtomicBool,
    attempt: u64,
    downloads_dir: &Path,
) -> Result<PathBuf, String> {
    if cancel.load(Ordering::Acquire) {
        return Err("cancelled".into());
    }
    let rest = download_url
        .strip_prefix("http://")
        .ok_or_else(|| "Unsupported stream URL scheme".to_string())?;
    let (authority, path_q) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let addresses = authority.to_socket_addrs().map_err(|e| format!("Resolve {authority}: {e}"))?;
    let mut connection = Err(format!("No address for {authority}"));
    for address in addresses {
        if cancel.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        connection = TcpStream::connect_timeout(&address, Duration::from_secs(1))
            .map_err(|e| format!("Connect {authority}: {e}"));
        if connection.is_ok() {
            break;
        }
    }
    let mut sock = connection?;
    sock.set_write_timeout(Some(Duration::from_secs(1)))
        .map_err(|e| format!("Set request timeout: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_millis(150)))
        .map_err(|e| format!("Set download timeout: {e}"))?;
    let req = format!("GET {path_q} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    sock.write_all(req.as_bytes()).map_err(|e| format!("Send request: {e}"))?;

    let mut hdr = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    while !hdr.ends_with(b"\r\n\r\n") {
        let n = read_http(&mut sock, &mut byte, cancel)?;
        if n == 0 {
            return Err("Stream closed before HTTP headers completed".into());
        }
        hdr.push(byte[0]);
        if hdr.len() > 32 * 1024 {
            return Err("HTTP response headers too large".into());
        }
    }
    let header_str = String::from_utf8_lossy(&hdr);
    let status_line = header_str.lines().next().unwrap_or("");
    if !status_line.contains(" 200 ") && !status_line.contains(" 206 ") {
        return Err(format!("Stream server answered {status_line}"));
    }

    let mut length = None;
    for (name, value) in header_str.lines().filter_map(|line| line.split_once(':')) {
        if name.trim().eq_ignore_ascii_case("content-length") {
            let n = value.trim().parse::<u64>().map_err(|_| "Invalid Content-Length")?;
            if length.replace(n).is_some_and(|previous| previous != n) {
                return Err("Conflicting Content-Length headers".into());
            }
        }
    }
    if expected_size != 0 && length.is_some_and(|n| n != expected_size) {
        return Err("Content-Length does not match the expected download size".into());
    }
    let expected = length.or_else(|| (expected_size != 0).then_some(expected_size));

    let ext = header_str
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-disposition"))
        .and_then(|(_, v)| v.split("filename=\"").nth(1)?.split('"').next().map(str::to_string))
        .and_then(|name| name.rfind('.').map(|i| name[i..].to_string()))
        .unwrap_or_else(|| ".mkv".into());

    std::fs::create_dir_all(downloads_dir).map_err(|e| format!("Create Downloads folder: {e}"))?;
    let stem = sanitize_download_stem(title);
    let ext = if stem.to_ascii_lowercase().ends_with(&ext.to_ascii_lowercase()) {
        String::new()
    } else {
        ext
    };
    let final_path = unique_download_path(downloads_dir, &stem, &ext);
    // Attempt-exclusive partial path so a cancel+retry never shares (or deletes) a sibling's
    // in-flight file (#4).
    let part_path = downloads_dir.join(format!(
        "{}.part-{attempt}",
        final_path.file_name().and_then(|s| s.to_str()).unwrap_or("media.mkv")
    ));

    let file = std::fs::File::create_new(&part_path).map_err(|e| format!("Create {}: {e}", part_path.display()))?;
    let mut chunk = vec![0u8; 256 * 1024];
    let write_res = (|| -> Result<u64, String> {
        let mut out = BufWriter::with_capacity(512 * 1024, file);
        let mut total_written = 0u64;
        loop {
            let n = read_http(&mut sock, &mut chunk, cancel)?;
            if n == 0 {
                break;
            }
            out.write_all(&chunk[..n]).map_err(|e| format!("Write file: {e}"))?;
            total_written += n as u64;
            downloaded.store(total_written, Ordering::Relaxed);
        }
        out.flush().map_err(|e| format!("Flush file: {e}"))?;
        let inner = out.into_inner().map_err(|e| format!("Flush buffer: {e}"))?;
        inner.sync_data().map_err(|e| format!("Sync file: {e}"))?;
        Ok(total_written)
    })();

    match write_res {
        Ok(written) => {
            if let Some(size) = expected && written != size {
                remove_partial(&part_path);
                return Err(format!("Incomplete transfer ({written} of {size} bytes)"));
            }
            publish_download(&part_path, final_path, cancel)
        }
        Err(err) => {
            remove_partial(&part_path);
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_http_cancel_and_content_length_before_publication() {
        use std::net::TcpListener;
        use std::sync::mpsc;
        let dir = std::env::temp_dir().join(format!("pt-http-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        for (response, stall, expected) in [
            ("HTTP/1.1 200 OK\r\n", true, "cancelled"),
            ("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nabc", true, "cancelled"),
            ("HTTP/1.1 200 OK\r\ncontent-LENGTH: 4\r\n\r\nabc", false, "Incomplete transfer"),
            ("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc", false, ""),
        ] {
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/media", server.local_addr().unwrap());
            let cancel = AtomicBool::new(false);
            let downloaded = AtomicU64::new(0);
            let (tx, rx) = mpsc::channel();
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    tx.send(stream_to_dir(&url, "title", 0, &downloaded, &cancel, 1, &dir)).unwrap();
                });
                let (mut socket, _) = server.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                socket.write_all(response.as_bytes()).unwrap();
                if stall {
                    assert!(matches!(rx.recv_timeout(Duration::from_millis(300)), Err(mpsc::RecvTimeoutError::Timeout)));
                    if response.ends_with("abc") {
                        assert_eq!(downloaded.load(Ordering::Relaxed), 3);
                    }
                    cancel.store(true, Ordering::Release);
                } else {
                    socket.shutdown(std::net::Shutdown::Write).unwrap();
                }
                let result = rx.recv_timeout(Duration::from_secs(2)).unwrap();
                if expected.is_empty() {
                    assert_eq!(std::fs::read(result.unwrap()).unwrap(), b"abc");
                } else {
                    assert!(result.unwrap_err().starts_with(expected));
                    assert!(std::fs::read_dir(&dir).unwrap().next().is_none());
                }
            });
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_publication_preserves_both_files_and_existing_alias() {
        let dir = std::env::temp_dir().join(format!("pt-publish-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("Movie.mkv"), b"original").unwrap();
        let first = unique_download_path(&dir, "movie", ".mkv");
        assert_eq!(first, dir.join("movie (2).mkv"));
        let start = std::sync::Barrier::new(2);
        let publish = |id: u8| {
            let part = dir.join(format!("movie (2).mkv.part-{id}"));
            std::fs::write(&part, [id]).unwrap();
            start.wait();
            let path = publish_download(&part, first.clone(), &AtomicBool::new(false)).unwrap();
            assert!(!part.exists());
            path
        };
        let (a, b) = std::thread::scope(|s| {
            let a = s.spawn(|| publish(1));
            let b = publish(2);
            (a.join().unwrap(), b)
        });
        assert_ne!(a, b);
        assert_eq!(std::fs::read(a).unwrap(), [1]);
        assert_eq!(std::fs::read(b).unwrap(), [2]);
        assert_eq!(std::fs::read(dir.join("Movie.mkv")).unwrap(), b"original");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cancelled_publication_only_removes_its_partial() {
        let dir = std::env::temp_dir().join(format!("pt-cancel-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let part = dir.join("Movie.mkv.part-1");
        let target = dir.join("Movie.mkv");
        std::fs::write(&part, b"cancelled").unwrap();
        assert_eq!(publish_download(&part, target.clone(), &AtomicBool::new(true)).unwrap_err(), "cancelled");
        assert!(!part.exists() && !target.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unique_download_path_reserves_in_flight_part_siblings() {
        let dir = std::env::temp_dir().join(format!("pt-http-dl-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Show.mkv"), b"x").unwrap();
        std::fs::write(dir.join("Film.mkv.part-7"), b"y").unwrap();

        // The final file is occupied.
        assert_ne!(unique_download_path(&dir, "Show.mkv", ".mkv"), dir.join("Show.mkv"));
        // An in-flight `.part-7` reserves "Film.mkv" even though the final file is absent.
        assert_ne!(
            unique_download_path(&dir, "Film.mkv", ".mkv"),
            dir.join("Film.mkv"),
            "in-flight .part-7 must reserve the destination name"
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
