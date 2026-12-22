//! Reads a library file through the app's own byte source over the worklet's real IPC, without a window or a
//! network. The player reads in steps and ends each read early, once it has its bytes.

use std::path::Path;
use std::process::Command;
use std::sync::{Arc, mpsc};
use std::time::Duration;

use futures_executor::block_on;
use peartube::media_source::IpcByteSource;
use peartube::settings::Settings;
use peartube::worker::{Entry, worker};
use player::ByteSource;

/// The player's read size.
const STEP: usize = 512 * 1024;
const SIZE: usize = 7 * STEP + 12_345;

fn film() -> Vec<u8> {
    (0..SIZE as u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect()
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
    let dir = std::env::temp_dir().join(format!("peartube-ipc-read-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create a temp dir");
    let film = Arc::new(film());
    std::fs::write(dir.join("film"), film.as_slice()).expect("write the film");
    let seeded = Command::new("node")
        .arg("test/seed-library.mjs")
        .args([dir.join("node"), dir.join("film")])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("the repo root"))
        .status()
        .expect("run node test/seed-library.mjs");
    assert!(seeded.success());
    // SAFETY: this is the only test of the process, and no other thread runs yet.
    unsafe { std::env::set_var("PEARTUBE_STORAGE", &dir) };

    let entry: Entry = within("starting the engine", || {
        let settings = Settings { bootstrap: vec!["127.0.0.1:9".into()], lan_discovery: false, ..Settings::default() };
        let worker = worker().expect("the worklet");
        block_on(worker.start(&settings)).expect("start the node");
        block_on(worker.search(None)).expect("list the library").pop().expect("the seeded film")
    });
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
    assert!(copies.iter().all(|copy| copy == &*film));

    // The rest of the app shares this channel, so it must still answer.
    let listed = within("a call after the reads", || block_on(worker().expect("the worklet").search(None)));
    assert_eq!(listed.expect("list the library").len(), 1);
    std::fs::remove_dir_all(&dir).expect("remove the temp dir");
}
