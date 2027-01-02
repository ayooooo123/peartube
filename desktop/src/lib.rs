//! PearTube's Mac app without its UI: the Bare worklet that runs the relay's
//! P2P core on this machine, the settings it joins with, and the MIDI bank.
//! The GPUI window (src/main.rs) and test/desktop.e2e.js's smoke example both
//! drive it. Android has its own app in android/.

pub mod api;
pub mod catalog;
pub mod catalog_shelves;
mod engine_folders;
pub mod external_api;
pub mod external_dto_gen;
pub mod ipc_routes_gen;
pub mod ipc_schema {
    include!(concat!(env!("OUT_DIR"), "/peartube_ipc_schema.rs"));
}
pub mod ipc_hrpc {
    include!(concat!(env!("OUT_DIR"), "/peartube_ipc_hrpc.rs"));
}
pub mod keychain;
#[forbid(unsafe_code)]
pub mod library_reload;
pub mod liked_songs;
pub mod media_source;
pub mod mini_drag;
pub mod playback;
pub mod playback_continuity;
#[forbid(unsafe_code)]
pub mod refresh_pace;
#[forbid(unsafe_code)]
pub mod personal_files;
pub mod search_rank;
pub mod settings;
#[forbid(unsafe_code)]
pub mod soundfont;
#[forbid(unsafe_code)]
pub mod state_file;
#[cfg(test)]
mod test_files;
#[forbid(unsafe_code)]
pub mod thumbhash;
#[forbid(unsafe_code)]
pub mod tv_music;
pub mod update;
pub mod video_queue;
pub mod worker;
