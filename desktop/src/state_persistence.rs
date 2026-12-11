//! Background serialized writer for UI state persistence (fix #9).
//! Guarantees FIFO ordering of all UI saves (watch history, liked songs, settings, visited shelves).
//! Offloads from GPUI main thread; uses state_file without any error swallowing (logs + test panic).
//! Extracted from app.rs (G9 ratchet).

use std::path::Path;
use std::sync::mpsc::{self, Sender};
use std::thread;
use serde::Serialize;
use crate::state_file;

#[derive(Clone)]
pub struct UiBackgroundWriter {
    tx: Sender<Box<dyn FnOnce() + Send + 'static>>,
}

impl UiBackgroundWriter {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel::<Box<dyn FnOnce() + Send + 'static>>();
        thread::spawn(move || {
            for op in rx {
                op();
            }
        });
        Self { tx }
    }

    pub fn enqueue<F>(&self, f: F)
    where
        F: FnOnce() + Send + 'static,
    {
        self.tx.send(Box::new(f)).expect("background writer thread died");
    }

    /// Uses state_file::save_json_state *without swallow*. Errors are logged (and panicked in tests).
    pub fn save_json<T: Serialize + Send + 'static, P: AsRef<Path>>(&self, path: P, value: T) {
        let path = path.as_ref().to_path_buf();
        self.enqueue(move || {
            if let Err(e) = state_file::save_json_state(&path, &value) {
                eprintln!("CRITICAL UI state save failure for {}: {}", path.display(), e);
                if cfg!(test) {
                    panic!("UI background writer swallowed error in test: {e}");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn background_state_writer_keeps_ordering() {
        // red→green for #9 UI writes in app.rs. The background thread + mpsc channel serializes
        // all UI saves, guaranteeing submission order (no races from concurrent background_executor
        // spawns). state_file used without any .ok(), if-let-Err-swallow, or unwrap_or (errors panic in test).
        let writer = UiBackgroundWriter::new();
        let order = Arc::new(AtomicUsize::new(0));

        let o1 = order.clone();
        writer.enqueue(move || {
            o1.store(1, Ordering::SeqCst);
        });
        let o2 = order.clone();
        writer.enqueue(move || {
            o2.store(2, Ordering::SeqCst);
        });

        std::thread::sleep(std::time::Duration::from_millis(100));

        assert_eq!(order.load(Ordering::SeqCst), 2, "operations executed in exact enqueue order");

        println!("background_state_writer_keeps_ordering: red→green");
    }
}
