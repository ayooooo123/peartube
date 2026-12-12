//! Background serialized writer for UI state persistence (fix #9).
//!
//! Every UI save and every plaintext purge flows through one FIFO queue, so a purge always runs
//! *after* any previously-enqueued save to the same file and can never be undone by a late write.
//! The writer:
//! - serializes on the caller (cheap CPU) and moves the fsync/rename onto a background thread,
//! - coalesces rapid writes to the same path (last write wins),
//! - retains failed writes for retry and reports them at every durability barrier.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;

use serde::Serialize;

use crate::state_file;
use crate::worker::VaultStatus;

#[path = "vault_migration.rs"]
pub mod vault_migration;

pub fn can_apply_account_result(vault: &VaultStatus, issued_epoch: u64, current_epoch: u64) -> bool {
    issued_epoch == current_epoch && !(vault.configured && vault.locked)
}

enum Command {
    Save { path: PathBuf, payload: Result<Vec<u8>, String> },
    Barrier { paths: Vec<PathBuf>, ack: Sender<Result<(), String>> },
}

pub struct UiBackgroundWriter {
    tx: Option<Sender<Command>>,
    worker: Option<JoinHandle<()>>,
}

impl UiBackgroundWriter {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<Command>();
        let handle = std::thread::Builder::new()
            .name("peartube-ui-writer".into())
            .spawn(move || run(rx))
            .expect("spawn UI background writer");
        Self {
            tx: Some(tx),
            worker: Some(handle),
        }
    }

    fn enqueue(&self, cmd: Command) -> Result<(), ()> {
        self.tx
            .as_ref()
            .ok_or(())?
            .send(cmd)
            .map_err(|_| {
                eprintln!("CRITICAL: UI background writer channel closed; a state write was dropped");
            })
    }

    pub fn save_personal_json<T: Serialize>(&self, vault: &VaultStatus, dir: &Path, name: &str, value: &T) {
        if !vault.configured {
            self.save_json(dir.join(name), value);
        }
    }

    /// Locked startup must not load or remove local history.
    pub fn check_pending(&self, dir: &Path) -> Result<(), String> {
        self.drain()?;
        for name in ["watch-history.json", "visited-shelves.json", "music-state.json",
                     "recent-songs.json", "liked-songs.json"] {
            let path = dir.join(name);
            state_file::check_state_change(&path).map_err(|e| e.to_string())?;
            if path.try_exists().map_err(|e| e.to_string())? {
                return Err("Local data retained. Unlock the vault to finish migration.".into());
            }
        }
        Ok(())
    }

    /// Serializes `value` on the caller and defers the durable write (fsync + rename) to the
    /// background thread. Rapid saves to the same path coalesce to the last value.
    pub fn save_json<T: Serialize, P: AsRef<Path>>(&self, path: P, value: &T) {
        let display = path.as_ref().to_path_buf();
        let mut payload = match serde_json::to_vec_pretty(value) {
            Ok(payload) => payload,
            Err(e) => {
                let payload = Err(format!("Cannot serialize {}: {e}", display.display()));
                if self.enqueue(Command::Save { path: display, payload }).is_err() {
                    eprintln!("UI writer could not record serialization failure");
                }
                return;
            }
        };
        payload.push(b'\n');
        self.save_bytes(display, payload);
    }

    pub(crate) fn save_bytes(&self, path: PathBuf, payload: Vec<u8>) {
        if self.enqueue(Command::Save { path, payload: Ok(payload) }).is_err() {
            eprintln!("UI writer stopped before save");
        }
    }

    /// Deletes the given files only after every previously-enqueued save has flushed, and blocks
    /// until the purge (and those saves) complete. Returns the first error, if any.
    pub(crate) fn purge(&self, paths: Vec<PathBuf>) -> Result<(), String> {
        let (ack, rx) = mpsc::channel();
        self.enqueue(Command::Barrier { paths, ack })
            .map_err(|_| "UI background writer channel closed".to_string())?;
        rx.recv()
            .map_err(|_| "UI background writer channel closed".to_string())?
    }

    /// Blocks until every previously-enqueued save and purge has completed (used on app quit).
    pub fn drain(&self) -> Result<(), String> {
        self.purge(Vec::new())
    }
}

impl Default for UiBackgroundWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for UiBackgroundWriter {
    fn drop(&mut self) {
        // Close the channel so the worker flushes pending saves and exits, then join so pending
        // writes finish before the process quits.
        drop(self.tx.take());
        if let Some(handle) = self.worker.take() {
            drop(handle.join());
        }
    }
}

type Pending = Vec<(PathBuf, Result<Vec<u8>, String>)>;

fn flush(pending: &mut Pending) -> Result<(), String> {
    let mut failure = None;
    pending.retain(|(path, payload)| {
        let result = match payload {
            Ok(bytes) => state_file::save_json_state_bytes(path, bytes).map_err(|e| e.to_string()),
            Err(e) => Err(e.clone()),
        };
        if let Err(e) = result {
            failure.get_or_insert(e);
            return true;
        }
        false
    });
    failure.map_or(Ok(()), Err)
}

fn purge_files(paths: &[PathBuf]) -> Result<(), String> {
    for path in paths {
        state_file::check_state_change(path).map_err(|e| e.to_string())?;
    }
    for path in paths {
        if let Err(e) = std::fs::remove_file(path)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(format!("Cannot purge {}: {e}", path.display()));
        }
    }
    Ok(())
}

fn handle(cmd: Command, pending: &mut Pending) {
    match cmd {
        Command::Save { path, payload } => {
            if let Some(slot) = pending.iter_mut().find(|(p, _)| *p == path) {
                slot.1 = payload;
            } else {
                pending.push((path, payload));
            }
        }
        Command::Barrier { paths, ack } => {
            let result = flush(pending).and_then(|()| purge_files(&paths));
            drop(ack.send(result));
        }
    }
}

fn run(rx: Receiver<Command>) {
    let mut pending = Pending::new();
    loop {
        match rx.recv() {
            Ok(cmd) => handle(cmd, &mut pending),
            Err(_) => {
                if let Err(e) = flush(&mut pending) {
                    eprintln!("UI state not saved at shutdown: {e}");
                }
                return;
            }
        }
        // Coalesce a burst of already-queued commands before flushing pending saves.
        while let Ok(cmd) = rx.try_recv() {
            handle(cmd, &mut pending);
        }
        if let Err(e) = flush(&mut pending) {
            eprintln!("UI state write pending: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "peartube-ui-writer-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn vault_purge_blocks_later_ticks_and_delayed_account_results() {
        let dir = temp_dir("vault");
        let writer = UiBackgroundWriter::new();
        let mut vault = VaultStatus::default();
        let names = ["watch-history.json", "visited-shelves.json", "music-state.json"];
        for name in names {
            writer.save_personal_json(&vault, &dir, name, &1);
        }
        writer.drain().unwrap();
        assert!(names.iter().all(|name| dir.join(name).exists()));
        vault.configured = true;
        vault.locked = true;
        writer.purge(names.iter().map(|name| dir.join(name)).collect()).unwrap();
        assert!(!can_apply_account_result(&vault, 1, 1));
        for locked in [true, false] {
            vault.locked = locked;
            for name in names {
                writer.save_personal_json(&vault, &dir, name, &2);
            }
            writer.drain().unwrap();
            assert!(names.iter().all(|name| !dir.join(name).exists()));
        }
        assert!(!can_apply_account_result(&vault, 0, 2));
        assert!(can_apply_account_result(&vault, 2, 2));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn personal_purge_reports_quarantine_and_preserves_recovery_bytes() {
        let writer = UiBackgroundWriter::new();
        for name in ["watch-history.json", "recent-songs.json", "liked-songs.json"] {
            let dir = temp_dir("recovery");
            let marker = dir.join(format!("{name}.corrupt-1"));
            std::fs::write(&marker, b"recover").unwrap();
            let live = dir.join(name);
            std::fs::write(&live, b"{}").unwrap();
            std::fs::write(dir.join("music-state.json"), b"{}").unwrap();
            assert!(writer.check_pending(&dir).is_err());
            assert_eq!(std::fs::read(&marker).unwrap(), b"recover");
            assert_eq!(std::fs::read(&live).unwrap(), b"{}");
            assert!(dir.join("music-state.json").exists());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn locked_startup_does_not_open_or_delete_unread_history() {
        let dir = temp_dir("startup");
        let path = dir.join("watch-history.json");
        std::fs::write(&path, b"truncated").unwrap();
        let writer = UiBackgroundWriter::new();
        assert!(writer.check_pending(&dir).is_err());
        assert!(writer.check_pending(&dir).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"truncated");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn purge_runs_after_prior_saves_and_deletes_files() {
        let dir = temp_dir("purge");
        let path = dir.join("watch-history.json");
        let writer = UiBackgroundWriter::new();

        // A successful barrier cannot be undone by an earlier pending save.
        writer.save_json(&path, &serde_json::json!({ "a": 1 }));
        let result = writer.purge(vec![path.clone()]);
        assert!(result.is_ok(), "purge must succeed: {result:?}");
        assert!(!path.exists(), "purge must leave no live file behind");

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn coalesces_rapid_writes_to_same_path() {
        let dir = temp_dir("coalesce");
        let path = dir.join("music-state.json");
        let writer = UiBackgroundWriter::new();

        // Three rapid writes to the same path; the final value must win without corruption.
        writer.save_json(&path, &serde_json::json!({ "n": 1 }));
        writer.save_json(&path, &serde_json::json!({ "n": 2 }));
        writer.save_json(&path, &serde_json::json!({ "n": 3 }));
        writer.drain().unwrap();

        let value: serde_json::Value = crate::state_file::load_json_state(&path)
            .expect("load written file")
            .expect("file present");
        assert_eq!(value, serde_json::json!({ "n": 3 }), "last write wins");

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn failed_save_blocks_reload_and_purge_until_newest_edit_is_durable() {
        let dir = temp_dir("blocked-write");
        let writer = UiBackgroundWriter::new();
        let history = dir.join("watch-history.json");
        let original = dir.join("original.json");
        std::fs::write(&original, b"{}").unwrap();
        std::fs::create_dir(&history).unwrap();
        writer.save_json(&history, &1);
        assert!(writer.drain().is_err());
        assert!(writer.purge(vec![original.clone()]).is_err());
        assert!(original.exists());
        writer.save_json(&history, &2);
        assert!(writer.drain().is_err());
        std::fs::remove_dir(&history).unwrap();
        assert!(writer.drain().is_err());
        // A clean reread after repair clears only the in-memory block.
        assert!(state_file::load_json_state::<u32>(&history).unwrap().is_none());
        writer.drain().unwrap();
        assert_eq!(state_file::load_json_state::<u32>(&history).unwrap(), Some(2));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn drain_blocks_until_writes_flush() {
        let dir = temp_dir("drain");
        let path = dir.join("state.json");
        let writer = UiBackgroundWriter::new();

        writer.save_json(&path, &serde_json::json!({ "done": true }));
        writer.drain().unwrap();
        // After drain returns, the file is durably on disk.
        assert!(path.exists(), "drain must flush pending writes");

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }
}
