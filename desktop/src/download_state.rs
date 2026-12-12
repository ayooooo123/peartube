//! Download state machine and stream-to-downloads helpers for desktop.
//! Fixes stale completion races (#4) and extracts the download path from the app.rs god file (G9 ratchet).

use std::io::{BufWriter, Read, Write};
use std::net::TcpStream;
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
    // Treat any final file and any in-flight `.part`/`.part-*` sibling as occupied so two
    // concurrent or overlapping attempts never share a destination (#4).
    let occupied: std::collections::HashSet<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| e.file_name().to_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let is_taken = |name: &str| {
        occupied.contains(name)
            || occupied
                .iter()
                .any(|n| n.starts_with(&format!("{name}.part")))
    };
    let first = format!("{base}{suffix}");
    if !is_taken(&first) {
        return dir.join(first);
    }
    for n in 2..1000 {
        let candidate = format!("{base} ({n}){suffix}");
        if !is_taken(&candidate) {
            return dir.join(candidate);
        }
    }
    dir.join(format!("{base}-{}{suffix}", std::process::id()))
}

/// Removes a partial download file, logging (never silently swallowing) a cleanup failure. The
/// primary error is returned separately by the caller.
fn remove_partial(path: &Path) {
    if let Err(e) = std::fs::remove_file(path)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        eprintln!("download: failed to remove partial file {}: {e}", path.display());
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
    let rest = download_url
        .strip_prefix("http://")
        .ok_or_else(|| "Unsupported stream URL scheme".to_string())?;
    let (authority, path_q) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let mut sock = TcpStream::connect(authority).map_err(|e| format!("Connect {authority}: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_secs(45))).ok();
    let req = format!("GET {path_q} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    sock.write_all(req.as_bytes()).map_err(|e| format!("Send request: {e}"))?;

    let mut hdr = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    while !hdr.ends_with(b"\r\n\r\n") {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let n = sock.read(&mut byte).map_err(|e| format!("Read headers: {e}"))?;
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

    let ext = header_str
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-disposition"))
        .and_then(|(_, v)| v.split("filename=\"").nth(1)?.split('"').next().map(str::to_string))
        .and_then(|name| name.rfind('.').map(|i| name[i..].to_string()))
        .unwrap_or_else(|| ".mkv".into());

    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME directory unavailable".to_string())?;
    let downloads_dir = home.join("Downloads");
    std::fs::create_dir_all(&downloads_dir).map_err(|e| format!("Create Downloads folder: {e}"))?;
    let stem = sanitize_download_stem(title);
    let ext = if stem.to_ascii_lowercase().ends_with(&ext.to_ascii_lowercase()) {
        String::new()
    } else {
        ext
    };
    let final_path = unique_download_path(&downloads_dir, &stem, &ext);
    // Attempt-exclusive partial path so a cancel+retry never shares (or deletes) a sibling's
    // in-flight file (#4).
    let part_path = downloads_dir.join(format!(
        "{}.part-{attempt}",
        final_path.file_name().and_then(|s| s.to_str()).unwrap_or("media.mkv")
    ));

    let mut chunk = vec![0u8; 256 * 1024];
    let write_res = (|| -> Result<u64, String> {
        let file = std::fs::File::create(&part_path).map_err(|e| format!("Create {}: {e}", part_path.display()))?;
        let mut out = BufWriter::with_capacity(512 * 1024, file);
        let mut total_written = 0u64;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            let n = sock.read(&mut chunk).map_err(|e| format!("Stream read: {e}"))?;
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
            // Cancel that lands after the final read but before the rename must not publish a
            // completed file (#4).
            if cancel.load(Ordering::SeqCst) {
                remove_partial(&part_path);
                return Err("cancelled".into());
            }
            if expected_size > 0 && written != expected_size {
                remove_partial(&part_path);
                return Err(format!("Incomplete transfer ({written} of {expected_size} bytes)"));
            }
            std::fs::rename(&part_path, &final_path).map_err(|e| {
                remove_partial(&part_path);
                format!("Finalize download: {e}")
            })?;
            Ok(final_path)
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
