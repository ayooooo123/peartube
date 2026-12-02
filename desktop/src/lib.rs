//! PearTube's Mac app without its UI: the Bare worklet that runs the relay's
//! P2P core on this machine, the settings it joins with, and the MIDI bank.
//! The GPUI window (src/main.rs) and test/desktop.e2e.js's smoke example both
//! drive it. Android has its own app in android/.

pub mod api;
pub mod catalog;
pub mod catalog_shelves;
pub mod external_api;
pub mod keychain;
pub mod liked_songs;
pub mod mini_drag;
pub mod playback;
pub mod playback_continuity;
pub mod search_rank;
pub mod settings;
#[forbid(unsafe_code)]
pub mod soundfont;
#[forbid(unsafe_code)]
pub mod thumbhash;
pub mod video_queue;
pub mod worker;
