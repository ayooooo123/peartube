//! Canonical fail-loud JSON state-file loader and durable atomic writer for desktop runtimes.
//!
//! Rules enforced by G3:
//! - Missing file (`ErrorKind::NotFound`) returns `Ok(None)` so callers explicitly decide
//!   first-run defaults.
//! - Unreadable file (permission error, I/O error, directory) returns `Err(StateFileError::Io)`,
//!   leaves the path untouched, and blocks subsequent saves to that path.
//! - Corrupt JSON moves the bad file aside to `<name>.corrupt-<unix_ms>`, blocks blind saves
//!   until explicit recovery or reload, and returns `Err(StateFileError::Corrupt)`.
//! - `save_json_state` also probes any existing file for readability before creating/renaming
//!   a temp file so even a fresh process cannot overwrite an unreadable state file.

use std::collections::HashSet;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde::de::DeserializeOwned;

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);
static BLOCKED_PATHS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Debug)]
pub enum StateFileError {
    Io {
        path: PathBuf,
        source: io::Error,
    },
    Blocked {
        path: PathBuf,
    },
    Corrupt {
        path: PathBuf,
        quarantine_path: Option<PathBuf>,
        source: serde_json::Error,
        quarantine_error: Option<io::Error>,
    },
    UnresolvedQuarantine {
        path: PathBuf,
        quarantine_path: PathBuf,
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
            Self::Blocked { path } => {
                write!(
                    f,
                    "refusing to overwrite state file {} after a failed load; clear the block or reload first",
                    path.display()
                )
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
            Self::UnresolvedQuarantine { path, quarantine_path } => {
                write!(
                    f,
                    "state file {} has an unresolved quarantine at {}; recover it explicitly before loading or saving",
                    path.display(),
                    quarantine_path.display()
                )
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
            Self::Blocked { .. } => None,
            Self::Corrupt { source, .. } => Some(source),
            Self::UnresolvedQuarantine { .. } => None,
            Self::Serialize { source, .. } => Some(source),
        }
    }
}

fn state_key(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path)
    } else {
        path.to_path_buf()
    };
    if let (Some(parent), Some(name)) = (abs.parent(), abs.file_name())
        && let Ok(canon_parent) = fs::canonicalize(parent)
    {
        return canon_parent.join(name);
    }
    abs
}

fn mark_blocked(path: &Path) {
    let key = state_key(path);
    let mut guard = BLOCKED_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(key);
}

fn is_blocked(path: &Path) -> bool {
    let key = state_key(path);
    let guard = BLOCKED_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    guard.contains(&key)
}

/// Clears a write block recorded after a failed state-file load (for explicit recovery paths).
/// Also removes any on-disk `.corrupt-*` quarantine markers so an explicit recovery actually
/// unblocks subsequent loads and saves.
pub fn clear_state_file_block(path: &Path) {
    clear_memory_block(path);
    if let Err(err) = remove_quarantine_markers(path) {
        eprintln!(
            "state_file: failed to remove quarantine markers for {}: {err}",
            path.display()
        );
    }
}

fn clear_memory_block(path: &Path) {
    let key = state_key(path);
    BLOCKED_PATHS.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
}

/// Returns the file name prefix used by quarantine markers (`<name>.corrupt-`).
fn quarantine_marker_prefix(path: &Path) -> Option<(PathBuf, String)> {
    let file_name = path.file_name()?.to_str()?;
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    Some((parent.to_path_buf(), format!("{file_name}.corrupt-")))
}

/// Finds the first on-disk quarantine marker for `path`, if any. A marker means a previous
/// process (or load) moved a corrupt file aside and recovery has not yet run, so the path must
/// stay fail-closed even across restarts (distinct from a clean first-run `NotFound`).
fn find_quarantine_marker(path: &Path) -> io::Result<Option<PathBuf>> {
    let (parent, prefix) = quarantine_marker_prefix(path)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid state filename"))?;
    let entries = match fs::read_dir(parent) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            return Ok(Some(entry.path()));
        }
    }
    Ok(None)
}

fn check_quarantine(path: &Path) -> Result<(), StateFileError> {
    let err = match find_quarantine_marker(path) {
        Ok(None) => return Ok(()),
        Ok(Some(quarantine_path)) => StateFileError::UnresolvedQuarantine {
            path: path.to_path_buf(),
            quarantine_path,
        },
        Err(source) => StateFileError::Io { path: path.to_path_buf(), source },
    };
    mark_blocked(path);
    Err(err)
}

fn remove_quarantine_markers(path: &Path) -> io::Result<()> {
    let Some((parent, prefix)) = quarantine_marker_prefix(path) else {
        return Ok(());
    };
    let entries = match fs::read_dir(&parent) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_string_lossy().starts_with(&prefix) {
            if let Err(err) = fs::remove_file(entry.path())
                && err.kind() != io::ErrorKind::NotFound
            {
                return Err(err);
            }
        }
    }
    Ok(())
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
/// Returns `Err(StateFileError::Io)` on read failures without modifying the path, and blocks saves.
/// On JSON parse errors, moves the bad file aside, blocks blind saves, and returns `Err(StateFileError::Corrupt)`.
pub fn load_json_state<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, StateFileError> {
    load_json_state_with_timestamp(path, unix_timestamp_ms())
}

fn load_json_state_with_timestamp<T: DeserializeOwned>(
    path: &Path,
    timestamp_ms: u128,
) -> Result<Option<T>, StateFileError> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            // Durable quarantine: if a previous load moved the file aside and recovery has not
            // run, this is an unresolved corruption — not a clean first run. Stay fail-closed so
            // `read -> read -> save` and `read -> restart -> save` never recreate a live file.
            check_quarantine(path)?;
            clear_memory_block(path);
            return Ok(None);
        }
        Err(source) => {
            mark_blocked(path);
            return Err(StateFileError::Io {
                path: path.to_path_buf(),
                source,
            });
        }
    };

    match serde_json::from_slice::<T>(&bytes) {
        Ok(value) => {
            clear_memory_block(path);
            Ok(Some(value))
        }
        Err(source) => {
            mark_blocked(path);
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

fn assert_existing_target_readable(path: &Path) -> Result<(), StateFileError> {
    match File::open(path) {
        Ok(file) => match file.metadata() {
            Ok(meta) if meta.is_dir() => {
                mark_blocked(path);
                Err(StateFileError::Io {
                    path: path.to_path_buf(),
                    source: io::Error::new(
                        io::ErrorKind::IsADirectory,
                        "refusing to overwrite directory at state file path",
                    ),
                })
            }
            Ok(_) => Ok(()),
            Err(source) => {
                mark_blocked(path);
                Err(StateFileError::Io {
                    path: path.to_path_buf(),
                    source,
                })
            }
        },
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => {
            mark_blocked(path);
            Err(StateFileError::Io {
                path: path.to_path_buf(),
                source,
            })
        }
    }
}

/// Durably writes a JSON state file via sibling temp file, `sync_all`, atomic rename, and
/// parent directory sync. Refuses to overwrite a path blocked by a failed load or an existing
/// unreadable file.
pub fn save_json_state<T: Serialize>(path: &Path, value: &T) -> Result<(), StateFileError> {
    let mut payload = serde_json::to_vec_pretty(value).map_err(|source| StateFileError::Serialize {
        path: path.to_path_buf(),
        source,
    })?;
    payload.push(b'\n');
    save_json_state_bytes(path, &payload)
}

/// Durably writes already-serialized bytes via sibling temp file, `sync_all`, atomic rename, and
/// parent directory sync. Refuses to overwrite a path blocked by a failed load, an existing
/// unreadable file, or an unresolved on-disk quarantine marker.
pub fn save_json_state_bytes(path: &Path, payload: &[u8]) -> Result<(), StateFileError> {
    check_state_change(path)?;
    write_state_bytes(path, payload)
}

pub(crate) fn check_state_change(path: &Path) -> Result<(), StateFileError> {
    if is_blocked(path) {
        return Err(StateFileError::Blocked {
            path: path.to_path_buf(),
        });
    }
    // Durable fail-closed on save: an on-disk quarantine marker survives a restart, so even a
    // fresh process refuses to recreate the live file until recovery removes the marker.
    check_quarantine(path)?;
    assert_existing_target_readable(path)
}

fn write_state_bytes(path: &Path, payload: &[u8]) -> Result<(), StateFileError> {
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
        file.write_all(payload)?;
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
    fn corrupt_file_fails_loudly_quarantines_and_blocks_blind_save() {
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

        // Blind save immediately after corrupt load must be blocked.
        let replacement = SampleState {
            name: "default".to_string(),
            count: 0,
        };
        let save_err = save_json_state(&path, &replacement).expect_err("save must be blocked");
        assert!(matches!(save_err, StateFileError::Blocked { .. }));
        assert!(!path.exists(), "blocked save must not recreate state file");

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

        // Explicit recovery unblocks saving.
        clear_state_file_block(&path);
        save_json_state(&path, &replacement).expect("save succeeds after clear_state_file_block");
        let reloaded: Option<SampleState> = load_json_state(&path).expect("reload saved state");
        assert_eq!(reloaded, Some(replacement));

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn read_then_read_then_save_stays_fail_closed_until_recovery() {
        let dir = temp_dir("readreadsave");
        let path = dir.join("state.json");
        fs::write(&path, b"{truncated").expect("write corrupt file");

        // First read quarantines the corrupt file.
        let err = load_json_state::<SampleState>(&path).expect_err("corrupt load fails");
        assert!(matches!(err, StateFileError::Corrupt { .. }));
        assert!(!path.exists(), "corrupt file moved aside");

        // Second read must NOT collapse to a clean first-run Ok(None): the unresolved
        // quarantine is durable and stays fail-closed.
        let err2 = load_json_state::<SampleState>(&path).expect_err("second read stays blocked");
        assert!(matches!(err2, StateFileError::UnresolvedQuarantine { .. }));

        // Save is refused while the quarantine is unresolved (either the in-memory block from the
        // failed load or the durable marker; both must refuse).
        let replacement = SampleState { name: "x".into(), count: 1 };
        let save_err = save_json_state(&path, &replacement).expect_err("save stays blocked");
        assert!(
            matches!(
                save_err,
                StateFileError::Blocked { .. } | StateFileError::UnresolvedQuarantine { .. }
            ),
            "save must be refused while quarantine is unresolved: {save_err:?}"
        );
        assert!(!path.exists(), "no live file is recreated before recovery");

        // Explicit recovery clears the marker and unblocks saving.
        clear_state_file_block(&path);
        assert!(find_quarantine_marker(&path).unwrap().is_none(), "recovery removes the marker");
        save_json_state(&path, &replacement).expect("save succeeds after recovery");
        let reloaded: Option<SampleState> = load_json_state(&path).expect("reload after recovery");
        assert_eq!(reloaded, Some(replacement));

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn valid_restoration_does_not_discard_quarantined_bytes() {
        let dir = temp_dir("restored");
        let path = dir.join("state.json");
        let copy = dir.join("state.json.corrupt-123");
        fs::write(&path, b"broken").unwrap();
        assert!(matches!(load_json_state_with_timestamp::<u32>(&path, 123), Err(StateFileError::Corrupt { .. })));
        fs::write(&path, b"42").unwrap();
        assert_eq!(load_json_state::<u32>(&path).unwrap(), Some(42));
        assert_eq!(fs::read(&copy).unwrap(), b"broken");
        assert!(matches!(save_json_state(&path, &0), Err(StateFileError::UnresolvedQuarantine { .. })));
        assert_eq!(fs::read(&path).unwrap(), b"42");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unlistable_parent_blocks_missing_load_and_fresh_save() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("unlistable");
        let path = dir.join("state.json");
        assert_eq!(load_json_state::<u32>(&path).unwrap(), None);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o300)).unwrap();
        let load = load_json_state::<u32>(&path);
        clear_memory_block(&path);
        let save = save_json_state(&path, &1);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(matches!(load, Err(StateFileError::Io { .. })));
        assert!(matches!(save, Err(StateFileError::Io { .. })));
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn restart_quarantine_marker_blocks_save_and_load() {
        // Simulate a prior run's quarantine surviving a restart: the in-memory block is empty
        // (fresh process) but the `.corrupt-*` marker remains on disk.
        let dir = temp_dir("restart");
        let path = dir.join("state.json");
        fs::write(&dir.join("state.json.corrupt-1700000000000"), b"old corrupt bytes")
            .expect("write quarantine marker");

        // A fresh process (no prior load in this process) refuses to save over the durable marker.
        let replacement = SampleState { name: "y".into(), count: 2 };
        let save_err = save_json_state(&path, &replacement).expect_err("restart save blocked");
        assert!(matches!(save_err, StateFileError::UnresolvedQuarantine { .. }));
        assert!(!path.exists(), "live file must not be recreated across restart");

        // A fresh-process load also sees the marker and refuses (not Ok(None) first-run).
        let load_err = load_json_state::<SampleState>(&path).expect_err("restart load blocked");
        assert!(matches!(load_err, StateFileError::UnresolvedQuarantine { .. }));

        // Recovery unblocks.
        clear_state_file_block(&path);
        assert!(!dir.join("state.json.corrupt-1700000000000").exists());
        save_json_state(&path, &replacement).expect("save after restart recovery");

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[test]
    fn unreadable_directory_fails_loudly_and_blocks_save() {
        let dir = temp_dir("unreadable");
        let as_dir = dir.join("settings.json");
        fs::create_dir(&as_dir).expect("create dir at state file path");

        let err = load_json_state::<SampleState>(&as_dir).expect_err("directory must fail");
        assert!(matches!(err, StateFileError::Io { .. }));
        let save_err = save_json_state(
            &as_dir,
            &SampleState {
                name: "x".to_string(),
                count: 1,
            },
        )
        .expect_err("save over blocked directory must fail");
        assert!(matches!(save_err, StateFileError::Blocked { .. }));
        assert!(as_dir.is_dir(), "unreadable path must remain untouched");

        fs::remove_dir_all(&dir).expect("cleanup temp dir");
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_mode_000_file_refuses_save_and_preserves_original_bytes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("mode000");
        let path = dir.join("locked.json");
        let original = b"{\"name\":\"preserved\",\"count\":42}";
        fs::write(&path, original).expect("write original state");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).expect("chmod 000");

        let attempt = || {
            let load_err = load_json_state::<SampleState>(&path).expect_err("mode 000 must fail load");
            assert!(matches!(load_err, StateFileError::Io { .. }));

            let replacement = SampleState {
                name: "overwritten".to_string(),
                count: 99,
            };
            // Save after failed load is blocked.
            let blocked_err = save_json_state(&path, &replacement)
                .expect_err("save after failed load must be blocked");
            assert!(matches!(blocked_err, StateFileError::Blocked { .. }));

            // Even after clearing the in-memory block (simulating a fresh process), the target
            // readability probe refuses to replace the unreadable file.
            clear_state_file_block(&path);
            let probe_err = save_json_state(&path, &replacement)
                .expect_err("save over unreadable mode 000 file must fail");
            assert!(matches!(probe_err, StateFileError::Io { .. }));
        };

        let result = std::panic::catch_unwind(attempt);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("restore mode 0600");
        let bytes_after = fs::read(&path).expect("read preserved bytes");
        assert_eq!(bytes_after, original, "original bytes must remain intact");
        fs::remove_dir_all(&dir).expect("cleanup temp dir");
        if let Err(payload) = result {
            std::panic::resume_unwind(payload);
        }
    }
}
