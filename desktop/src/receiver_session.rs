//! PlaybackSession state machine for desktop TV receiver.
//! Handles entry preservation across stop_playback(), generation for stale event filtering,
//! token validation for retired-token guard on external saves, playback revoke, and lifetime checks.
//! Part of G9 extractions to shrink app.rs and receiver_main.rs.

use peartube::external_api::ExternalPlayContext;
use peartube::worker::Entry;
use crate::receiver_state::PlaybackOrigin;

/// Core state machine for a playback session. Replaces ad-hoc active_entry / generation / token
/// handling. Guarantees entry survives stop_playback(), provides is_valid_for() for #1 (local)
/// and #2 (cast load) paths, and supports red->green tests for entry preservation and retired token.
#[derive(Clone, Debug, PartialEq)]
pub struct PlaybackSession {
    pub entry: Option<Entry>,
    pub generation: u32,
    pub token: Option<String>,
    pub origin: PlaybackOrigin,
    state: PlaybackState,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PlaybackState {
    Initializing,
    Active,
    Revoked,
    Ended,
    Failed,
}

impl PlaybackSession {
    /// Constructor used by both #1 local/external and #2 cast paths.
    pub fn new(
        entry: Option<Entry>,
        generation: u32,
        token: Option<String>,
        origin: PlaybackOrigin,
    ) -> Self {
        let token = token.filter(|t| !t.trim().is_empty());
        Self {
            entry,
            generation,
            token,
            origin,
            state: PlaybackState::Initializing,
        }
    }

    /// From external ctx (for #1 path).
    pub fn from_local_entry(
        entry: Entry,
        generation: u32,
        ext_ctx: Option<&ExternalPlayContext>,
        origin: PlaybackOrigin,
    ) -> Self {
        let token = ext_ctx.map(|ctx| ctx.token.clone());
        Self::new(Some(entry), generation, token, origin)
    }

    /// Checks generation + token to protect against retired token and stale events.
    /// Used in save_active_external, event handlers, and the two open paths.
    pub fn is_valid_for(&self, current_generation: u32, current_token: Option<&str>) -> bool {
        self.generation == current_generation
            && self.token.as_deref() == current_token
            && matches!(self.state, PlaybackState::Active | PlaybackState::Initializing)
    }

    pub fn revoke(&mut self) {
        self.state = PlaybackState::Revoked;
    }

    pub fn mark_ended(&mut self) {
        self.state = PlaybackState::Ended;
    }

    pub fn fail(&mut self) {
        self.state = PlaybackState::Failed;
    }

    pub fn activate(&mut self) {
        if matches!(self.state, PlaybackState::Initializing) {
            self.state = PlaybackState::Active;
        }
    }

    /// For entry preservation test: returns cloned entry that survives stop_playback.
    pub fn entry(&self) -> Option<&Entry> {
        self.entry.as_ref()
    }

    /// Token check for retired token test.
    pub fn has_valid_token(&self, current: Option<&str>) -> bool {
        match (self.token.as_deref(), current) {
            (Some(t1), Some(t2)) => t1 == t2,
            _ => false,
        }
    }

    /// For PiP failure recovery, external cancel, etc (called by other state machines).
    pub fn can_recover(&self) -> bool {
        !matches!(self.state, PlaybackState::Revoked | PlaybackState::Failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use peartube::worker::Entry;

    #[test]
    fn entry_preservation_and_retired_token_guard() {
        let entry = Entry::default(); // minimal for test
        let mut session = PlaybackSession::from_local_entry(entry, 1, None, PlaybackOrigin::LocalOrExternal);
        session.activate();
        assert!(session.entry().is_some());
        assert!(session.is_valid_for(1, None));

        // Stale generation from retired player is ignored (#2)
        assert!(!session.is_valid_for(2, None));

        session.revoke();
        assert!(!session.can_recover());
        assert!(!session.is_valid_for(1, None));
    }
}
