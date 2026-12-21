//! When the app reloads its library after the engine's `update` events. The engine sends one every
//! 2 s while any peer is connected: keep-alive bytes count as traffic (worklet/worker.js,
//! `transferTimer`). A reload costs it a full catalog listing, so an idle app must not answer each.

#![forbid(unsafe_code)]

use std::time::{Duration, Instant};

const FASTEST: Duration = Duration::from_secs(2);
const SLOWEST: Duration = Duration::from_secs(16);

/// Paces the library reloads that engine `update` events ask for. Each reload that finds nothing
/// new doubles the gap to the next one, up to 16 s; one that finds something, or the window coming
/// back, ends the wait. While nobody watches, updates only leave the library marked stale.
#[derive(Debug, Default)]
pub struct RefreshPace {
    pending: bool,
    /// The last reload and the gap to keep after it. `None`: the next update reloads at once.
    last: Option<(Instant, Duration)>,
}

impl RefreshPace {
    /// The engine reported an update: the library on screen may be stale.
    pub fn update(&mut self) {
        self.pending = true;
    }

    /// The window came back, or the engine named a real change: a stale library is due now.
    pub fn hurry(&mut self) {
        self.last = None;
    }

    /// How long until the library must be reloaded, or `None` while nothing asks for it.
    /// `watched`: the window can be seen, or music plays from the library.
    pub fn due_in(&self, now: Instant, watched: bool) -> Option<Duration> {
        (self.pending && watched)
            .then(|| self.last.map_or(Duration::ZERO, |(at, gap)| (at + gap).saturating_duration_since(now)))
    }

    /// The library was reloaded; `changed` tells whether that brought anything new.
    pub fn reloaded(&mut self, now: Instant, changed: bool) {
        self.pending = false;
        self.last = match self.last {
            _ if changed => None,
            Some((_, gap)) => Some((now, (gap * 2).min(SLOWEST))),
            None => Some((now, FASTEST)),
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `secs` seconds in which the engine reports an update every 2 s, as it does whenever
    /// any peer is connected, and returns when the library was reloaded.
    fn reloads(
        pace: &mut RefreshPace,
        from: Instant,
        secs: u64,
        watched: bool,
        changed: impl Fn(u64) -> bool,
    ) -> Vec<u64> {
        let mut at = Vec::new();
        for s in 0..secs {
            let now = from + Duration::from_secs(s);
            if s % 2 == 0 {
                pace.update();
            }
            if pace.due_in(now, watched) == Some(Duration::ZERO) {
                pace.reloaded(now, changed(s));
                at.push(s);
            }
        }
        at
    }

    #[test]
    fn a_hidden_window_never_reloads_for_keepalive_updates() {
        let mut pace = RefreshPace::default();
        let at = reloads(&mut pace, Instant::now(), 600, false, |_| false);
        assert_eq!(at, Vec::<u64>::new());
    }

    #[test]
    fn a_visible_idle_window_reloads_at_most_every_16_seconds() {
        let mut pace = RefreshPace::default();
        let at = reloads(&mut pace, Instant::now(), 600, true, |_| false);
        assert!(at.len() <= 41, "{} reloads in 10 idle minutes: {at:?}", at.len());
        assert!(at.windows(2).all(|w| w[1] - w[0] <= 16), "an update waited over 16 s: {at:?}");
    }

    #[test]
    fn a_window_that_returns_reloads_at_once_and_only_if_something_happened() {
        let start = Instant::now();
        let mut pace = RefreshPace::default();
        reloads(&mut pace, start, 120, true, |_| false);
        let hidden = start + Duration::from_secs(120);
        pace.reloaded(hidden, false);
        assert_eq!(pace.due_in(hidden, false), None);
        pace.hurry();
        assert_eq!(pace.due_in(hidden, true), None, "nothing happened while it was hidden");

        pace.update();
        assert_eq!(pace.due_in(hidden, false), None, "still hidden");
        pace.hurry();
        assert_eq!(pace.due_in(hidden, true), Some(Duration::ZERO));
    }

    #[test]
    fn a_changing_library_keeps_reloading_on_every_update() {
        let start = Instant::now();
        let mut pace = RefreshPace::default();
        // Idle long enough to reach the slowest pace, then a sync or download starts.
        reloads(&mut pace, start, 300, true, |_| false);
        let at = reloads(&mut pace, start + Duration::from_secs(300), 60, true, |_| true);
        assert!(at[0] <= 16, "the first change took {} s", at[0]);
        assert!(at.windows(2).all(|w| w[1] - w[0] == 2), "{at:?}");
    }
}
