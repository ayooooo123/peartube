//! The part of the vault card in Settings that shows the 12 recovery words of the open account.
//! They live only in [`WordsCard`], and only while the card shows them.

use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::keychain::{OwnerCheck, zeroize_string};

const NEEDED: &str = "This device still holds the 12 recovery words for your account. Write them on paper. Also link a second device: the words alone do not bring back your history.";
/// Shown on both forms that take the words, before the person starts.
pub(crate) const RESTORE_NEEDS: &str = "To get your history back, keep another of your devices online. To post again, a device or relay that has your channel must be online.";
const CONFIRMED: &str = "You confirmed your copy of the 12 recovery words, so PearTube does not show them any more.";
const GONE: &str = "PearTube cannot show your 12 recovery words on this device, and it cannot make them again. If you wrote words down, keep them, but do not rely on them alone. Link a second device now: the words alone do not bring back your history.";
const NOT_CHECKED: &str = "PearTube cannot check now if this device has your 12 recovery words.";
const NOT_CHECKED_LOCKED: &str =
    "Your vault is locked, so PearTube cannot check now if this device has your 12 recovery words. Unlock it first.";
const LOCKED: &str = "Unlock your vault first to see your 12 words.";
const NO_LOCK: &str = "Set a screen lock on this device to see your 12 words.";
const NOT_CONFIRMED: &str = "PearTube could not confirm that it is you. The words stay hidden.";
const NOT_READ: &str = "PearTube could not read the words. Try again.";
const NOT_HIDDEN: &str = "PearTube could not hide this window from screen capture. The words stay hidden.";

/// What the engine says about the words of the open account. A missing or new value is `NotChecked`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WordsBackup {
    Needed,
    Confirmed,
    /// The engine's "unknown": this device holds no words.
    Gone,
    #[default]
    NotChecked,
}

impl<'de> Deserialize<'de> for WordsBackup {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match Value::deserialize(deserializer)?.as_str() {
            Some("needed") => WordsBackup::Needed,
            Some("confirmed") => WordsBackup::Confirmed,
            Some("unknown") => WordsBackup::Gone,
            _ => WordsBackup::NotChecked,
        })
    }
}

/// The text for this state, and if the button that shows the words belongs under it.
/// `None` while the identity is not loaded.
pub fn state_text(backup: Option<WordsBackup>, locked: bool) -> Option<(&'static str, bool)> {
    Some(match backup? {
        WordsBackup::Needed if locked => (LOCKED, false),
        WordsBackup::Needed => (NEEDED, true),
        WordsBackup::Confirmed => (CONFIRMED, false),
        // Only an open vault can prove that the words are gone: a vault from 0.5.0 can hold them inside.
        WordsBackup::Gone | WordsBackup::NotChecked if locked => (NOT_CHECKED_LOCKED, false),
        WordsBackup::Gone => (GONE, false),
        WordsBackup::NotChecked => (NOT_CHECKED, false),
    })
}

/// The engine's answer. It has no `Clone`, its `Debug` hides the words, and dropping it overwrites them.
#[derive(Deserialize)]
pub struct RecoveryWords {
    mnemonic: String,
}

impl RecoveryWords {
    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.mnemonic.split_whitespace()
    }
}

impl std::fmt::Debug for RecoveryWords {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RecoveryWords(hidden)")
    }
}

impl Drop for RecoveryWords {
    fn drop(&mut self) {
        zeroize_string(&mut self.mnemonic);
    }
}

#[derive(Debug, Default)]
enum Phase {
    #[default]
    Hidden,
    /// macOS asks for Touch ID or the password.
    Asking,
    Fetching,
    Shown(RecoveryWords),
}

/// One request at a time to show the words. An answer for an older request is dropped.
#[derive(Debug, Default)]
pub struct WordsCard {
    phase: Phase,
    request: u64,
    message: Option<&'static str>,
}

impl WordsCard {
    /// Starts a request and returns its number. `None` while one is open.
    pub fn start(&mut self) -> Option<u64> {
        // Unique in the process: Settings makes a new card each time it opens.
        static NEXT: AtomicU64 = AtomicU64::new(1);
        if !matches!(self.phase, Phase::Hidden) {
            return None;
        }
        self.phase = Phase::Asking;
        self.request = NEXT.fetch_add(1, Ordering::Relaxed);
        self.message = None;
        Some(self.request)
    }

    /// The owner check ended. True: fetch the words now.
    pub fn checked(&mut self, request: u64, check: OwnerCheck, window_active: bool) -> bool {
        if self.request != request || !matches!(self.phase, Phase::Asking) {
            return false;
        }
        let fetch = check == OwnerCheck::Passed && window_active;
        self.message = match check {
            OwnerCheck::NoLock => Some(NO_LOCK),
            OwnerCheck::Failed => Some(NOT_CONFIRMED),
            OwnerCheck::Passed | OwnerCheck::Cancelled => None,
        };
        self.phase = if fetch { Phase::Fetching } else { Phase::Hidden };
        fetch
    }

    /// The engine answered; `None` when it had no words to give. `hide_window` takes the window out of
    /// screen capture. It runs before the words show, and they stay hidden when it returns false.
    pub fn answer(&mut self, request: u64, words: Option<RecoveryWords>, hide_window: impl FnOnce() -> bool) {
        if self.request != request || !matches!(self.phase, Phase::Fetching) {
            return;
        }
        (self.phase, self.message) = match words {
            Some(words) if hide_window() => (Phase::Shown(words), None),
            Some(_) => (Phase::Hidden, Some(NOT_HIDDEN)),
            None => (Phase::Hidden, Some(NOT_READ)),
        };
    }

    /// The person tapped Hide, the vault locked or another account opened: ends any request too.
    pub fn hide(&mut self) {
        self.phase = Phase::Hidden;
        self.message = None;
    }

    /// The Touch ID prompt itself takes the focus from the window, so a request that waits for it goes on.
    pub fn window_inactive(&mut self) {
        if matches!(self.phase, Phase::Fetching | Phase::Shown(_)) {
            self.hide();
        }
    }

    pub fn busy(&self) -> bool {
        matches!(self.phase, Phase::Asking | Phase::Fetching)
    }

    pub fn words(&self) -> Option<&RecoveryWords> {
        match &self.phase {
            Phase::Shown(words) => Some(words),
            _ => None,
        }
    }

    pub fn message(&self) -> Option<&'static str> {
        self.message
    }
}

/// True when the window is still out of screen capture and no card shows words. `card` is `None` when
/// Settings is closed.
pub fn window_can_return(hidden: bool, card: Option<&WordsCard>) -> bool {
    hidden && card.is_none_or(|card| card.words().is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    // The public BIP39 test vector.
    const VECTOR: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    fn words() -> Option<RecoveryWords> {
        let reply = serde_json::json!({ "mnemonic": VECTOR, "channelKey": "c", "accountKey": "k" });
        Some(serde_json::from_value(reply).expect("recoveryWords reply"))
    }

    fn fetching() -> (WordsCard, u64) {
        let mut card = WordsCard::default();
        let request = card.start().expect("a free card");
        assert!(card.checked(request, OwnerCheck::Passed, true));
        (card, request)
    }

    fn shown() -> WordsCard {
        let (mut card, request) = fetching();
        card.answer(request, words(), || true);
        assert_eq!(card.words().expect("shown").iter().collect::<Vec<_>>().join(" "), VECTOR);
        card
    }

    #[test]
    fn each_state_has_its_text_and_only_needed_has_the_button() {
        use WordsBackup::*;
        for (backup, locked, expected) in [
            (None, false, None),
            (None, true, None),
            (Some(Needed), false, Some((NEEDED, true))),
            (Some(Needed), true, Some((LOCKED, false))),
            (Some(Confirmed), false, Some((CONFIRMED, false))),
            (Some(Confirmed), true, Some((CONFIRMED, false))),
            (Some(Gone), false, Some((GONE, false))),
            (Some(Gone), true, Some((NOT_CHECKED_LOCKED, false))),
            (Some(NotChecked), false, Some((NOT_CHECKED, false))),
            (Some(NotChecked), true, Some((NOT_CHECKED_LOCKED, false))),
        ] {
            assert_eq!(state_text(backup, locked), expected, "{backup:?}, locked {locked}");
        }
    }

    #[test]
    fn a_value_this_app_does_not_know_never_means_gone() {
        for (json, expected) in [
            (r#""needed""#, WordsBackup::Needed),
            (r#""confirmed""#, WordsBackup::Confirmed),
            (r#""unknown""#, WordsBackup::Gone),
            (r#""later""#, WordsBackup::NotChecked),
            ("null", WordsBackup::NotChecked),
            ("7", WordsBackup::NotChecked),
        ] {
            assert_eq!(serde_json::from_str::<WordsBackup>(json).expect(json), expected, "{json}");
        }
    }

    #[test]
    fn only_a_passed_check_fetches_the_words() {
        for (check, active, fetch, message) in [
            (OwnerCheck::Passed, true, true, None),
            (OwnerCheck::NoLock, true, false, Some("Set a screen lock on this device to see your 12 words.")),
            (OwnerCheck::Passed, false, false, None),
            (OwnerCheck::Cancelled, true, false, None),
            (OwnerCheck::Failed, true, false, Some(NOT_CONFIRMED)),
        ] {
            let mut card = WordsCard::default();
            let request = card.start().expect("a free card");
            assert!(card.start().is_none(), "one request at a time");
            assert_eq!(card.checked(request, check, active), fetch, "{check:?}, active {active}");
            assert_eq!(card.busy(), fetch, "{check:?}, active {active}");
            assert_eq!(card.message(), message, "{check:?}, active {active}");
            assert!(card.words().is_none());
        }
    }

    #[test]
    fn a_check_that_did_not_pass_never_leads_to_the_words() {
        for check in [OwnerCheck::Cancelled, OwnerCheck::Failed, OwnerCheck::NoLock] {
            let mut card = WordsCard::default();
            let request = card.start().expect("a free card");
            assert!(!card.checked(request, check, true), "{check:?} fetches nothing");
            card.answer(request, words(), || true);
            assert!(card.words().is_none(), "{check:?} shows nothing, also when an answer comes");
        }
    }

    // `show_recovery_words` in app.rs calls the engine only when `checked` returns true.
    #[test]
    fn a_check_that_did_not_pass_calls_no_engine_and_keeps_the_button() {
        for (check, message) in
            [(OwnerCheck::NoLock, Some(NO_LOCK)), (OwnerCheck::Cancelled, None), (OwnerCheck::Failed, Some(NOT_CONFIRMED))]
        {
            let mut calls = Vec::new();
            let mut card = WordsCard::default();
            let request = card.start().expect("a free card");
            if card.checked(request, check, true) {
                calls.push("recoveryWords");
            }
            assert!(calls.is_empty(), "{check:?} calls {calls:?}");
            assert_eq!((card.busy(), card.message()), (false, message), "{check:?}");
            assert_eq!(state_text(Some(WordsBackup::Needed), false), Some((NEEDED, true)));
            assert!(card.start().is_some(), "the button works again after {check:?}");
        }
    }

    #[test]
    fn each_show_needs_its_own_passed_check() {
        let mut card = shown();
        card.hide();
        let request = card.start().expect("a free card");
        card.answer(request, words(), || true);
        assert!(card.words().is_none(), "the earlier check does not count");
        assert!(!card.checked(request, OwnerCheck::Cancelled, true));
    }

    #[test]
    fn the_words_show_only_in_a_window_hidden_from_capture() {
        let (mut card, request) = fetching();
        card.answer(request, words(), || false);
        assert!(card.words().is_none());
        assert_eq!((card.busy(), card.message()), (false, Some(NOT_HIDDEN)));

        // A discarded answer leaves the window as it is.
        let (mut card, request) = fetching();
        card.hide();
        card.answer(request, words(), || panic!("nothing to show"));
    }

    #[test]
    fn the_window_returns_to_capture_only_after_the_words_are_gone() {
        assert!(!window_can_return(true, Some(&shown())), "the words are on the screen");
        for event in [WordsCard::hide as fn(&mut WordsCard), WordsCard::window_inactive] {
            let mut card = shown();
            event(&mut card);
            assert!(window_can_return(true, Some(&card)));
        }
        assert!(window_can_return(true, None), "Settings closed");
        assert!(!window_can_return(false, None), "the window was never hidden");
    }

    #[test]
    fn each_drop_event_hides_the_words_and_discards_a_late_answer() {
        let events: [(&str, fn(&mut WordsCard)); 2] =
            [("hide", WordsCard::hide), ("window inactive", WordsCard::window_inactive)];
        for (name, event) in events {
            let mut card = shown();
            event(&mut card);
            assert!(card.words().is_none(), "{name} hides the words");

            let (mut card, request) = fetching();
            event(&mut card);
            card.answer(request, words(), || true);
            assert!(card.words().is_none(), "{name} discards a late answer");
        }
    }

    #[test]
    fn the_prompt_can_take_the_focus_but_a_lock_or_account_change_ends_the_request() {
        let mut card = WordsCard::default();
        let request = card.start().expect("a free card");
        card.window_inactive();
        assert!(card.checked(request, OwnerCheck::Passed, true));

        let mut card = WordsCard::default();
        let request = card.start().expect("a free card");
        card.hide();
        assert!(!card.checked(request, OwnerCheck::Passed, true));
    }

    #[test]
    fn an_answer_for_a_closed_card_is_not_shown_and_a_failed_one_says_so() {
        let (_closed, old) = fetching();
        let (mut card, request) = fetching();
        card.answer(old, words(), || true);
        assert!(card.words().is_none(), "the answer for the closed Settings");
        card.answer(request, None, || true);
        assert_eq!((card.busy(), card.message()), (false, Some(NOT_READ)));
    }

    #[test]
    fn debug_output_holds_no_words() {
        let text = format!("{:?} {:?}", shown(), words());
        assert!(text.contains("hidden"), "{text}");
        assert!(!text.contains("abandon") && !text.contains("about"), "the words are in the Debug output");
    }
}
