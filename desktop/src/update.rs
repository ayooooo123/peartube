//! A separate Bare worklet stages OTA updates beside app data for atomic replacement.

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

pub const VERSION: &str = env!("PEARTUBE_VERSION");

pub const BUNDLE_NAME: &str = concat!(env!("PEARTUBE_PRODUCT_NAME"), ".app");

#[cfg(feature = "updater")]
pub const UPGRADE_LINK: Option<&str> = option_env!("PEARTUBE_UPGRADE_LINK");
#[cfg(not(feature = "updater"))]
pub const UPGRADE_LINK: Option<&str> = None;

/// DHT bootstrap nodes (`host:port,...`), for test builds on a local testnet. Releases use the
/// public DHT.
const UPGRADE_BOOTSTRAP: Option<&str> = option_env!("PEARTUBE_UPGRADE_BOOTSTRAP");

#[derive(Debug, PartialEq, Eq)]
pub enum Plan {
    Off,
    /// Atomic replacement requires a writable bundle on the same volume as app data.
    MoveToApplications,
    Run(Config),
}

/// The updater's options: worklet/updater-core.js's `startUpdater` options.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Config {
    pub dir: PathBuf,
    pub store: PathBuf,
    pub upgrade: String,
    pub version: String,
    pub app: PathBuf,
    pub name: String,
    /// A version that failed to start on this machine, which the updater leaves alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bootstrap: Option<Vec<String>>,
}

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

fn replaceable(app: &Path, data_dir: &Path) -> bool {
    let (Ok(bundle), Ok(data)) = (fs::metadata(app), fs::metadata(data_dir)) else {
        return false;
    };
    bundle.dev() == data.dev() && writable(app) && app.parent().is_some_and(writable)
}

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
    UpdateScheduled { delay: u64 },
    Skipped { version: String },
    UpdatingProgress { bytes: u64 },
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
    /// Only log validated event fields. Paths and error messages can expose private data.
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

#[cfg(feature = "updater")]
fn is_inside(path: &Path, dir: &Path) -> bool {
    use std::path::Component;
    path != dir
        && path.starts_with(dir)
        && path.components().all(|c| matches!(c, Component::RootDir | Component::Normal(_)))
}

pub enum Status {
    Off,
    MoveToApplications,
    Running { events: mpsc::UnboundedReceiver<Event> },
}

#[cfg(feature = "updater")]
const CLOSE_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

pub struct Updater {
    #[cfg(feature = "updater")]
    worklet: std::sync::Arc<bare_kit::Worklet>,
    /// Whether [`Updater::close`] ran: the pipe ends once.
    #[cfg(feature = "updater")]
    closing: std::sync::atomic::AtomicBool,
}

#[cfg(feature = "updater")]
impl Updater {
    /// Returns false if the worklet had to be terminated after the grace period.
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

#[cfg(not(feature = "updater"))]
pub fn start(_data_dir: &Path, _store_dir: &Path) -> io::Result<Status> {
    Ok(Status::Off)
}

pub fn stop() {
    let updater = {
        let mut running = running();
        running.stopped = true;
        running.updater.take()
    };
    drop(updater);
}

#[cfg(feature = "updater")]
static BUNDLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/updater.bundle"));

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

#[cfg(all(test, feature = "updater"))]
mod worklet_tests {
    use super::tests::temp_dir;
    use super::*;
    use futures_util::StreamExt;
    use std::io::{BufRead, BufReader};
    use std::process::{ChildStdout, Command, Stdio};
    use std::sync::mpsc as std_mpsc;
    use std::time::Duration;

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
