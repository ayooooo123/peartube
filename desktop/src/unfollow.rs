//! Unfollows channels. The engine takes each deletion before the channel leaves this Mac, so a stop in between does not
//! lose the unfollow, and a deletion that the engine did not take changes nothing here.

use serde_json::Value;

use crate::personal_files::forget_held;
use crate::settings::SourceSpec;
use crate::worker::Worker;

/// The channels of `prev` that `next` no longer has.
pub fn dropped(prev: &[SourceSpec], next: &[SourceSpec]) -> Vec<String> {
    prev.iter()
        .filter(|old| !next.iter().any(|new| new.key.eq_ignore_ascii_case(&old.key)))
        .map(|old| old.key.clone())
        .collect()
}

/// `account_first` with the engine. A Mac without an account has nothing to delete there, and an engine may refuse the
/// call, so its channels go at once.
pub async fn unfollow<R>(w: &Worker, channels: &[String], remove: impl FnOnce(Option<u64>) -> R) -> Result<R, String> {
    let in_account = !channels.is_empty() && w.identity(false).await?.mnemonic_set;
    let channels = if in_account { channels } else { &[] };
    account_first(channels, async |key: String| w.account_delete(&key).await, remove).await
}

/// Gives the deletion of each channel to `delete`, then runs `remove`, which takes the channels off this Mac. `remove`
/// gets the count of writes that wait for the account, if the engine told one.
async fn account_first<R>(
    channels: &[String],
    mut delete: impl AsyncFnMut(String) -> Result<Value, String>,
    remove: impl FnOnce(Option<u64>) -> R,
) -> Result<R, String> {
    let keys = || channels.iter().filter(|c| c.len() == 64).map(|c| format!("source:{}", c.to_ascii_lowercase()));
    let mut pending = None;
    for key in keys() {
        let res = delete(key).await?;
        if res["queued"].as_bool() == Some(true) {
            pending = res["pendingCount"].as_u64().or(pending);
        }
    }
    for key in keys() {
        forget_held(&key);
    }
    Ok(remove(pending))
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use futures_executor::block_on;
    use serde_json::json;

    use super::{account_first, dropped};
    use crate::settings::SourceSpec;

    fn source(key: &str) -> SourceSpec {
        SourceSpec { key: key.into(), ..Default::default() }
    }

    #[test]
    fn the_account_gets_every_deletion_before_the_channels_leave_this_mac() {
        let channels = ["AB".repeat(32), "cd".repeat(32)];
        let calls = RefCell::new(Vec::new());
        let removed = block_on(account_first(
            &channels,
            async |key| {
                calls.borrow_mut().push(key);
                Ok(json!({ "queued": true, "pendingCount": 2 }))
            },
            |pending| {
                calls.borrow_mut().push("removed".into());
                pending
            },
        ));
        assert_eq!(removed, Ok(Some(2)));
        let want = [format!("source:{}", "ab".repeat(32)), format!("source:{}", "cd".repeat(32)), "removed".into()];
        assert_eq!(calls.into_inner(), want);
    }

    #[test]
    fn a_deletion_that_the_engine_refuses_removes_nothing() {
        let channels = ["ab".repeat(32), "cd".repeat(32)];
        let refused = "cd".repeat(32);
        let result = block_on(account_first(
            &channels,
            async |key| if key.ends_with(&refused) { Err("no answer".to_string()) } else { Ok(json!({})) },
            |_| panic!("a channel left this Mac without its deletion"),
        ));
        assert_eq!(result, Err::<(), _>("no answer".to_string()));
    }

    #[test]
    fn only_a_channel_that_is_gone_counts_as_dropped() {
        let gone = dropped(&[source("AB"), source("cd")], &[source("ab"), source("ef")]);
        assert_eq!(gone, ["cd"]);
    }
}
