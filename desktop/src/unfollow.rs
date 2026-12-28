//! Changes of the followed channels by the person, one at a time. The engine takes each deletion before that channel
//! leaves this Mac, so a stop in between does not lose the unfollow, and a deletion that it refused changes nothing.

use serde_json::Value;
use tokio::sync::{Mutex, MutexGuard};

use crate::personal_files::forget_held;
use crate::settings::SourceSpec;

/// The text that the engine gives for the same fault.
pub const ACCOUNT_CHANGED: &str = "Account changed since the write began";

static CHANGES: Mutex<()> = Mutex::const_new(());

/// Waits for the changes that were asked for earlier. Do not hold it across `unfollow`, `follow` or `save`: they take it.
pub async fn one_at_a_time() -> MutexGuard<'static, ()> {
    CHANGES.lock().await
}

/// What a change needs from the app and its engine.
#[allow(async_fn_in_trait)]
pub trait Follows {
    /// The seal key of the account that the app held when the person asked, empty when it knew none.
    fn owner(&self) -> &str;
    /// The followed channels as they are now.
    fn followed(&mut self) -> Result<Vec<SourceSpec>, String>;
    /// Takes one channel off this Mac: memory and settings file. `pending` counts the writes that wait for the account.
    fn remove(&mut self, key: &str, pending: Option<u64>) -> Result<(), String>;
    /// Puts one channel on this Mac: memory and settings file.
    fn add(&mut self, source: &SourceSpec);
    async fn has_account(&mut self) -> Result<bool, String>;
    /// The seal key of the account that the engine holds now.
    async fn engine_owner(&mut self) -> Result<String, String>;
    /// Deletes an account record. The engine refuses it when `owner` is not its account.
    async fn delete(&mut self, record: &str) -> Result<Value, String>;
    async fn put(&mut self, source: &SourceSpec);
    async fn engine_add(&mut self, source: &SourceSpec);
    async fn engine_remove(&mut self, key: &str);
}

fn has(list: &[SourceSpec], key: &str) -> bool {
    list.iter().any(|s| s.key.eq_ignore_ascii_case(key))
}

/// The channels of `prev` that `next` no longer has.
pub fn dropped(prev: &[SourceSpec], next: &[SourceSpec]) -> Vec<String> {
    prev.iter().filter(|old| !has(next, &old.key)).map(|old| old.key.clone()).collect()
}

/// Unfollows one channel. False when it was already gone, and then nothing was sent.
pub async fn unfollow(app: &mut impl Follows, key: &str) -> Result<bool, String> {
    let _one = one_at_a_time().await;
    if !has(&app.followed()?, key) {
        return Ok(false);
    }
    take_out(app, &[key.to_string()]).await?;
    Ok(true)
}

/// Follows one channel. An unfollow that was asked for earlier ends first, also in the engine.
pub async fn follow(app: &mut impl Follows, source: &SourceSpec) {
    let _one = one_at_a_time().await;
    app.engine_add(source).await;
    app.add(source);
    app.put(source).await;
}

/// Saves the channels of the Settings form. `read` is what was followed when the form was filled, `form` is what it
/// holds now. `commit` gets the new list and saves it with the other settings, only after every deletion was taken.
pub async fn save<A: Follows>(
    app: &mut A,
    read: &[SourceSpec],
    form: &[SourceSpec],
    commit: impl FnOnce(&mut A, Vec<SourceSpec>) -> Result<(), String>,
) -> Result<(), String> {
    let _one = one_at_a_time().await;
    let removed = dropped(read, form);
    let now = app.followed()?;
    let gone: Vec<String> = removed.iter().filter(|key| has(&now, key)).cloned().collect();
    take_out(app, &gone).await?;
    match same_account(app).await {
        // The person must be able to correct the settings of an engine that did not start.
        Err(err) if err != ACCOUNT_CHANGED && gone.is_empty() => {}
        checked => checked?,
    }
    let mut now = app.followed()?;
    now.retain(|s| !removed.iter().any(|key| key.eq_ignore_ascii_case(&s.key)));
    commit(app, merged(read, form, now))
}

/// `now` with what the person added in the form. A channel that left while the form was open stays away.
fn merged(read: &[SourceSpec], form: &[SourceSpec], now: Vec<SourceSpec>) -> Vec<SourceSpec> {
    let mut next = now;
    for source in form {
        if let Some(cur) = next.iter_mut().find(|s| s.key.eq_ignore_ascii_case(&source.key)) {
            if !source.alias.is_empty() {
                cur.alias = source.alias.clone();
            }
        } else if !has(read, &source.key) {
            next.push(source.clone());
        }
    }
    next.sort_by_key(|s| form.iter().position(|f| f.key.eq_ignore_ascii_case(&s.key)).unwrap_or(usize::MAX));
    next
}

async fn same_account(app: &mut impl Follows) -> Result<(), String> {
    if app.owner().is_empty() {
        return Ok(());
    }
    let now = app.engine_owner().await?;
    if now == app.owner() { Ok(()) } else { Err(ACCOUNT_CHANGED.into()) }
}

/// Each channel leaves as soon as its own deletion is taken. A Mac without an account has nothing to delete there, and
/// an engine may refuse the call, so its channels go at once.
async fn take_out(app: &mut impl Follows, gone: &[String]) -> Result<(), String> {
    let in_account = !gone.is_empty() && app.has_account().await?;
    for key in gone {
        let record = format!("source:{}", key.to_ascii_lowercase());
        let mut pending = None;
        if in_account && key.len() == 64 {
            let res = app.delete(&record).await?;
            if res["queued"].as_bool() == Some(true) {
                pending = res["pendingCount"].as_u64();
            }
        }
        same_account(app).await?;
        forget_held(&record);
        app.remove(key, pending)?;
        app.engine_remove(key).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use futures_channel::oneshot;
    use futures_executor::block_on;
    use serde_json::{Value, json};

    use super::{ACCOUNT_CHANGED, Follows, dropped, follow, save, unfollow};
    use crate::settings::SourceSpec;

    fn source(key: &str) -> SourceSpec {
        SourceSpec { key: key.into(), ..Default::default() }
    }

    fn key(c: &str) -> String {
        c.repeat(64)
    }

    /// One Mac and its engine. Two actions can share it.
    struct Mac {
        sources: RefCell<Vec<SourceSpec>>,
        log: RefCell<Vec<String>>,
        account: Cell<bool>,
        engine_owner: RefCell<&'static str>,
        /// The engine moves to account B after this log line.
        switch_after: RefCell<String>,
        refuse: RefCell<String>,
        /// The next deletion waits for this.
        gate: RefCell<Option<oneshot::Receiver<()>>>,
    }

    impl Mac {
        fn with(keys: &[&str]) -> Self {
            Mac {
                sources: RefCell::new(keys.iter().map(|k| source(&key(k))).collect()),
                log: RefCell::default(),
                account: Cell::new(true),
                engine_owner: RefCell::new("A"),
                switch_after: RefCell::default(),
                refuse: RefCell::default(),
                gate: RefCell::default(),
            }
        }

        fn note(&self, line: String) {
            if *self.switch_after.borrow() == line {
                *self.engine_owner.borrow_mut() = "B";
            }
            self.log.borrow_mut().push(line);
        }

        fn keys(&self) -> Vec<String> {
            self.sources.borrow().iter().map(|s| s.key.clone()).collect()
        }

        fn log(&self) -> Vec<String> {
            self.log.borrow().clone()
        }
    }

    /// An action that the person started while the app held account A.
    struct Action<'a>(&'a Mac);

    impl Follows for Action<'_> {
        fn owner(&self) -> &str {
            "A"
        }
        fn followed(&mut self) -> Result<Vec<SourceSpec>, String> {
            Ok(self.0.sources.borrow().clone())
        }
        fn remove(&mut self, key: &str, _pending: Option<u64>) -> Result<(), String> {
            self.0.sources.borrow_mut().retain(|s| s.key != key);
            self.0.note(format!("remove {}", &key[..1]));
            Ok(())
        }
        fn add(&mut self, source: &SourceSpec) {
            self.0.sources.borrow_mut().push(source.clone());
            self.0.note(format!("add {}", &source.key[..1]));
        }
        async fn has_account(&mut self) -> Result<bool, String> {
            Ok(self.0.account.get())
        }
        async fn engine_owner(&mut self) -> Result<String, String> {
            Ok(self.0.engine_owner.borrow().to_string())
        }
        async fn delete(&mut self, record: &str) -> Result<Value, String> {
            let gate = self.0.gate.borrow_mut().take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            let key = record.strip_prefix("source:").expect("a channel record");
            if *self.0.engine_owner.borrow() != self.owner() {
                return Err(ACCOUNT_CHANGED.into());
            }
            if *self.0.refuse.borrow() == key {
                return Err("no answer".into());
            }
            self.0.note(format!("delete {}", &key[..1]));
            Ok(json!({}))
        }
        async fn put(&mut self, source: &SourceSpec) {
            self.0.note(format!("put {}", &source.key[..1]));
        }
        async fn engine_add(&mut self, _source: &SourceSpec) {}
        async fn engine_remove(&mut self, _key: &str) {}
    }

    /// A Settings save that ends with the channels `form`. Returns the result and whether the settings were saved.
    fn save_form(mac: &Mac, read: &[&str], form: &[&str]) -> (Result<(), String>, bool) {
        let list = |keys: &[&str]| keys.iter().map(|k| source(&key(k))).collect::<Vec<_>>();
        let mut saved = false;
        let result = block_on(save(&mut Action(mac), &list(read), &list(form), |app, next| {
            *app.0.sources.borrow_mut() = next;
            saved = true;
            Ok(())
        }));
        (result, saved)
    }

    #[test]
    fn an_account_switch_between_two_deletions_stops_the_save() {
        // The switch lands right after the first deletion, or after the first channel left.
        for (at, log, left) in [
            ("delete a", vec!["delete a"], vec![key("a"), key("b")]),
            ("remove a", vec!["delete a", "remove a"], vec![key("b")]),
        ] {
            let mac = Mac::with(&["a", "b"]);
            *mac.switch_after.borrow_mut() = at.into();
            let (result, saved) = save_form(&mac, &["a", "b"], &[]);
            assert_eq!(result, Err(ACCOUNT_CHANGED.to_string()), "{at}");
            assert!(!saved, "{at}");
            assert_eq!(mac.log(), log, "{at}");
            assert_eq!(mac.keys(), left, "{at}");
        }
    }

    #[test]
    fn a_follow_made_while_an_unfollow_waits_stays_and_is_put_last() {
        let mac = Mac::with(&["a"]);
        let (release, gate) = oneshot::channel();
        *mac.gate.borrow_mut() = Some(gate);
        let (mut first, mut second) = (Action(&mac), Action(&mac));
        let (a, again) = (key("a"), source(&key("a")));
        let (removed, (), ()) = block_on(async {
            futures_util::join!(unfollow(&mut first, &a), follow(&mut second, &again), async {
                assert!(mac.log().is_empty(), "the follow did not wait");
                release.send(()).expect("the unfollow waits");
            })
        });
        assert_eq!(removed, Ok(true));
        assert_eq!(mac.log(), ["delete a", "remove a", "add a", "put a"]);
        assert_eq!(mac.keys(), [key("a")]);
    }

    #[test]
    fn a_refused_deletion_keeps_only_its_own_channel() {
        let mac = Mac::with(&["a", "b"]);
        *mac.refuse.borrow_mut() = key("b");
        let (result, saved) = save_form(&mac, &["a", "b"], &["c"]);
        assert_eq!(result, Err("no answer".to_string()));
        assert!(!saved);
        assert_eq!(mac.keys(), [key("b")]);
    }

    #[test]
    fn a_second_tap_sends_nothing() {
        let mac = Mac::with(&["a"]);
        let (mut first, mut second) = (Action(&mac), Action(&mac));
        let a = key("a");
        let taps = block_on(async { futures_util::join!(unfollow(&mut first, &a), unfollow(&mut second, &a)) });
        assert_eq!(taps, (Ok(true), Ok(false)));
        assert_eq!(mac.log(), ["delete a", "remove a"]);
    }

    #[test]
    fn a_save_keeps_later_follows_and_brings_no_unfollowed_channel_back() {
        // Since the form was read with a, b and c: b was unfollowed and d followed. The form removes a and adds e.
        let mac = Mac::with(&["a", "c", "d"]);
        let (result, saved) = save_form(&mac, &["a", "b", "c"], &["b", "c", "e"]);
        assert_eq!((result, saved), (Ok(()), true));
        assert_eq!(mac.keys(), [key("c"), key("e"), key("d")]);
        assert_eq!(mac.log(), ["delete a", "remove a"]);
    }

    #[test]
    fn a_mac_without_an_account_removes_at_once() {
        let mac = Mac::with(&["a"]);
        mac.account.set(false);
        assert_eq!(block_on(unfollow(&mut Action(&mac), &key("a"))), Ok(true));
        assert_eq!(mac.log(), ["remove a"]);
    }

    #[test]
    fn only_a_channel_that_is_gone_counts_as_dropped() {
        let gone = dropped(&[source("AB"), source("cd")], &[source("ab"), source("ef")]);
        assert_eq!(gone, ["cd"]);
    }
}
