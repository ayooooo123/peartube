//! Draws the two halves of a library reload. The engine can answer about the account long after the titles.

#![forbid(unsafe_code)]

/// Draws each half when its answer is there, and ends when both are drawn.
pub async fn draw_each<L, A>(
    library: impl Future<Output = L>,
    draw_library: impl FnOnce(L),
    account: impl Future<Output = A>,
    draw_account: impl FnOnce(A),
) {
    futures_util::join!(async { draw_library(library.await) }, async {
        draw_account(account.await)
    });
}

#[cfg(test)]
mod tests {
    use std::future::{pending, ready};

    use futures_util::FutureExt;

    use super::draw_each;

    #[test]
    fn titles_are_drawn_while_the_account_has_not_answered() {
        let mut drawn = None;
        let ended = draw_each(
            ready(vec!["a title"; 141]),
            |titles| drawn = Some(titles.len()),
            pending::<()>(),
            |()| {},
        )
        .now_or_never();

        assert_eq!(drawn, Some(141), "the titles wait for the account");
        assert!(ended.is_none(), "the reload ended before the account");
    }

    #[test]
    fn the_account_is_drawn_when_the_library_fails() {
        let (mut failed, mut drawn) = (false, None);
        let ended = draw_each(
            ready(Err::<(), _>("no titles")),
            |titles| failed = titles.is_err(),
            ready("account"),
            |account| drawn = Some(account),
        )
        .now_or_never();

        assert!(failed, "the error is not shown");
        assert_eq!(drawn, Some("account"));
        assert!(ended.is_some());
    }
}
