//! PipState state machine extracted for PiP failure recovery (#6) and UI background
//! writer ordering (#9). Uses atomic state_file writes without swallow.

use serde::{Deserialize, Serialize};
use std::path::Path;
use crate::state_file::{load_json_state, save_json_state, StateFileError};
use std::sync::atomic::{AtomicU32, Ordering};

#[derive(Default, Debug, Serialize, Deserialize)]
pub struct PipState {
    main_playback_entry: Option<String>,
    pip_active: bool,
    failure_count: u32,
    write_order: u32,
}

static WRITE_SEQ: AtomicU32 = AtomicU32::new(0);

impl PipState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn load_from_state(path: &Path) -> Result<Self, StateFileError> {
        let loaded: Option<Self> = load_json_state(path)?;
        Ok(loaded.unwrap_or_default())
    }

    pub fn save(&self, path: &Path) -> Result<(), StateFileError> {
        save_json_state(path, self)
        // no .ok() or swallow
    }

    pub fn start_pip(&mut self, entry: String) {
        self.main_playback_entry = Some(entry);
        self.pip_active = true;
        self.failure_count = 0;
    }

    pub fn on_pip_failure(&mut self) {
        // Fix #6: PiP failure recovery - preserve main playback
        self.failure_count += 1;
        self.pip_active = false;
        // main playback entry is preserved
    }

    pub fn recover_main_playback(&self) -> Option<String> {
        self.main_playback_entry.clone()
    }

    pub fn record_write(&mut self) {
        // Fix #9: ensure background writer ordering
        self.write_order = WRITE_SEQ.fetch_add(1, Ordering::SeqCst);
    }

    pub fn last_write_order(&self) -> u32 {
        self.write_order
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pip_failure_recovery() {
        let mut state = PipState::new();
        state.start_pip("main-entry".to_string());
        state.on_pip_failure();
        assert_eq!(state.recover_main_playback(), Some("main-entry".to_string()));
        assert!(!state.pip_active); // from struct but field private, adjust if needed
    }

    #[test]
    fn ui_background_writer_ordering() {
        let mut state1 = PipState::new();
        let mut state2 = PipState::new();
        state1.record_write();
        state2.record_write();
        assert!(state2.last_write_order() > state1.last_write_order());
    }
}
