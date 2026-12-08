//! Canonical fail-loud JSON state-file loader and durable atomic writer for desktop runtimes.
//!
//! Rules enforced by G3:
//! - Missing file (`ErrorKind::NotFound`) returns `Ok(None)` so callers explicitly decide
//!   first-run defaults.
//! - Unreadable file (permission error, I/O error, directory) returns `Err(StateFileError::Io)`
//!   and never modifies or overwrites the path.
//! - Corrupt JSON moves the bad file aside to `<name>.corrupt-<unix_ms>` and returns
//!   `Err(StateFileError::Corrupt)` so callers never save defaults over user data.

use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde::de::DeserializeOwned;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum StateFileError {
    Io {
        path: PathBuf,
        source: io::Error,
    },
    Corrupt {
        path: PathBuf,
        quarantine_path: Option<PathBuf>,
        source: serde_json::Error,
        quarantine_error: Option<io::Error>,
    },
    Serialize {
        path: PathBuf,
        source: serde_json::Error,
    },
}

impl fmt::Display for StateFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { path, source } => {
                write!(f, "failed to access state file {}: {source}", path.display())
            }
            Self::Corrupt {
                path,
                quarantine_path,
                source,
                quarantine_error,
            } => {
                write!(f, "corrupt state file {}", path.display())?;
                if let Some(qpath) = quarantine_path {
                    write!(f, " (moved aside to {})", qpath.display())?;
                } else if let Some(qerr) = quarantine_error {
                    write!(f, " (quarantine failed: {qerr}; file kept in place)")?;
                }
                write!(f, ": {source}")
            }
            Self::Serialize { path, source } => {
                write!(f, "failed to serialize state file {}: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for StateFileError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io { source, .. } => Some(source),
            Self::Corrupt { source, .. } => Some(source),
            Self::Serialize { source, .. } => Some(source),
        }
    }
}

fn unix_timestamp_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn sync_parent_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            match File::open(parent) {
                Ok(dir) => match dir.sync_all() {
                    Ok(()) => {}
                    Err(err)
                        if matches!(
                            err.kind(),
                            io::ErrorKind::InvalidInput | io::ErrorKind::PermissionDenied
                        ) => {}
                    Err(err) => return Err(err),
                },
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::InvalidInput | io::ErrorKind::PermissionDenied
                    ) => {}
                Err(err) => return Err(err),
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn next_quarantine_path(path: &Path, timestamp_ms: u128) -> io::Result<PathBuf> {
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "state file has no valid name"))?;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let base = parent.join(format!("{file_name}.corrupt-{timestamp_ms}"));
    if !base.exists() {
        return Ok(base);
    }
    for i in 1u32..=10_000 {
        let candidate = parent.join(format!("{file_name}.corrupt-{timestamp_ms}-{i}"));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate unique quarantine filename",
    ))
}

/// Moves a corrupt state file aside to `<name>.corrupt-<unix_ms>` in the same directory.
pub fn quarantine_corrupt_file(path: &Path) -> io::Result<PathBuf> {
    quarantine_corrupt_file_at(path, unix_timestamp_ms())
}

fn quarantine_corrupt_file_at(path: &Path, timestamp_ms: u128) -> io::Result<PathBuf> {
    let dest = next_quarantine_path(path, timestamp_ms)?;
    fs::rename(path, &dest)?;
    sync_parent_dir(path)?;
    Ok(dest)
}

/// Loads a persisted JSON state file.
///
/// Returns `Ok(None)` only when the file does not exist (`ErrorKind::NotFound`).
/// Returns `Err(StateFileError::Io)` on read failures without modifying the path.
/// On JSON parse errors, moves the bad file aside and returns `Err(StateFileError::Corrupt)`.
pub fn load_json_state<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, StateFileError> {
    load_json_state_with_timestamp(path, unix_timestamp_ms())
}

fn load_json_state_with_timestamp<T: DeserializeOwned>(
    path: &Path,
    timestamp_ms: u128,
) -> Result<Option<T>, StateFileError> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(StateFileError::Io {
                path: path.to_path_buf(),
                source,
            });
        }
    };

    match serde_json::from_slice::<T>(&bytes) {
        Ok(value) => Ok(Some(value)),
        Err(source) => {
            let (quarantine_path, quarantine_error) =
                match quarantine_corrupt_file_at(path, timestamp_ms) {
                    Ok(qpath) => (Some(qpath), None),
                    Err(qerr) => (None, Some(qerr)),
                };
            Err(StateFileError::Corrupt {
                path: path.to_path_buf(),
                quarantine_path,
                source,
                quarantine_error,
            })
        }
    }
}

/// Durably writes a JSON state file via sibling temp file, `sync_all`, atomic rename, and
/// parent directory sync.
pub fn save_json_state<T: Serialize>(path: &Path, value: &T) -> Result<(), StateFileError> {
    let mut payload = serde_json::to_vec_pretty(value).map_err(|source| StateFileError::Serialize {
        path: path.to_path_buf(),
        source,
    })?;
    payload.push(b'\n');

    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|source| StateFileError::Io {
        path: path.to_path_buf(),
        source,
    })?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| StateFileError::Io {
            path: path.to_path_buf(),
            source: io::Error::new(io::ErrorKind::InvalidInput, "state file has no valid name"),
        })?;
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!("{file_name}.tmp.{}.{seq}", std::process::id()));

    let write_res = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)?;
        sync_parent_dir(path)?;
        Ok(())
    })();

    if let Err(source) = write_res {
        if let Err(cleanup_err) = fs::remove_file(&tmp_path)
            && cleanup_err.kind() != io::ErrorKind::NotFound
        {
            eprintln!(
                "state_file: failed to clean up temp file {}: {cleanup_err}",
                tmp_path.display()
            );
        }
        return Err(StateFileError::Io {
            path: path.to_path_buf(),
            source,
        });
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct SampleState {
        name: String,
        count: u32,
    }

    fn temp_dir(label: &str) -> PathBuf {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "peartube-desktop-state-file-{label}-{}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn missing_file_returns_none_without_writing() {
        let dir = temp_dir("missing");
        let path = dir.join("settings.json");
        let loaded: Option<SampleState> = load_json_state(&path).expect("missing file is Ok(None)");
        assert_eq!(loaded, None);
        assert!(!path.exists());
        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("nested").join("settings.json");
        let expected = SampleState {
            name: "relay".to_string(),
            count: 7,
        };
        save_json_state(&path, &expected).expect("save_json_state");
        let loaded: Option<SampleState> = load_json_state(&path).expect("load_json_state");
        assert_eq!(loaded, Some(expected));
        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn corrupt_file_fails_loudly_and_quarantines_bytes() {
        let dir = temp_dir("corrupt");
        let path = dir.join("settings.json");
        let bad = b"{\"name\": \"truncated";
        fs::write(&path, bad).expect("write corrupt file");

        let err = load_json_state_with_timestamp::<SampleState>(&path, 1_700_000_000_000)
            .expect_err("corrupt file must fail");
        let qpath = match err {
            StateFileError::Corrupt {
                quarantine_path: Some(qp),
                ..
            } => qp,
            other => panic!("expected Corrupt with quarantine_path, got {other:?}"),
        };

        assert!(!path.exists(), "original corrupt path must be moved aside");
        assert_eq!(qpath, dir.join("settings.json.corrupt-1700000000000"));
        assert_eq!(fs::read(&qpath).expect("read quarantine file"), bad);

        // Second corruption with identical timestamp keeps the first quarantine copy intact.
        fs::write(&path, b"second").expect("write second corrupt file");
        let err2 = load_json_state_with_timestamp::<SampleState>(&path, 1_700_000_000_000)
            .expect_err("second corrupt file must fail");
        let qpath2 = match err2 {
            StateFileError::Corrupt {
                quarantine_path: Some(qp),
                ..
            } => qp,
            other => panic!("expected Corrupt with quarantine_path, got {other:?}"),
        };
        assert_eq!(qpath2, dir.join("settings.json.corrupt-1700000000000-1"));
        assert_eq!(fs::read(&qpath).expect("first quarantine untouched"), bad);
        assert_eq!(fs::read(&qpath2).expect("second quarantine"), b"second");

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn unreadable_directory_fails_loudly_without_modifying_path() {
        let dir = temp_dir("unreadable");
        let as_dir = dir.join("settings.json");
        fs::create_dir(&as_dir).expect("create dir at state file path");

        let err = load_json_state::<SampleState>(&as_dir).expect_err("directory must fail");
        assert!(matches!(err, StateFileError::Io { .. }));
        assert!(as_dir.is_dir(), "unreadable path must remain untouched");

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }
}
