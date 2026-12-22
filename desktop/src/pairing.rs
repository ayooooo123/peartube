//! Mac pairing ownership is independent of the currently displayed welcome page.

use futures_channel::oneshot;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WelcomeMode {
    #[default]
    Choice,
    ShowRecoveryPhrase,
    LinkDevice,
    RecoveryPhrase,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct PairOperation(u64);

#[derive(Default)]
pub struct Pairing {
    next: u64,
    active: Option<PairOperation>,
    // Only the link at the head of LINKS can be waiting on a manual operation.
    waiting: Option<oneshot::Sender<()>>,
}

impl Pairing {
    pub fn busy(&self) -> bool {
        self.active.is_some()
    }

    pub fn begin(&mut self) -> Option<PairOperation> {
        if self.busy() {
            return None;
        }
        self.next += 1;
        self.active = Some(PairOperation(self.next));
        self.active
    }

    pub fn begin_link(&mut self) -> Result<PairOperation, oneshot::Receiver<()>> {
        self.begin().ok_or_else(|| {
            let (ready, wait) = oneshot::channel();
            self.waiting = Some(ready);
            wait
        })
    }

    pub fn finish(&mut self, operation: PairOperation) -> bool {
        if self.active != Some(operation) {
            return false;
        }
        self.active = None;
        if let Some(ready) = self.waiting.take() {
            let _ = ready.send(());
        }
        true
    }

    /// Both Back and Escape leave a running request and its approval UI in place.
    pub fn back(&self, mode: WelcomeMode) -> Option<WelcomeMode> {
        if self.busy() {
            return None;
        }
        match mode {
            WelcomeMode::Choice => None,
            WelcomeMode::LinkDevice | WelcomeMode::ShowRecoveryPhrase => Some(WelcomeMode::Choice),
            WelcomeMode::RecoveryPhrase => Some(WelcomeMode::LinkDevice),
        }
    }
}

// A successful RPC can still request a reopen, or refer to a different
// channel. Never publish that result as a completed account switch.
pub fn verify_claim(
    claim: &serde_json::Value,
    opened: &str,
    invited: &str,
    vault_channel: Option<&str>,
) -> Result<(), String> {
    if claim["claimed"] != true || claim["reopenNeeded"] != false {
        return Err("The account did not finish linking. Retry with your phrase or a new invite.".into());
    }
    if opened.is_empty()
        || !claim["channel"].as_str().is_some_and(|key| key.eq_ignore_ascii_case(opened))
        || (!invited.is_empty() && !invited.eq_ignore_ascii_case(opened))
        || vault_channel.is_some_and(|key| !key.eq_ignore_ascii_case(opened))
    {
        return Err("The linked channel does not match. Check your recovery phrase or request a new invite.".into());
    }
    Ok(())
}

pub fn verify_upload_import(report: &serde_json::Value, source: &str) -> Result<(), String> {
    let Some(failed) = report["failed"].as_u64() else {
        return Err("Cannot confirm whether all uploads were imported. Retry the import.".into());
    };
    if failed > 0 {
        // Worker error details can contain private paths and channel IDs.
        return Err(format!("Upload import incomplete ({failed} failed). Retry to import the remaining uploads."));
    }
    if source.is_empty() || report["importedChannel"].as_str() != Some(source) {
        return Err("Cannot confirm the original upload channel was imported. Retry the import.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_uploads_are_not_success_even_when_the_worker_replies() {
        let partial = serde_json::json!({"migrated": 1, "failed": 2, "errors": ["private path", "private channel"]});
        let source = "a".repeat(64);
        let message = verify_upload_import(&partial, &source).unwrap_err();
        assert!(message.contains('2') && !message.contains("private"));
        assert!(verify_upload_import(&serde_json::json!({"migrated": 0}), &source).is_err());
        assert!(verify_upload_import(&serde_json::json!({"failed": 0}), &source).is_err());
        let report = serde_json::json!({"migrated": 2, "skipped": 1, "failed": 0, "importedChannel": source});
        assert!(verify_upload_import(&report, &"b".repeat(64)).is_err());
        assert!(verify_upload_import(&report, &source).is_ok());
    }

    #[test]
    fn only_a_completed_claim_for_the_opened_account_can_finish_recovery() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let mut reply = serde_json::json!({ "claimed": true, "reopenNeeded": false, "channel": a });
        assert!(verify_claim(&reply, &a, "", Some(&a)).is_ok());
        assert!(verify_claim(&reply, &a, &a, None).is_ok());
        assert!(verify_claim(&reply, &a, "", Some(&b)).is_err());
        assert!(verify_claim(&reply, &a, &b, None).is_err());
        assert!(verify_claim(&reply, &b, "", None).is_err());
        reply["claimed"] = false.into();
        assert!(verify_claim(&reply, &a, "", None).is_err());
        reply["claimed"] = true.into();
        reply["reopenNeeded"] = true.into();
        assert!(verify_claim(&reply, &a, "", None).is_err());
    }

    #[test]
    fn welcome_navigation_cannot_release_a_manual_pair_or_its_successor() {
        let mut pairing = Pairing::default();
        let manual = pairing.begin().expect("manual A");
        let mut queued = pairing.begin_link().err().expect("B waits for A");
        for page in [WelcomeMode::LinkDevice, WelcomeMode::RecoveryPhrase, WelcomeMode::ShowRecoveryPhrase] {
            assert_eq!(pairing.back(page), None);
            assert_eq!(queued.try_recv(), Ok(None));
        }
        assert!(pairing.finish(manual));
        assert_eq!(queued.try_recv(), Ok(Some(())));
        let link = pairing.begin_link().ok().expect("B may start");
        assert!(!pairing.finish(manual), "a late reply for A must not release B");
        assert!(pairing.begin().is_none());
        assert!(pairing.finish(link));
        assert_eq!(pairing.back(WelcomeMode::LinkDevice), Some(WelcomeMode::Choice));
        assert_eq!(pairing.back(WelcomeMode::RecoveryPhrase), Some(WelcomeMode::LinkDevice));
    }
}
