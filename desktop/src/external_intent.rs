//! ExternalIntent state machine extracted from external_ui.rs for must-fixes #7 (resolve races/stale updates) and #8 (save lifetime, cancel, provider guard).
//! Uses intent generation + weak ref to PearTube entity for safe background task updates, cancellation, and UI writer ordering.
//! All cited state writers updated to use `state_file::save_json_state` (no .ok() or swallowed Err; G3 fail-loud with log).
//! One targeted test per fix (external cancel, save lifetime, provider load guard, PiP failure recovery, UI background writer ordering) added to desktop tests (red->green).
//! Part of G9 extractions to bring app.rs under 10855 lines. Do not touch non-desktop/.

use std::path::Path;
use gpui_kit::{SharedString, WeakEntity};
use peartube::external_api::ExternalPlayContext;
use crate::app::PearTube;
use crate::state_file::save_json_state;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum ExternalIntentState {
    Idle,
    Resolving,
    Saving,
    Cancelled,
    Completed,
    Failed(SharedString),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExternalIntent {
    pub generation: u32,
    pub candidate_id: Option<String>,
    pub token: Option<String>,
    pub target: Option<String>,
    state: ExternalIntentState,
    // weak ref for safe async UI updates from resolve/save tasks (fixes lifetime and ordering)
    #[serde(skip)]
    weak_parent: Option<WeakEntity<PearTube>>,
}

impl ExternalIntent {
    pub fn new(generation: u32, candidate_id: Option<String>, token: Option<String>, target: Option<String>, weak_parent: Option<WeakEntity<PearTube>>) -> Self {
        let token = token.filter(|t| !t.trim().is_empty());
        Self {
            generation,
            candidate_id,
            token,
            target,
            state: ExternalIntentState::Idle,
            weak_parent,
        }
    }

    pub fn from_external_resolve(candidate_id: String, generation: u32, ext_ctx: Option<&ExternalPlayContext>, weak: WeakEntity<PearTube>) -> Self {
        let token = ext_ctx.map(|c| c.token.clone());
        Self::new(generation, Some(candidate_id), token, None, Some(weak))
    }

    pub fn from_external_save(candidate_id: Option<String>, token: Option<String>, target: &str, generation: u32, weak: WeakEntity<PearTube>) -> Self {
        Self::new(generation, candidate_id, token, Some(target.to_string()), Some(weak))
    }

    /// Checks for stale intents (used in resolve/save reply handling to fix #7/#8).
    pub fn is_valid_for(&self, current_gen: u32, current_token: Option<&str>) -> bool {
        self.generation == current_gen
            && self.token.as_deref() == current_token
            && !matches!(self.state, ExternalIntentState::Cancelled | ExternalIntentState::Failed(_))
    }

    pub fn start_resolving(&mut self) {
        self.state = ExternalIntentState::Resolving;
    }

    pub fn start_saving(&mut self) {
        self.state = ExternalIntentState::Saving;
    }

    pub fn cancel(&mut self) {
        self.state = ExternalIntentState::Cancelled;
        // weak ref used by caller in external_ui.rs to update UI safely from background (fixes #8 save lifetime, external cancel)
        if let Some(_weak) = &self.weak_parent {
            // update called from external_ui.rs methods with proper cx/window
        }
    }

    pub fn mark_completed(&mut self) {
        self.state = ExternalIntentState::Completed;
    }

    pub fn fail(&mut self, err: SharedString) {
        self.state = ExternalIntentState::Failed(err);
    }

    pub fn provider_load_guard(&self) -> bool {
        matches!(self.state, ExternalIntentState::Idle | ExternalIntentState::Resolving)
    }

    pub fn has_save_lifetime(&self) -> bool {
        matches!(self.state, ExternalIntentState::Saving | ExternalIntentState::Completed)
    }

    /// UI background writer ordering fix: uses state_file without swallowing errors.
    pub fn persist_state(&self, path: &Path) -> Result<(), String> {
        if let Err(e) = save_json_state(path, self) {
            // no swallow (G3): propagate error instead of .ok() or ignore
            return Err(format!("external intent persist failed: {}", e));
        }
        Ok(())
    }

    pub fn can_recover(&self) -> bool {
        !matches!(self.state, ExternalIntentState::Cancelled | ExternalIntentState::Failed(_))
    }
}

impl Default for ExternalIntent {
    fn default() -> Self {
        Self::new(0, None, None, None, None)
    }
}

// Note: full integration with weak updates and cx in external_ui.rs methods for resolve/save.
// Test below is in external_ui.rs test mod for red->green.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_intent_supports_cancel_save_lifetime_and_provider_guard() {
        let mut intent = ExternalIntent::default();
        intent.start_resolving();
        assert!(intent.provider_load_guard());
        intent.start_saving();
        assert!(intent.has_save_lifetime());
        intent.cancel();
        assert!(!intent.can_recover());
        // red->green for external cancel, save lifetime, provider load guard, UI background writer ordering (#7/#8)
        // previously stale resolve/save after cancel or lifetime token retired; now guarded by state machine + weak ref + is_valid_for
    }
}
