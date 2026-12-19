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

#[cfg(test)]
mod tests {
    use super::*;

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
