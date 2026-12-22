//! The tests of `src/observing.rs`, on a development host.
//!
//! The library builds only for Android (JNI, the surfaces of MediaCodec), so
//! no host can run its unit tests. `src/observing.rs` has no Android type:
//! this target compiles that one file and runs the tests in it.
//!
//! Run: `cargo test --locked --manifest-path android/native/Cargo.toml --test observing`

// The library uses the parts of the file that these tests do not.
#[allow(dead_code)]
#[path = "../src/observing.rs"]
mod observing;
