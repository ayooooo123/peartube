//! Pear OTA updates for the Mac app.
//!
//! A build made with an upgrade link (`PEARTUBE_UPGRADE_LINK` and the `updater` feature, which
//! desktop/bundle.sh sets together) runs worklet/updater.js in a second bare-kit worklet beside
//! the engine. pear-runtime-updater follows the link's drive and stages each newer app bundle
//! under `<data>/pear-runtime/next`, and the worklet reports what it does as [`Event`]s. A build
//! without a link has no updater: [`start`] returns [`Status::Off`]. Its Corestore lives in the
//! app's cache folder (`<store>/pear-runtime/corestore`), which backups skip: peers serve it again.

use std::ffi::CString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use futures_channel::mpsc;
use serde::{Deserialize, Serialize};

/// This build's version: package.json's.
pub const VERSION: &str = env!("PEARTUBE_VERSION");

/// The app bundle's name, here and in the upgrade drive (`by-arch/<host>/app/<name>`):
/// package.json's productName.
pub const BUNDLE_NAME: &str = concat!(env!("PEARTUBE_PRODUCT_NAME"), ".app");

/// The pear:// link of the drive this build updates from. Most builds have none.
#[cfg(feature = "updater")]
pub const UPGRADE_LINK: Option<&str> = option_env!("PEARTUBE_UPGRADE_LINK");
#[cfg(not(feature = "updater"))]
pub const UPGRADE_LINK: Option<&str> = None;

/// DHT bootstrap nodes (`host:port,...`), for test builds on a local testnet. Releases use the
/// public DHT.
const UPGRADE_BOOTSTRAP: Option<&str> = option_env!("PEARTUBE_UPGRADE_BOOTSTRAP");

/// What the updater does for an app.
#[derive(Debug, PartialEq, Eq)]
pub enum Plan {
    /// The build has no upgrade link, or the app does not run from a bundle (`cargo run`).
    Off,
    /// An update swaps the app bundle for the staged one with a rename beside the app's data,
    /// which cannot happen here: on a disk image or another volume than the data, or in a
    /// folder this user cannot write (as /Applications is for a standard user).
    MoveToApplications,
    /// The updater runs with this config.
    Run(Config),
}

/// The updater's options: worklet/updater-core.js's `startUpdater` options.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Config {
    /// The app's data folder; the updater stages bundles in `pear-runtime/next`, on the app's
    /// volume.
    pub dir: PathBuf,
    /// The updater's Corestore, in the app's cache folder.
    pub store: PathBuf,
    /// The pear:// link of the drive that publishes the app.
    pub upgrade: String,
    /// The running app's version.
    pub version: String,
    /// The running app bundle.
    pub app: PathBuf,
    /// The bundle's name in the drive.
    pub name: String,
    /// A version that failed to start on this machine, which the updater leaves alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<String>,
    /// DHT bootstrap nodes, for test builds on a local testnet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<Vec<String>>,
}

/// Plans the updater for the executable `exe`, which keeps its data in `data_dir` and its
/// stores in `store_dir`, and updates from `link`.
pub fn plan(link: Option<&str>, exe: &Path, data_dir: &Path, store_dir: &Path) -> Plan {
    let (Some(upgrade), Some(app)) = (link.filter(|link| !link.is_empty()), bundle_of(exe)) else {
        return Plan::Off;
    };
    if !replaceable(app, data_dir) {
        return Plan::MoveToApplications;
    }
    Plan::Run(Config {
        dir: data_dir.to_path_buf(),
        store: store_dir.join("pear-runtime").join("corestore"),
        upgrade: upgrade.to_owned(),
        version: VERSION.to_owned(),
        app: app.to_path_buf(),
        name: BUNDLE_NAME.to_owned(),
        rejected: None,
        bootstrap: UPGRADE_BOOTSTRAP.map(|nodes| nodes.split(',').map(str::to_owned).collect()),
    })
}

/// The app bundle that `exe` runs from, if any.
pub fn bundle_of(exe: &Path) -> Option<&Path> {
    exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))
}

pub fn app_data_dir(app_dir_name: &str) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PEARTUBE_STORAGE")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Application Support").join(app_dir_name))
}

pub fn hold_single_instance(app_dir_name: &str) -> Option<fs::File> {
    let dir = app_data_dir(app_dir_name)?;
    fs::create_dir_all(&dir).ok()?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("instance.lock"))
        .ok()?;
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(_) => {
            if let Ok(exe) = std::env::current_exe()
                && let Some(bundle) = bundle_of(&exe)
            {
                let _ = std::process::Command::new("open").arg("-a").arg(bundle).status();
            }
            None
        }
    }
}

/// Whether this user can swap `app` for a bundle staged in `data_dir` with one rename: the
/// bundle and its folder are writable, and on the same volume as the data.
fn replaceable(app: &Path, data_dir: &Path) -> bool {
    let (Ok(bundle), Ok(data)) = (fs::metadata(app), fs::metadata(data_dir)) else {
        return false;
    };
    bundle.dev() == data.dev() && writable(app) && app.parent().is_some_and(writable)
}

/// Whether this user may write `path`, read-only volumes included (`access(2)`).
fn writable(path: &Path) -> bool {
    let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `path` is a NUL-terminated string that outlives the call.
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

/// What the updater reports: one line of JSON each (worklet/updater-core.js).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "event", rename_all = "kebab-case")]
pub enum Event {
    /// A new version appeared; the updater checks it within `delay` ms.
    UpdateScheduled { delay: u64 },
    /// The new version is the one that failed to start here, so it is left alone.
    Skipped { version: String },
    /// Bytes of the new bundle downloaded so far.
    UpdatingProgress { bytes: u64 },
    /// `app` is the new version's bundle, staged to swap in.
    Updated { version: String, app: PathBuf },
    /// This version is older than the drive's minimum: it cannot update in place.
    MinverRequired { minver: String },
    /// The updater failed; it tries again with the next version. `code` names the kind of
    /// failure (`ENOTDIR`, `SESSION_CLOSED`, ...); `message` may hold paths and peer data.
    Error {
        #[serde(default)]
        code: Option<String>,
        message: String,
    },
}

impl Event {
    /// The event as one line of update.log: its name and its numbers, versions and error code
    /// when they are well formed, never a path or a message.
    pub fn log_line(&self) -> String {
        match self {
            Event::UpdateScheduled { delay } => format!("update-scheduled delay={delay}ms"),
            Event::Skipped { version } => format!("skipped version={}", safe_version(version)),
            Event::UpdatingProgress { bytes } => format!("updating-progress bytes={bytes}"),
            Event::Updated { version, .. } => format!("updated version={}", safe_version(version)),
            Event::MinverRequired { minver } => format!("minver-required minver={}", safe_version(minver)),
            Event::Error { code, .. } => {
                let category = match code.as_deref() {
                    Some(code @ ("ENOTDIR" | "EACCES" | "ENOSPC" | "ENOENT" | "SESSION_CLOSED"
                        | "STAGED_OUTSIDE_NEXT" | "UNREADABLE_EVENT" | "UNREADABLE_OUTPUT")) => code,
                    _ => "UNKNOWN",
                };
                format!("error code={category}")
            }
        }
    }
}

/// Only log the numeric release, never publisher-supplied build or prerelease text.
fn safe_version(version: &str) -> &str {
    let release = version.split(['-', '+']).next().unwrap_or_default();
    let mut parts = release.split('.');
    for _ in 0..3 {
        if !parts.next().is_some_and(|part| {
            (1..=10).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())
        }) {
            return "INVALID";
        }
    }
    if parts.next().is_none() { release } else { "INVALID" }
}

/// Reads one line from the updater. A bundle staged anywhere but under `next`
/// (`<data>/pear-runtime/next`) is an error: the app swaps in nothing else.
#[cfg(feature = "updater")]
fn parse_event(line: &str, next: &Path) -> Event {
    match serde_json::from_str::<Event>(line) {
        Ok(Event::Updated { version, app }) if !is_inside(&app, next) => Event::Error {
            code: Some("STAGED_OUTSIDE_NEXT".into()),
            message: format!("the updater staged {version} outside {}: {}", next.display(), app.display()),
        },
        Ok(event) => event,
        Err(err) => Event::Error {
            code: Some("UNREADABLE_EVENT".into()),
            message: format!("unreadable updater event {line:?}: {err}"),
        },
    }
}

/// Whether `path` is below `dir`, with no `.` or `..` on the way.
#[cfg(feature = "updater")]
fn is_inside(path: &Path, dir: &Path) -> bool {
    use std::path::Component;
    path != dir
        && path.starts_with(dir)
        && path.components().all(|c| matches!(c, Component::RootDir | Component::Normal(_)))
}

/// The updater of this process.
pub enum Status {
    /// The build has no updater, or the app does not run from a bundle.
    Off,
    /// See [`Plan::MoveToApplications`].
    MoveToApplications,
    /// The updater runs until [`stop`], and reports on `events`.
    Running { events: mpsc::UnboundedReceiver<Event> },
}

/// How long the updater may take to close its swarm and store before it is terminated.
#[cfg(feature = "updater")]
const CLOSE_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// The running updater worklet. Dropping it closes the updater: see [`Updater::close`].
pub struct Updater {
    #[cfg(feature = "updater")]
    worklet: std::sync::Arc<bare_kit::Worklet>,
    /// Whether [`Updater::close`] ran: the pipe ends once.
    #[cfg(feature = "updater")]
    closing: std::sync::atomic::AtomicBool,
}

#[cfg(feature = "updater")]
impl Updater {
    /// Asks the updater to close its swarm and store, waits up to [`CLOSE_GRACE`] for the
    /// worklet to exit, then terminates it. Whether it exited on its own, in time.
    pub fn close(&self) -> bool {
        let again = self.closing.swap(true, std::sync::atomic::Ordering::SeqCst);
        if again || self.worklet.exit_code().is_some() {
            return self.worklet.exit_code().is_some();
        }
        self.worklet.end();
        let (tx, rx) = std::sync::mpsc::channel();
        let worklet = std::sync::Arc::clone(&self.worklet);
        let waiter = std::thread::Builder::new().name("peartube-updater-exit".into()).spawn(move || {
            let _ = tx.send(worklet.wait());
        });
        let exited = waiter.is_ok() && rx.recv_timeout(CLOSE_GRACE).is_ok();
        if !exited {
            self.worklet.terminate();
        }
        exited
    }
}

#[cfg(feature = "updater")]
impl Drop for Updater {
    fn drop(&mut self) {
        self.close();
    }
}

/// The updater [`start`] started, until [`stop`]; once stopped, [`start`] starts none.
struct Running {
    stopped: bool,
    updater: Option<Updater>,
}

static RUNNING: Mutex<Running> = Mutex::new(Running { stopped: false, updater: None });

fn running() -> std::sync::MutexGuard<'static, Running> {
    RUNNING.lock().unwrap_or_else(|err| err.into_inner())
}

/// Starts the updater this build plans for the running app, which keeps its data in `data_dir`
/// and its stores in `store_dir`.
#[cfg(feature = "updater")]
pub fn start(data_dir: &Path, store_dir: &Path) -> io::Result<Status> {
    let exe = fs::canonicalize(std::env::current_exe()?)?;
    Ok(match plan(UPGRADE_LINK, &exe, data_dir, store_dir) {
        Plan::Off => Status::Off,
        Plan::MoveToApplications => Status::MoveToApplications,
        Plan::Run(config) => {
            // Serialize startup and registration with stop so quit cannot miss a worklet.
            let mut running = running();
            if running.stopped || running.updater.is_some() {
                return Ok(Status::Off);
            }
            let (updater, events) = spawn(&config)?;
            running.updater = Some(updater);
            Status::Running { events }
        }
    })
}

/// This build has no updater.
#[cfg(not(feature = "updater"))]
pub fn start(_data_dir: &Path, _store_dir: &Path) -> io::Result<Status> {
    Ok(Status::Off)
}

/// Closes the running updater, if any, as the app quits: see [`Updater::close`].
/// An updater still starting is waited for, then closed.
pub fn stop() {
    let updater = {
        let mut running = running();
        running.stopped = true;
        running.updater.take()
    };
    drop(updater);
}

/// worklet/updater.js, packed by build.rs.
#[cfg(feature = "updater")]
static BUNDLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/updater.bundle"));

/// Runs worklet/updater.js with `config` in a worklet of its own.
#[cfg(feature = "updater")]
pub fn spawn(config: &Config) -> io::Result<(Updater, mpsc::UnboundedReceiver<Event>)> {
    use std::io::BufRead;
    use std::sync::Arc;

    let options = serde_json::to_string(config).map_err(io::Error::other)?;
    // SAFETY: a process-wide signal disposition; a write to a closed pipe or socket must fail
    // with EPIPE, not kill the app (worker.rs does the same for the engine).
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let worklet = bare_kit::Worklet::builder()
        .source(BUNDLE)
        .arg(options)
        .start("/updater.bundle")
        .map_err(|err| io::Error::other(format!("start the updater worklet: {err}")))?;
    // From here on, a failure drops `updater`, which closes the worklet's swarm and store.
    let updater = Updater { worklet: Arc::new(worklet), closing: Default::default() };
    let (tx, rx) = mpsc::unbounded();
    let next = config.dir.join("pear-runtime").join("next");
    let reader = Arc::clone(&updater.worklet);
    std::thread::Builder::new().name("peartube-updater".into()).spawn(move || {
        // Lines until the worklet exits.
        for line in io::BufReader::new(&*reader).lines() {
            let event = match line {
                Ok(line) => parse_event(&line, &next),
                Err(err) => Event::Error {
                    code: Some("UNREADABLE_OUTPUT".into()),
                    message: format!("unreadable updater output: {err}"),
                },
            };
            if tx.unbounded_send(event).is_err() {
                break;
            }
        }
    })?;
    Ok((updater, rx))
}

/// Appends `line` to `<data>/pear-runtime/update.log`, which starts over past 64 KiB: what the
/// updater did, for when an update does not arrive.
pub fn log(data_dir: &Path, line: &str) -> io::Result<()> {
    let dir = data_dir.join("pear-runtime");
    fs::create_dir_all(&dir)?;
    let path = dir.join("update.log");
    let restart = fs::metadata(&path).is_ok_and(|meta| meta.len() > 64 * 1024);
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(!restart)
        .truncate(restart)
        .open(&path)?;
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs());
    writeln!(file, "[{secs}] {line}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicU64, Ordering};

    const LINK: Option<&str> = Some("pear://upgrade");

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    pub(super) fn temp_dir(label: &str) -> PathBuf {
        let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("peartube-update-{label}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).expect("create a temp dir");
        dir
    }

    /// Installs an app bundle in `dir`, and returns its executable.
    fn install_app(dir: &Path) -> PathBuf {
        let exe = dir.join("PearTube.app/Contents/MacOS/PearTube");
        fs::create_dir_all(exe.parent().expect("the MacOS folder")).expect("create the bundle");
        fs::write(&exe, b"").expect("write the executable");
        exe
    }

    #[test]
    fn an_app_without_a_link_or_a_bundle_has_no_updater() {
        let dir = temp_dir("off");
        let exe = install_app(&dir);
        assert_eq!(plan(None, &exe, &dir, &dir), Plan::Off);
        assert_eq!(plan(Some(""), &exe, &dir, &dir), Plan::Off);
        // `cargo run`: no bundle to replace.
        assert_eq!(plan(LINK, &dir.join("target/debug/PearTube"), &dir, &dir), Plan::Off);
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn an_app_this_user_can_replace_runs_the_updater_on_its_bundle() {
        let dir = temp_dir("run");
        let exe = install_app(&dir.join("Applications"));
        let data = dir.join("data");
        fs::create_dir_all(&data).expect("create the data dir");
        let caches = dir.join("Caches");
        let Plan::Run(config) = plan(LINK, &exe, &data, &caches) else {
            panic!("a writable bundle beside its data runs the updater");
        };
        assert_eq!(config.app, dir.join("Applications/PearTube.app"));
        assert_eq!(config.dir, data);
        // Peers serve the store again: it stays out of backups, in the cache folder.
        assert_eq!(config.store, caches.join("pear-runtime/corestore"));
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn an_app_this_user_cannot_replace_asks_to_move_to_applications() {
        let dir = temp_dir("read-only");
        let volume = dir.join("Volume");
        let exe = install_app(&volume);
        // A folder this user cannot write, as a mounted disk image is.
        fs::set_permissions(&volume, fs::Permissions::from_mode(0o555)).expect("make it read-only");
        let read_only = plan(LINK, &exe, &dir, &dir);
        fs::set_permissions(&volume, fs::Permissions::from_mode(0o755)).expect("make it writable");
        assert_eq!(read_only, Plan::MoveToApplications);
        // The system volume: read-only, and not the data's volume.
        let system = Path::new("/System/Applications/Calculator.app/Contents/MacOS/Calculator");
        assert_eq!(plan(LINK, system, &dir, &dir), Plan::MoveToApplications);
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[cfg(feature = "updater")]
    #[test]
    fn an_update_staged_outside_next_is_an_error() {
        let next = Path::new("/data/pear-runtime/next");
        let staged = "/data/pear-runtime/next/7.0/by-arch/darwin-arm64/app/PearTube.app";
        let line = serde_json::json!({ "event": "updated", "version": "0.5.1", "app": staged }).to_string();
        assert_eq!(parse_event(&line, next), Event::Updated { version: "0.5.1".into(), app: staged.into() });
        for app in [
            "/Applications/PearTube.app",
            "/data/pear-runtime/next",
            "/data/pear-runtime/next/../../../Applications/PearTube.app",
            "data/pear-runtime/next/7.0/PearTube.app",
        ] {
            let line = serde_json::json!({ "event": "updated", "version": "0.5.1", "app": app }).to_string();
            assert!(matches!(parse_event(&line, next), Event::Error { .. }), "{app}");
        }
        assert!(matches!(parse_event("{\"event\":\"updated\"}", next), Event::Error { .. }));
    }

    #[cfg(feature = "updater")]
    #[test]
    fn the_update_log_holds_no_paths_or_messages() {
        const SENTINEL: &str = "private-sentinel-7f3a";
        let next = Path::new("/Users/private-sentinel-7f3a/Library/pear-runtime/next");
        let staged = next.join("7.0/by-arch/darwin-arm64/app/PearTube.app");
        let lines = [
            r#"{"event":"updated","version":"0.5.1","app":"/Users/private-sentinel-7f3a/Applications/PearTube.app"}"#.to_owned(),
            serde_json::json!({ "event": "updated", "version": "0.5.1", "app": staged }).to_string(),
            r#"{"event":"updated","version":"private-sentinel-7f3a","app":"/x"}"#.to_owned(),
            r#"{"event":"skipped","version":"0.5.1 /Users/private-sentinel-7f3a"}"#.to_owned(),
            r#"{"event":"minver-required","minver":"private-sentinel-7f3a"}"#.to_owned(),
            r#"{"event":"error","code":"ENOTDIR","message":"ENOTDIR: /Users/private-sentinel-7f3a/x"}"#.to_owned(),
            r#"{"event":"error","code":"private-sentinel-7f3a","message":"x"}"#.to_owned(),
            r#"{"event":"error","message":"private-sentinel-7f3a"}"#.to_owned(),
            r#"{"event":"private-sentinel-7f3a"}"#.to_owned(),
            "not json private-sentinel-7f3a".to_owned(),
        ];
        let logged: Vec<String> = lines.iter().map(|line| parse_event(line, next).log_line()).collect();
        for (line, log) in lines.iter().zip(&logged) {
            assert!(!log.contains(SENTINEL) && !log.contains('/'), "{line} logged as {log}");
        }
        assert_eq!(logged[0], "error code=STAGED_OUTSIDE_NEXT");
        assert_eq!(logged[1], "updated version=0.5.1");
        assert_eq!(logged[5], "error code=ENOTDIR");
        assert_eq!(logged[9], "error code=UNREADABLE_EVENT");
        assert_eq!(safe_version("0.5.1+private-sentinel-7f3a"), "0.5.1");
        let private = Event::Error { code: Some("PRIVATE_SENTINEL".into()), message: SENTINEL.into() };
        assert_eq!(private.log_line(), "error code=UNKNOWN");
    }
}

/// worklet/updater.js in its worklet, as the app runs it.
#[cfg(all(test, feature = "updater"))]
mod worklet_tests {
    use super::tests::temp_dir;
    use super::*;
    use futures_util::StreamExt;
    use std::io::{BufRead, BufReader};
    use std::process::{ChildStdout, Command, Stdio};
    use std::sync::mpsc as std_mpsc;
    use std::time::Duration;

    /// The events, on a channel that can time out.
    fn events_of(mut events: mpsc::UnboundedReceiver<Event>) -> std_mpsc::Receiver<Event> {
        let (tx, rx) = std_mpsc::channel();
        std::thread::spawn(move || {
            while let Some(event) = futures_executor::block_on(events.next()) {
                if tx.send(event).is_err() {
                    break;
                }
            }
        });
        rx
    }

    #[derive(Deserialize)]
    struct Published {
        link: String,
        bootstrap: Vec<String>,
    }

    /// What test/update-drive.mjs published: its first line.
    fn published(stdout: ChildStdout) -> Published {
        let mut line = String::new();
        BufReader::new(stdout).read_line(&mut line).expect("read the fixture's output");
        serde_json::from_str(&line).expect("the drive's link and the testnet's bootstrap")
    }

    #[test]
    fn an_updater_that_cannot_follow_its_link_reports_why() {
        let dir = temp_dir("bad-link");
        let config = Config {
            dir: dir.clone(),
            store: dir.join("store"),
            upgrade: "pear://not-a-drive".into(),
            version: VERSION.into(),
            app: dir.join(BUNDLE_NAME),
            name: BUNDLE_NAME.into(),
            rejected: None,
            bootstrap: None,
        };
        let (updater, events) = spawn(&config).expect("start the updater worklet");
        let event = events_of(events).recv_timeout(Duration::from_secs(60)).expect("an event within a minute");
        let closed = updater.close();
        assert!(matches!(event, Event::Error { .. }), "{event:?}");
        assert!(closed, "an updater that failed to start exits once the app ends its pipe");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn the_updater_stages_an_update_from_a_testnet_drive() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("the repo");
        let mut drive = Command::new("node")
            .args(["test/update-drive.mjs", "0.5.1"])
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("run node test/update-drive.mjs");
        let published = published(drive.stdout.take().expect("the fixture's stdout"));
        let dir = temp_dir("testnet");
        let config = Config {
            dir: dir.clone(),
            store: dir.join("store"),
            upgrade: published.link,
            version: "0.5.0".into(),
            app: dir.join(BUNDLE_NAME),
            name: BUNDLE_NAME.into(),
            rejected: None,
            bootstrap: Some(published.bootstrap),
        };
        let (updater, events) = spawn(&config).expect("start the updater worklet");
        let events = events_of(events);
        let (version, app) = loop {
            match events.recv_timeout(Duration::from_secs(60)).expect("the update within a minute") {
                Event::Updated { version, app } => break (version, app),
                Event::Error { message, .. } => panic!("the updater failed: {message}"),
                _ => {}
            }
        };
        // The worklet exits on its own only once it has closed its swarm and store.
        let closed = updater.close();
        drop(drive.stdin.take());
        drive.wait().expect("the fixture exits once its stdin ends");

        assert!(closed, "the updater closes its swarm and store and exits when the app ends its pipe");
        assert_eq!(version, "0.5.1");
        assert!(app.starts_with(dir.join("pear-runtime/next")), "{}", app.display());
        let binary = fs::read_to_string(app.join("Contents/MacOS/PearTube")).expect("the staged binary");
        assert_eq!(binary, "PearTube 0.5.1");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }
}
