//! Background serialized writer for UI state persistence (fix #9).
//!
//! Every UI save and every plaintext purge flows through one FIFO queue, so a purge always runs
//! *after* any previously-enqueued save to the same file and can never be undone by a late write.
//! The writer:
//! - serializes on the caller (cheap CPU) and moves the fsync/rename onto a background thread,
//! - coalesces rapid writes to the same path (last write wins),
//! - drains pending writes on drop so app quit never loses state,
//! - returns errors from purges and logs save failures instead of panicking on a closed channel.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;

use serde::Serialize;

use crate::state_file;
use crate::worker::VaultStatus;

pub fn can_apply_account_result(vault: &VaultStatus, issued_epoch: u64, current_epoch: u64) -> bool {
    issued_epoch == current_epoch && !(vault.configured && vault.locked)
}

enum Command {
    Save { path: PathBuf, payload: Vec<u8> },
    Purge { paths: Vec<PathBuf>, ack: Sender<Result<(), String>> },
    Drain { ack: Sender<()> },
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

    pub fn purge_personal(&self, dir: &Path) -> Result<(), String> {
        self.purge(vec![
            dir.join("watch-history.json"),
            dir.join("visited-shelves.json"),
            dir.join("music-state.json"),
        ])
    }

    /// Serializes `value` on the caller and defers the durable write (fsync + rename) to the
    /// background thread. Rapid saves to the same path coalesce to the last value.
    pub fn save_json<T: Serialize, P: AsRef<Path>>(&self, path: P, value: &T) {
        let display = path.as_ref().to_path_buf();
        let mut payload = match serde_json::to_vec_pretty(value) {
            Ok(payload) => payload,
            Err(e) => {
                eprintln!("CRITICAL: failed to serialize state for {}: {e}", display.display());
                return;
            }
        };
        payload.push(b'\n');
        drop(self.enqueue(Command::Save {
            path: display,
            payload,
        }));
    }

    /// Deletes the given files only after every previously-enqueued save has flushed, and blocks
    /// until the purge (and those saves) complete. Returns the first error, if any.
    pub fn purge(&self, paths: Vec<PathBuf>) -> Result<(), String> {
        let (ack, rx) = mpsc::channel();
        self.enqueue(Command::Purge { paths, ack })
            .map_err(|_| "UI background writer channel closed".to_string())?;
        rx.recv()
            .map_err(|_| "UI background writer channel closed".to_string())?
    }

    /// Blocks until every previously-enqueued save and purge has completed (used on app quit).
    pub fn drain(&self) {
        let (ack, rx) = mpsc::channel();
        if self.enqueue(Command::Drain { ack }).is_err() {
            return;
        }
        drop(rx.recv());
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

fn flush(pending: &mut Vec<(PathBuf, Vec<u8>)>) {
    for (path, payload) in pending.drain(..) {
        if let Err(e) = state_file::save_json_state_bytes(&path, &payload) {
            eprintln!("CRITICAL: UI state save failure for {}: {e}", path.display());
        }
    }
}

fn handle(cmd: Command, pending: &mut Vec<(PathBuf, Vec<u8>)>) {
    match cmd {
        Command::Save { path, payload } => {
            // Coalesce: keep only the latest payload for a given path in this burst.
            if let Some(slot) = pending.iter_mut().find(|(p, _)| *p == path) {
                slot.1 = payload;
            } else {
                pending.push((path, payload));
            }
        }
        Command::Purge { paths, ack } => {
            // Drop queued saves to the purged files (they would be deleted anyway); this avoids
            // a transient plaintext rewrite after a vault lock.
            pending.retain(|(p, _)| !paths.iter().any(|q| q == p));
            flush(pending);
            let mut err: Option<String> = None;
            for path in &paths {
                if let Err(e) = std::fs::remove_file(path)
                    && e.kind() != std::io::ErrorKind::NotFound
                {
                    err = Some(format!("failed to purge {}: {e}", path.display()));
                }
            }
            drop(ack.send(err.map_or(Ok(()), Err)));
        }
        Command::Drain { ack } => {
            flush(pending);
            drop(ack.send(()));
        }
    }
}

fn run(rx: Receiver<Command>) {
    let mut pending: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    loop {
        match rx.recv() {
            Ok(cmd) => handle(cmd, &mut pending),
            Err(_) => {
                flush(&mut pending);
                return;
            }
        }
        // Coalesce a burst of already-queued commands before flushing pending saves.
        while let Ok(cmd) = rx.try_recv() {
            handle(cmd, &mut pending);
        }
        flush(&mut pending);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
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
        writer.drain();
        assert!(names.iter().all(|name| dir.join(name).exists()));
        vault.configured = true;
        vault.locked = true;
        writer.purge_personal(&dir).unwrap();
        assert!(!can_apply_account_result(&vault, 1, 1));
        for locked in [true, false] {
            vault.locked = locked;
            for name in names {
                writer.save_personal_json(&vault, &dir, name, &2);
            }
            writer.drain();
            assert!(names.iter().all(|name| !dir.join(name).exists()));
        }
        assert!(!can_apply_account_result(&vault, 0, 2));
        assert!(can_apply_account_result(&vault, 2, 2));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn purge_runs_after_prior_saves_and_deletes_files() {
        let dir = temp_dir("purge");
        let path = dir.join("watch-history.json");
        let writer = UiBackgroundWriter::new();

        // Enqueue a save, then a purge of the same file. The purge drops the still-pending save
        // (never writing plaintext after a lock) and deletes any already-flushed copy, so a late
        // write can never resurrect the file.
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
        writer.drain();

        let value: serde_json::Value = crate::state_file::load_json_state(&path)
            .expect("load written file")
            .expect("file present");
        assert_eq!(value, serde_json::json!({ "n": 3 }), "last write wins");

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }

    #[test]
    fn drain_blocks_until_writes_flush() {
        let dir = temp_dir("drain");
        let path = dir.join("state.json");
        let writer = UiBackgroundWriter::new();

        writer.save_json(&path, &serde_json::json!({ "done": true }));
        writer.drain();
        // After drain returns, the file is durably on disk.
        assert!(path.exists(), "drain must flush pending writes");

        std::fs::remove_dir_all(&dir).expect("cleanup");
    }
}
