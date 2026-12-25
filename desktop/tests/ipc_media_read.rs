//! Reads library files over the worklet's real IPC, without a window or a network: through the app's own byte
//! source, and through the receiver's music player. The player reads in steps and ends each read early, once it
//! has its bytes. Also what a failed start says when another account is on this Mac.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock, mpsc};
use std::time::{Duration, Instant};

use futures_executor::block_on;
use peartube::media_source::IpcByteSource;
use peartube::settings::Settings;
use peartube::tv_music::{TvMusicPlayer, TvTrackItem};
use peartube::worker::{Entry, prepare_engine_folders_with, worker};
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

/// Makes an account in `<dir>/node`, with a library of one film and one song. Returns `dir` and the channel.
fn seed(name: &str) -> (PathBuf, String) {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create a temp dir");
    std::fs::write(dir.join("film"), film()).expect("write the film");
    std::fs::write(dir.join("song"), song()).expect("write the song");
    let out = Command::new("node")
        .arg("test/seed-library.mjs")
        .args([dir.join("node"), dir.join("film"), dir.join("song")])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("the repo root"))
        .stderr(std::process::Stdio::inherit())
        .output()
        .expect("run node test/seed-library.mjs");
    let seeded = out.status;
    assert!(seeded.success());
    let channel = String::from_utf8(out.stdout).expect("text").lines().last().expect("a channel").to_string();
    (dir, channel)
}

fn offline() -> Settings {
    Settings { bootstrap: vec!["127.0.0.1:9".into()], lan_discovery: false, ..Settings::default() }
}

/// The entries of the library, read from an engine that runs in this process.
static LIBRARY: LazyLock<Vec<Entry>> = LazyLock::new(|| {
    let (dir, _) = seed("ipc-media-read");
    // SAFETY: the engine does not run yet, and the other test waits for this lock.
    unsafe { std::env::set_var("PEARTUBE_STORAGE", &dir) };
    assert!(prepare_engine_folders_with(|doubt| panic!("{doubt:?}")));
    within("starting the engine", || {
        let worker = worker().expect("the worklet");
        block_on(worker.start(&offline())).expect("start the node");
        block_on(worker.search(None)).expect("list the library")
    })
});

/// Every file below `dir` with its bytes.
fn files(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if entry.file_type().expect("a file type").is_dir() {
            found.extend(files(&entry.path()));
        } else {
            found.push((entry.path(), std::fs::read(entry.path()).unwrap_or_default()));
        }
    }
    found.sort();
    found
}

/// Set in the process of one launch.
const ONE_LAUNCH: &str = "PEARTUBE_TEST_ONE_LAUNCH";

/// The answer of that launch to the question about another Mac: `quit`, `go on`, or `kill` while it waits.
const ANSWER: &str = "PEARTUBE_TEST_ANSWER";

/// One launch in a process of its own: the folders and the engine are chosen once for a whole run.
fn launch(home: &Path, storage: Option<&Path>) -> String {
    let out = launch_and_answer(home, storage, "none");
    let said = out.lines().find_map(|line| line.split_once("LAUNCH: ")).map(|(_, said)| said.to_string());
    said.unwrap_or_else(|| panic!("no result: {out}"))
}

/// Returns all that the launch printed.
fn launch_and_answer(home: &Path, storage: Option<&Path>, answer: &str) -> String {
    let mut app = Command::new(std::env::current_exe().expect("this test"));
    app.args(["--exact", "--nocapture", "a_failed_start_names_the_other_account"]);
    app.env(ONE_LAUNCH, "1").env(ANSWER, answer).env("HOME", home).env_remove("PEARTUBE_STORAGE");
    if let Some(storage) = storage {
        app.env("PEARTUBE_STORAGE", storage);
    }
    String::from_utf8(app.output().expect("run this test").stdout).expect("text")
}

fn one_launch() {
    let answer = std::env::var(ANSWER).expect("an answer");
    let may_start = prepare_engine_folders_with(|doubt| {
        // Whatever part of the app asks for the engine now gets an error.
        println!("\nASKED: {doubt:?}, engine: {}", if worker().is_ok() { "runs" } else { "no" });
        match answer.as_str() {
            "quit" => false,
            "go on" => true,
            "kill" => std::process::abort(),
            _ => panic!("this launch must not ask"),
        }
    });
    if !may_start {
        return println!("\nENDED, engine: {}", if worker().is_ok() { "runs" } else { "no" });
    }
    let settings = Settings { bootstrap: offline().bootstrap, lan_discovery: false, ..Settings::load() };
    let said = within("the start", move || match block_on(worker().expect("the worklet").start(&settings)) {
        Ok(status) => format!("opened {}", status.channel),
        Err(err) => err,
    });
    println!("\nLAUNCH: {said}");
}

#[test]
fn a_failed_start_names_the_other_account() {
    use std::os::unix::fs::PermissionsExt;
    if std::env::var_os(ONE_LAUNCH).is_some() {
        return one_launch();
    }
    let (home, channel) = seed("unreadable-account");
    let caches = home.join("Library/Caches/PearTube");
    let node = home.join("Library/Application Support/PearTube/node");
    std::fs::create_dir_all(&caches).expect("create Caches");
    std::fs::create_dir_all(node.parent().unwrap()).expect("create Application Support");
    std::fs::rename(home.join("node"), caches.join("node")).expect("move the account");

    // A link in the new place is not used: main's path opens the account in Caches, and the link stays.
    std::os::unix::fs::symlink("../no disk/node", &node).expect("link");
    assert_eq!(launch(&home, None), format!("opened {channel}"));
    assert!(node.is_symlink(), "the link is not moved");
    std::fs::remove_file(&node).expect("remove the link");
    let before = files(&caches.join("node"));

    let states = [
        "no access",
        "a damaged identity",
        "a damaged store",
        "a link to a missing identity.json",
        "a link to a missing vault.enc",
    ];
    for state in states {
        if let Some(file) = state.strip_prefix("a link to a missing ") {
            std::fs::create_dir(&node).expect("create node/");
            std::os::unix::fs::symlink(format!("no disk/{file}"), node.join(file)).expect("link");
        } else if state == "a damaged store" {
            std::fs::create_dir(&node).expect("create node/");
            std::fs::copy(caches.join("node/identity.json"), node.join("identity.json")).expect("copy");
            std::fs::write(node.join("corestore"), "").expect("write");
        } else {
            std::fs::create_dir(&node).expect("create node/");
            std::fs::write(node.join("identity.json"), "{ \"masterSeed\": ").expect("write");
        }
        let mode = |mode| std::fs::set_permissions(&node, std::fs::Permissions::from_mode(mode)).expect("chmod");
        let new_before = files(&node);
        if state == "no access" {
            mode(0);
        }
        let said = launch(&home, None);
        if state == "no access" {
            mode(0o700);
        }
        for folder in [&node, &caches.join("node")] {
            assert!(said.contains(&format!("in {}", folder.display())), "{state}: {said}");
        }
        assert!(files(&caches.join("node")) == before, "{state}: the account in Caches changed");
        // The engine opens the identity before the store, and may write between the two.
        assert!(state == "a damaged store" || files(&node) == new_before, "{state}: the new folder changed");
        if node.is_symlink() { std::fs::remove_file(&node) } else { std::fs::remove_dir_all(&node) }.expect("remove");
    }
    // What main opens in each of these states.
    assert_eq!(launch(&home, Some(&caches)), format!("opened {channel}"));

    // No other account: the start still waits until the folder can be read.
    std::fs::remove_dir_all(caches.join("node")).expect("remove the account");
    std::fs::create_dir(&node).expect("create node/");
    std::os::unix::fs::symlink("no disk/identity.json", node.join("identity.json")).expect("link");
    assert_eq!(
        launch(&home, None),
        format!("PearTube can't open the account in {}. PearTube did not start.", node.display())
    );
    assert_eq!(files(&node).len(), 1, "nothing was written");
    std::fs::remove_dir_all(&node).expect("remove");

    // A new node/ that is a link into the old trackers/ is not used. Main's path opens Caches/node, and nothing is
    // written through the link.
    let tracker = caches.join("trackers/default");
    std::fs::create_dir_all(tracker.join("corestore")).expect("create trackers");
    std::fs::write(tracker.join("corestore/keep"), "keep").expect("write");
    std::os::unix::fs::symlink("no disk/identity.json", tracker.join("identity.json")).expect("link");
    let trackers_before = files(&tracker);
    std::os::unix::fs::symlink("../Caches/trackers/default", &node).expect("link");
    let said = launch(&home, None);
    assert!(said.starts_with("opened "), "{said}");
    assert!(files(&tracker) == trackers_before, "written through the link");
    assert!(node.is_symlink(), "the link is not moved");
    assert_eq!(launch(&home, Some(&caches)), said, "main opens the same folder");
}

/// Data that another Mac used last: nothing moves, opens or is written before the user goes on.
#[test]
fn data_from_another_mac_waits_for_the_answer() {
    let (home, channel) = seed("other-mac");
    let caches = home.join("Library/Caches/PearTube");
    let support = home.join("Library/Application Support/PearTube");
    std::fs::create_dir_all(&caches).expect("create Caches");
    std::fs::create_dir_all(&support).expect("create Application Support");
    std::fs::rename(home.join("node"), caches.join("node")).expect("move the account");
    let file = support.join("last-mac.json");
    let other = r#"{"salt":"00","mac":"another"}"#;
    std::fs::write(&file, other).expect("write the file of another Mac");
    let before = files(&home);
    for answer in ["quit", "kill", "quit"] {
        let out = launch_and_answer(&home, None, answer);
        assert!(out.contains("ASKED: OtherMac, engine: no"), "{answer}: {out}");
        assert_eq!(out.contains("ENDED, engine: no"), answer == "quit", "{answer}: {out}");
        assert!(!out.contains("LAUNCH: "), "{answer}: {out}");
        assert!(files(&home) == before, "{answer}: something was written or moved");
    }
    let out = launch_and_answer(&home, None, "go on");
    assert!(out.contains("ASKED: OtherMac, engine: no"), "{out}");
    assert!(out.contains(&format!("LAUNCH: opened {channel}")), "{out}");
    assert!(support.join("node/identity.json").is_file(), "the account moved after the answer");
    assert_eq!(launch(&home, None), format!("opened {channel}"), "the answer is kept");
}

/// v0.5.0 of the Mac app holds the same lock file. While it runs, a new app ends before it moves or opens anything.
#[test]
fn a_running_app_stops_a_new_one_before_the_move() {
    for (name, exe) in
        [("PearTube", env!("CARGO_BIN_EXE_PearTube")), ("PearTubeReceiver", env!("CARGO_BIN_EXE_PearTubeReceiver"))]
    {
        let home = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("running-app").join(name);
        let _ = std::fs::remove_dir_all(&home);
        let support = home.join("Library/Application Support").join(name);
        let node = home.join("Library/Caches").join(name).join("node");
        std::fs::create_dir_all(&support).expect("create Application Support");
        std::fs::create_dir_all(&node).expect("create node/");
        std::fs::write(node.join("identity.json"), "{}").expect("write an account");
        let lock = std::fs::File::create(support.join("instance.lock")).expect("create the lock file");
        lock.try_lock().expect("hold the lock");
        let before = files(&home);

        let mut app = Command::new(exe).env("HOME", &home).env_remove("PEARTUBE_STORAGE").spawn().expect("run the app");
        let end = Instant::now() + Duration::from_secs(20);
        let status = loop {
            match app.try_wait().expect("wait for the app") {
                Some(status) => break Some(status),
                None if Instant::now() > end => break None,
                None => std::thread::sleep(Duration::from_millis(20)),
            }
        };
        let _ = app.kill();
        let _ = app.wait();
        assert!(status.is_some_and(|status| status.success()), "{name} must end by itself: {status:?}");
        assert!(files(&home) == before, "{name}: nothing moves and nothing is written");
    }
}

/// The engine takes a store whose device file names another inode for a copy: it writes that file again and goes on in
/// the same log, so two such folders would split the channel. The move must not look like that.
#[test]
fn the_moved_store_is_not_a_copy() {
    use std::os::unix::fs::MetadataExt;
    let (home, channel) = seed("moved-store");
    let caches = home.join("Library/Caches/PearTube");
    let support = home.join("Library/Application Support/PearTube");
    std::fs::create_dir_all(&caches).expect("create Caches");
    std::fs::create_dir_all(&support).expect("create Application Support");
    let device = |root: &Path| {
        let file = root.join("node/corestore/CORESTORE");
        let text = std::fs::read(&file).expect("read the device file");
        (std::fs::metadata(&file).expect("the device file").ino(), text)
    };
    std::fs::rename(home.join("node"), caches.join("node")).expect("move the account");
    let made = device(&caches);
    for _ in 0..2 {
        assert_eq!(launch(&home, None), format!("opened {channel}"));
        assert!(!caches.join("node").exists(), "one folder only");
        assert!(device(&support) == made, "the engine took the moved store for a copy");
    }

    // The control: a real copy does make the engine write that file again.
    let copied = Command::new("cp").arg("-R").arg(support.join("node")).arg(home.join("node")).status();
    assert!(copied.expect("run cp").success());
    std::fs::remove_dir_all(support.join("node")).expect("remove the first one");
    std::fs::rename(home.join("node"), support.join("node")).expect("put the copy there");
    let copy = device(&support);
    assert_eq!(launch(&home, None), format!("opened {channel}"));
    assert!(device(&support) != copy, "the control must reach the reopen");
}

/// A linked Mac whose account files are gone: a cleaner emptied Caches before the move.
#[test]
fn a_start_does_not_replace_a_lost_account() {
    let (home, channel) = seed("lost-account");
    let support = home.join("Library/Application Support/PearTube");
    std::fs::create_dir_all(&support).expect("create Application Support");
    std::fs::write(support.join("settings.json"), format!("{{\"tracker\":\"{channel}\"}}")).expect("write");
    for _ in 0..2 {
        let said = launch(&home, None);
        assert!(said.contains("did not start and made no new account"), "{said}");
        assert!(!support.join("node/identity.json").exists(), "a new account was written");
    }
    // The same settings open the account that is there.
    let _ = std::fs::remove_dir_all(support.join("node"));
    std::fs::rename(home.join("node"), support.join("node")).expect("put the account back");
    assert_eq!(launch(&home, None), format!("opened {channel}"));
}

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
