//! The receiver app's music queue and its headless player.

use std::sync::Arc;

use futures_channel::mpsc::{UnboundedReceiver, unbounded};
use player::{AppleBackend, AudioOutputMode, Event, Player, PlayerOptions, State};

use crate::catalog::{AlbumTile, TrackRow, track_name, track_no};
use crate::soundfont;
use crate::worker::Entry;

#[derive(Clone, Debug)]
pub struct TvTrackItem {
    pub entry: Entry,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_no: String,
}

impl TvTrackItem {
    pub fn from_album(album: &AlbumTile) -> Vec<TvTrackItem> {
        album
            .items
            .iter()
            .map(|item| {
                let artist = item
                    .entry
                    .music
                    .as_ref()
                    .and_then(|m| m.artist.as_deref())
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| album.artist.clone());
                TvTrackItem {
                    entry: item.entry.clone(),
                    title: track_name(&item.entry),
                    artist,
                    album: album.album.clone(),
                    track_no: track_no(&item.entry),
                }
            })
            .collect()
    }

    pub fn from_track_row(row: &TrackRow) -> TvTrackItem {
        TvTrackItem {
            entry: row.entry.clone(),
            title: row.track_name.clone(),
            artist: row.artist.clone(),
            album: row.album_title.clone(),
            track_no: row.track_no.clone(),
        }
    }
}

#[derive(Default)]
pub struct TvMusicPlayer {
    pub queue: Vec<TvTrackItem>,
    pub index: usize,
    pub player: Option<Arc<Player>>,
    pub state: State,
    pub paused_for_video: bool,
}

impl Drop for TvMusicPlayer {
    fn drop(&mut self) {
        self.stop();
    }
}

impl TvMusicPlayer {
    pub fn current(&self) -> Option<&TvTrackItem> {
        self.queue.get(self.index)
    }

    pub fn open_queue(&mut self, queue: Vec<TvTrackItem>, start_idx: usize) -> Option<UnboundedReceiver<Event>> {
        if queue.is_empty() {
            return None;
        }
        self.close_audio();
        self.queue = queue;
        self.index = start_idx.min(self.queue.len() - 1);
        self.paused_for_video = false;
        self.open_current()
    }

    pub fn open_current(&mut self) -> Option<UnboundedReceiver<Event>> {
        let track = self.queue.get(self.index)?.clone();
        self.close_audio();
        let (tx, rx) = unbounded::<Event>();
        let options = PlayerOptions {
            soundfont: soundfont::path(),
            audio_mode: AudioOutputMode::Auto,
            steep_dsd_filter: true,
            ..PlayerOptions::default()
        };
        let backend = AppleBackend::new();
        let player = Player::open(&track.entry.stream_url, backend, crate::playback::CODECS.clone(), options, move |event| {
            let _ = tx.unbounded_send(event);
        });
        self.player = Some(Arc::new(player));
        Some(rx)
    }

    pub fn toggle_play(&mut self) {
        self.paused_for_video = false;
        if let Some(p) = &self.player {
            if p.state().playing {
                p.pause();
            } else {
                p.play();
            }
        }
    }

    pub fn pause_for_video(&mut self) {
        if let Some(p) = &self.player
            && p.state().playing
        {
            p.pause();
            self.paused_for_video = true;
        }
    }

    pub fn advance(&mut self, delta: isize) -> Option<UnboundedReceiver<Event>> {
        if self.queue.is_empty() {
            return None;
        }
        let next = self.index as isize + delta;
        if next < 0 || next >= self.queue.len() as isize {
            return None;
        }
        self.index = next as usize;
        self.paused_for_video = false;
        self.open_current()
    }

    pub fn poll_state(&mut self) {
        if let Some(p) = &self.player {
            self.state = p.state();
        }
    }

    pub fn close_audio(&mut self) {
        if let Some(old) = self.player.take() {
            std::thread::spawn(move || {
                drop(old);
                crate::worker::release_unused_memory();
            });
        }
        self.state = State::default();
    }

    pub fn stop(&mut self) {
        self.close_audio();
        self.queue.clear();
        self.index = 0;
        self.paused_for_video = false;
    }
}
