//! Reads library files over the worklet's real IPC, without a window or a network: through the app's own byte
//! source, and through the receiver's music player. The player reads in steps and ends each read early, once it
//! has its bytes.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock, mpsc};
use std::time::{Duration, Instant};

use futures_executor::block_on;
use peartube::media_source::IpcByteSource;
use peartube::settings::Settings;
use peartube::tv_music::{TvMusicPlayer, TvTrackItem};
use peartube::worker::{Entry, worker};
use player::ByteSource;

/// The player's read size.
const STEP: usize = 512 * 1024;
const SIZE: usize = 7 * STEP + 12_345;

fn film() -> Vec<u8> {
    (0..SIZE as u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect()
}

const SONG_SECONDS: u32 = 5;

/// A silent 16-bit stereo WAV, longer than one read.
fn song() -> Vec<u8> {
    let (rate, frame) = (44_100_u32, 4_u32);
    let data = rate * frame * SONG_SECONDS;
    let mut wav = Vec::with_capacity(44 + data as usize);
    wav.extend(b"RIFF");
    wav.extend((36 + data).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16_u32.to_le_bytes());
    wav.extend([1, 0, 2, 0]); // PCM, two channels
    wav.extend(rate.to_le_bytes());
    wav.extend((rate * frame).to_le_bytes());
    wav.extend([4, 0, 16, 0]); // bytes per frame, bits per sample
    wav.extend(b"data");
    wav.extend(data.to_le_bytes());
    wav.resize(44 + data as usize, 0);
    wav
}

/// The entries of a library that holds one film and one song, read from an engine that runs in this process.
static LIBRARY: LazyLock<Vec<Entry>> = LazyLock::new(|| {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("ipc-media-read");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create a temp dir");
    std::fs::write(dir.join("film"), film()).expect("write the film");
    std::fs::write(dir.join("song"), song()).expect("write the song");
    let seeded = Command::new("node")
        .arg("test/seed-library.mjs")
        .args([dir.join("node"), dir.join("film"), dir.join("song")])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("the repo root"))
        .status()
        .expect("run node test/seed-library.mjs");
    assert!(seeded.success());
    // SAFETY: the engine does not run yet, and the other test waits for this lock.
    unsafe { std::env::set_var("PEARTUBE_STORAGE", &dir) };
    within("starting the engine", || {
        let settings = Settings { bootstrap: vec!["127.0.0.1:9".into()], lan_discovery: false, ..Settings::default() };
        let worker = worker().expect("the worklet");
        block_on(worker.start(&settings)).expect("start the node");
        block_on(worker.search(None)).expect("list the library")
    })
});

fn entry(id: &str) -> Entry {
    LIBRARY.iter().find(|entry| entry.id == id).expect("a seeded entry").clone()
}

/// Runs `work` on its own thread, and fails instead of hanging with it.
fn within<T: Send + 'static>(what: &str, work: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(work());
    });
    let done = rx.recv_timeout(Duration::from_secs(20));
    assert!(done.is_ok(), "{what} did not finish: {:?}", done.err());
    done.unwrap()
}

fn read(source: &IpcByteSource, offset: usize) -> Vec<u8> {
    let mut buf = vec![0; STEP.min(SIZE - offset)];
    let n = source.read_at(offset as u64, &mut buf).expect("read over IPC");
    buf.truncate(n);
    buf
}

#[test]
fn a_library_file_reads_in_steps_with_a_seek_and_with_two_readers() {
    let film = film();
    let entry = entry("imdb:tt0000001");
    assert_eq!(entry.size, SIZE as u64);
    let source = Arc::new(IpcByteSource::from_entry(&entry));

    for offset in (0..SIZE).step_by(STEP) {
        let reader = Arc::clone(&source);
        let bytes = within(&format!("the read at {offset}"), move || read(&reader, offset));
        assert!(bytes == film[offset..SIZE.min(offset + STEP)], "wrong bytes at {offset}");
    }

    let reader = Arc::clone(&source);
    let (tail, head) = within("a seek to the end and back", move || (read(&reader, SIZE - 1_000), read(&reader, 100)));
    assert!(tail == film[SIZE - 1_000..]);
    assert!(head == film[100..100 + STEP]);

    let readers = [Arc::clone(&source), Arc::new(IpcByteSource::from_entry(&entry))].map(|reader| {
        std::thread::spawn(move || (0..SIZE).step_by(STEP).flat_map(|offset| read(&reader, offset)).collect::<Vec<_>>())
    });
    let copies = within("two readers at once", move || readers.map(|r| r.join().expect("a reader")));
    assert!(copies.iter().all(|copy| copy == &film));

    // The rest of the app shares this channel, so it must still answer.
    let listed = within("a call after the reads", || block_on(worker().expect("the worklet").search(None)));
    assert_eq!(listed.expect("list the library").len(), 2);
}

#[test]
fn the_receiver_plays_a_library_song_that_has_no_stream_url() {
    let entry = entry("album:demo:s01e01");
    assert_eq!(entry.stream_url, "", "the engine sends no URL for its own entries");
    let track = TvTrackItem {
        entry,
        title: "Demo Track".into(),
        artist: "Demo Artist".into(),
        album: "Demo Album".into(),
        track_no: "01".into(),
    };
    let mut music = TvMusicPlayer::default();
    let _events = music.open_queue(vec![track], 0).expect("a queue");
    let started = Instant::now();
    while music.state.duration.is_none() && music.state.error.is_none() && started.elapsed().as_secs() < 20 {
        std::thread::sleep(Duration::from_millis(50));
        music.poll_state();
    }
    let length = Duration::from_secs(SONG_SECONDS.into());
    assert_eq!(music.state.duration, Some(length), "the song did not open: {:?}", music.state.error);
}
