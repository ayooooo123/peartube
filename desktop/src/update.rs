//! Pear OTA updates for the Mac app.
//!
//! A build made with an upgrade link (`PEARTUBE_UPGRADE_LINK` and the `updater` feature, which
//! desktop/bundle.sh sets together) runs worklet/updater.js in a second bare-kit worklet beside
//! the engine. pear-runtime-updater follows the link's drive and stages each newer app bundle
//! under `<data>/pear-runtime/next`, and the worklet reports what it does as [`Event`]s. A build
//! without a link has no updater: [`start`] returns [`Status::Off`]. Its Corestore lives in the
//! app's cache folder (`<store>/pear-runtime/corestore`), which backups skip: peers serve it again.
//!
//! The user installs a staged bundle by restarting into it ([`restart_into`]): the app records
//! it in `<data>/pear-runtime/apply.json`, starts this executable as the update helper
//! ([`FINISH_UPDATE`]), and quits. Once it has quit, the helper ([`finish_update`]) swaps the
//! bundles, keeps the replaced one in `pear-runtime/previous`, and starts the new version, which
//! confirms the update as it starts ([`confirm`]). If the new version quits before that, the
//! helper puts the previous one back and starts it, and the updater leaves that version alone.
//! The updater's own store keeps every version it downloaded: nothing clears it yet.

use std::ffi::CString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_channel::mpsc;
use serde::{Deserialize, Serialize};

use crate::state_file::{StateFileError, load_json_state, save_json_state};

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

/// The argument that starts this executable as the update helper instead of the app: [`finish`].
pub const FINISH_UPDATE: &str = "--finish-update";

// What updates delete is the updater's own, and nothing else. `<data>` is
// `Library/Application Support/PearTube` and `<store>` is `Library/Caches/PearTube`.
// - In `<data>/pear-runtime`: the staged bundle under `next/` once it is installed (the
//   updater also empties `next/` as it starts), then `apply.json` and the replaced bundle in
//   `previous/` once the new version confirms, is rolled back, or stays ([`finish_update`]).
// Never the engine's store or the user's files: `<data>/node`, `<store>/node`, `trackers/`,
// `cast/`, settings, or media.

/// In `<data>/pear-runtime`: the update the user restarted into ([`Apply`]), until the new
/// version confirms it.
const APPLY: &str = "apply.json";
/// In `<data>/pear-runtime`: the version that quit before it confirmed ([`Apply`]), which the
/// updater leaves alone.
const REJECTED: &str = "rejected.json";
/// In `<data>/pear-runtime`: the bundle an update replaced, until the new version confirms.
const PREVIOUS: &str = "previous";
/// In `<data>/pear-runtime`: the lock an update helper holds as long as it runs
/// ([`helper_runs`]).
const HELPER_LOCK: &str = "helper.lock";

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
        Plan::Run(mut config) => {
            config.rejected = rejected(data_dir)?;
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

/// An update the user restarts into: the new version, and its bundle staged under `next`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Apply {
    pub version: String,
    pub app: PathBuf,
    /// This restart into the update ([`restart_into`]): only the helper started for it installs
    /// it, once, and decides how it ended.
    #[serde(default)]
    pub attempt: u64,
    /// The helper swapped the staged bundle in: the app is the new version, which has not
    /// confirmed yet.
    #[serde(default)]
    pub installed: bool,
    /// The new version is about to open the engine's store, or has: [`opening_store`].
    #[serde(default)]
    pub opened: bool,
    /// The new version quit before it confirmed, after it opened the store, and stays:
    /// [`Finished::Kept`].
    #[serde(default)]
    pub kept: bool,
    /// The helper decided to roll the new version back, which never opened the store, and
    /// is putting the previous version back. If it stops part-way, the app keeps the bundle
    /// installed, and finishes the record if that is the previous version ([`check_installed`]).
    #[serde(default)]
    pub rolling_back: bool,
}

/// What the app tells the user about updates.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum State {
    /// Nothing.
    #[default]
    Idle,
    /// See [`Plan::MoveToApplications`].
    MoveToApplications,
    /// A new version is staged: restarting installs it.
    Ready(Apply),
    /// The newest version quit before it was up on this machine, so the updater leaves it alone.
    Rejected { version: String },
    /// The newest version needs at least `minver` to update in place: this version is too old.
    TooOld { minver: String },
    /// This version quit as it first started, after it opened the store, so the update could
    /// not be undone safely and stayed ([`Finished::Kept`]).
    NotUndone { version: String },
    /// The updater failed; update.log says how.
    Failed,
}

impl State {
    /// Recovery must not depend on unlocking the engine, even if a player is behind the gate.
    pub fn strip_visible(&self, locked: bool, video: bool) -> bool {
        (locked || !video) && !matches!(self, Self::Idle)
    }

    /// What to tell once the updater reports `event`. A staged update stays on offer until a
    /// newer one replaces it, whatever the updater reports about the versions after it.
    pub fn after(self, event: Event) -> Self {
        match (self, event) {
            (_, Event::Updated { version, app }) => Self::Ready(Apply { version, app, ..Apply::default() }),
            (ready @ Self::Ready(_), _) => ready,
            (kept @ Self::NotUndone { .. }, Event::Error { .. }) => kept,
            (_, Event::Skipped { version }) => Self::Rejected { version },
            (_, Event::MinverRequired { minver }) => Self::TooOld { minver },
            (_, Event::Error { .. }) => Self::Failed,
            (state, Event::UpdateScheduled { .. } | Event::UpdatingProgress { .. }) => state,
        }
    }

    /// What to tell as the app starts, once it confirmed its update (`confirmed`, [`confirm`])
    /// and started the updater, or not (`updater_started`): an update that stayed though it
    /// could not be undone shows whether the updater started or not, as nothing else records it
    /// once confirmed.
    pub fn at_start(confirmed: Option<Apply>, updater_started: bool) -> Self {
        match confirmed {
            Some(update) if update.kept => Self::NotUndone { version: update.version },
            _ if !updater_started => Self::Failed,
            _ => Self::Idle,
        }
    }
}

/// Confirms the update if `apply.json` records this version as installed: the helper
/// stops waiting for it ([`finish_update`]), and `apply.json` and the bundle it replaced go.
/// The update it confirmed. Every build confirms, with an updater or not: one that did not
/// would be rolled back.
pub fn confirm(data_dir: &Path) -> io::Result<Option<Apply>> {
    let runtime = data_dir.join("pear-runtime");
    let apply = runtime.join(APPLY);
    match load_json_state::<Apply>(&apply).map_err(io::Error::other)? {
        Some(update) if update.installed && update.version == VERSION => {
            fs::remove_file(&apply)?;
            cleanup_previous(data_dir);
            Ok(Some(update))
        }
        _ => Ok(None),
    }
}

/// Checks the update that the app `exe` runs may have restarted into, as it starts with the app's
/// lock held, before anything opens the engine's store. main.rs calls it; an error quits the app.
/// Only the update helper swaps bundles; this never does.
/// - While a helper runs, it decides: a bundle that it swapped in for an update to another
///   version (the drive named one version, and the bundle runs another) quits, and the helper
///   puts the previous version back. Anything else starts, and changes nothing.
/// - Once no helper runs, the installed bundle stays, whichever it is. The update's own bundle
///   starts, and finishes the update as it confirms ([`confirm`]); if it runs another version
///   than it names and never opened the store, it starts without the store ([`opening_store`]),
///   and says so in update.log. Any other bundle is the previous version: the update did not get
///   in, was undone, or was rolled back, and its record and `previous` go ([`finish_rollback`]
///   for a rollback).
pub fn check_installed(data_dir: &Path, exe: &Path) -> io::Result<()> {
    check_installed_as(data_dir, exe, VERSION)
}

fn check_installed_as(data_dir: &Path, exe: &Path, running: &str) -> io::Result<()> {
    let runtime = data_dir.join("pear-runtime");
    let update = read_apply(&runtime.join(APPLY))?;
    if update.is_none() && !runtime.join(PREVIOUS).exists() {
        return Ok(());
    }
    let named = installed_version(exe)?;
    if helper_runs(data_dir)? {
        if named.as_deref().is_some_and(|v| v != running)
            || update.as_ref().is_some_and(|u| store_refused(u, running))
        {
            return Err(other_version());
        }
        return Ok(());
    }
    // A replacement attempt can overwrite apply.json without ever replacing the bad bundle.
    // Leave its recovery copy alone until the helper swaps in a verified replacement.
    if named.as_deref().is_some_and(|v| v != running) {
        log_or_print(data_dir, "installed version mismatch: the engine will not open the store");
        return Ok(());
    }
    match update {
        Some(update) if named.as_deref() == Some(update.version.as_str()) => {
            // The helper may have stopped between the swap and recording it. Only a matching
            // bundle can complete that record; a pending attempt alone must never confirm.
            if !update.installed
                && let Err(err) = save_apply(&runtime.join(APPLY), &Apply { installed: true, ..update })
            {
                log_or_print(data_dir, &format!("could not record the installed update ({:?})", err.kind()));
            }
            Ok(())
        }
        Some(update) if update.rolling_back => {
            if let Err(err) = finish_rollback(data_dir) {
                let line =
                    format!("could not finish rolling back from {} ({:?})", safe_version(&update.version), err.kind());
                log_or_print(data_dir, &line);
            }
            Ok(())
        }
        other => {
            if other.is_some() {
                fs::remove_file(runtime.join(APPLY))?;
            }
            cleanup_previous(data_dir);
            Ok(())
        }
    }
}

// Once the previous bundle is no longer needed, cleanup must not prevent a launch.
fn cleanup_previous(data_dir: &Path) {
    if let Err(err) = remove_dir_all_if_exists(&data_dir.join("pear-runtime").join(PREVIOUS)) {
        log_or_print(data_dir, &format!("previous bundle cleanup deferred ({:?})", err.kind()));
    }
}

fn store_refused(update: &Apply, running: &str) -> bool {
    update.installed && !update.rolling_back && !update.opened && update.version != running
}

// The signed bundle is independent of apply.json, which confirmation can remove before Worker starts.
fn installed_version(exe: &Path) -> io::Result<Option<String>> {
    let Some(app) = bundle_of(exe) else { return Ok(None) };
    Ok(Some(bundle_version(app)?.ok_or_else(other_version)?))
}

fn bundle_version(app: &Path) -> io::Result<Option<String>> {
    let plist = fs::read_to_string(app.join("Contents/Info.plist"))?;
    Ok(plist_string(&plist, "CFBundleShortVersionString").map(str::to_string))
}

fn log_or_print(data_dir: &Path, line: &str) {
    if let Err(err) = log(data_dir, line) {
        eprintln!("peartube: update.log ({:?}): {line}", err.kind());
    }
}

/// Whether an update helper runs for this data folder: it holds [`HELPER_LOCK`] from its start
/// until just before it starts the app for the last time ([`finish_update`]), and the lock goes
/// with its process.
fn helper_runs(data_dir: &Path) -> io::Result<bool> {
    match open_helper_lock(data_dir)?.try_lock() {
        Ok(()) => Ok(false),
        Err(fs::TryLockError::WouldBlock) => Ok(true),
        Err(fs::TryLockError::Error(err)) => Err(err),
    }
}

/// The update helper's lock, held until it is dropped: one helper at a time runs.
fn lock_helper(data_dir: &Path) -> io::Result<fs::File> {
    let file = open_helper_lock(data_dir)?;
    file.lock()?;
    Ok(file)
}

fn open_helper_lock(data_dir: &Path) -> io::Result<fs::File> {
    let runtime = data_dir.join("pear-runtime");
    fs::create_dir_all(&runtime)?;
    fs::OpenOptions::new().create(true).truncate(false).write(true).open(runtime.join(HELPER_LOCK))
}

/// Finishes a rollback once the previous version is back in place: `apply.json` becomes
/// `rejected.json`, which the updater leaves alone, and the rejected bundle in `previous` goes.
fn finish_rollback(data_dir: &Path) -> io::Result<()> {
    let runtime = data_dir.join("pear-runtime");
    fs::rename(runtime.join(APPLY), runtime.join(REJECTED))?;
    durable("record the rejected version");
    remove_dir_all_if_exists(&runtime.join(PREVIOUS))?;
    durable("remove the rejected version");
    Ok(())
}

fn other_version() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "this executable is not the version the update installed")
}

/// A step of the update helper that stays done if the helper stops right after it. The crash
/// tests stop it there ([`apply_tests::crashes_after`]).
fn durable(step: &'static str) {
    #[cfg(test)]
    if apply_tests::crashes_after(step) {
        panic!("the helper stops after: {step}");
    }
    let _ = step;
}

/// Marks in `apply.json` that the app `exe`, this version, is about to open the engine's store,
/// if the user restarted into it and it has not confirmed yet: from then on, rolling back would
/// run the previous version on a store that this one may have changed ([`finish_update`]).
/// Refuses a bundle that must not open the store ([`store_refused`]). worker.rs calls it before
/// it starts the engine.
pub fn opening_store(data_dir: &Path, exe: &Path) -> io::Result<()> {
    opening_store_as(data_dir, exe, VERSION)
}

fn opening_store_as(data_dir: &Path, exe: &Path, running: &str) -> io::Result<()> {
    if installed_version(exe)?.as_deref().is_some_and(|v| v != running) {
        return Err(other_version());
    }
    let path = data_dir.join("pear-runtime").join(APPLY);
    match read_apply(&path)? {
        Some(update) if store_refused(&update, running) => Err(other_version()),
        // A rollback that never swapped this version out is over: it opens the store, and stays.
        Some(update) if update.version == running && !update.opened => {
            save_apply(&path, &Apply { opened: true, rolling_back: false, ..update })
        }
        _ => Ok(()),
    }
}

fn read_apply(path: &Path) -> io::Result<Option<Apply>> {
    load_json_state::<Apply>(path).map_err(io::Error::other)
}

/// Saves `update` in `apply.json` at `path`. A record in place whose folder did not sync is
/// saved: every later read in this boot sees it, so what the helper and the app do next must
/// match it, not undo the step it records.
fn save_apply(path: &Path, update: &Apply) -> io::Result<()> {
    match save_json_state(path, update) {
        Ok(()) | Err(StateFileError::Unsynced { .. }) => Ok(()),
        Err(err) => Err(io::Error::other(err)),
    }
}

/// The version that quit before it confirmed on this machine, if any.
#[cfg(feature = "updater")]
fn rejected(data_dir: &Path) -> io::Result<Option<String>> {
    let path = data_dir.join("pear-runtime").join(REJECTED);
    Ok(load_json_state::<Apply>(&path).map_err(io::Error::other)?.map(|update| update.version))
}

/// Restarts into the staged update `update`: records it as a new attempt, and starts the update
/// helper for that attempt ([`finish`]), which installs it once this app has quit. The caller
/// quits next. A second restart before the app quits replaces the first, whose helper then
/// does nothing.
pub fn restart_into(data_dir: &Path, update: &Apply) -> io::Result<()> {
    use std::os::unix::process::CommandExt;

    let attempt = record(data_dir, update)?;
    // A process group of its own, so that it outlives the app. It keeps the app's environment,
    // and passes it on to the version it starts.
    Command::new(std::env::current_exe()?)
        .arg(FINISH_UPDATE)
        .arg(attempt.to_string())
        .stdin(Stdio::null())
        .process_group(0)
        .spawn()?;
    Ok(())
}

/// Records in `apply.json` a new attempt to restart into `update`, not installed yet. The attempt.
fn record(data_dir: &Path, update: &Apply) -> io::Result<u64> {
    use std::hash::{BuildHasher, Hasher};

    // Each RandomState hashes with keys of its own: a number that no other restart has.
    let attempt = std::hash::RandomState::new().build_hasher().finish();
    let record = Apply { version: update.version.clone(), app: update.app.clone(), attempt, ..Apply::default() };
    save_apply(&data_dir.join("pear-runtime").join(APPLY), &record)?;
    Ok(attempt)
}

/// The update helper, which main.rs runs for [`FINISH_UPDATE`] and the attempt after it:
/// [`finish_update`] for this executable. It has no window, so it says how it went in
/// update.log.
pub fn finish(data_dir: &Path, attempt: Option<&str>) {
    let finished = match attempt.and_then(|attempt| attempt.parse::<u64>().ok()) {
        Some(attempt) => std::env::current_exe()
            .and_then(fs::canonicalize)
            .map_err(|err| Failure::new("find this executable", err))
            .and_then(|exe| finish_update(data_dir, &exe, attempt)),
        None => Err(Failure::new("tell which restart to finish", io::ErrorKind::InvalidInput.into())),
    };
    report(data_dir, &finished);
}

/// Says in update.log how the helper's restart ended: what happened and the version, or the
/// step that failed and the kind of error. Never a path or an error's own words, which can
/// name the user's folders.
fn report(data_dir: &Path, finished: &Result<Finished, Failure>) {
    let line = match finished {
        Ok(finished) => finished.to_string(),
        Err(failure) => format!("the update did not finish: {failure}"),
    };
    if let Err(err) = log(data_dir, &line) {
        eprintln!("peartube: update.log ({:?}): {line}", err.kind());
    }
}

/// Why the update helper did not finish: the step that failed, and the error. Shown as the step
/// and the error's kind only ([`report`]).
#[derive(Debug)]
pub struct Failure {
    step: &'static str,
    error: io::Error,
}

impl Failure {
    fn new(step: &'static str, error: io::Error) -> Self {
        Self { step, error }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "could not {} ({:?})", self.step, self.error.kind())
    }
}

/// Names the step that an io error failed: a [`Failure`].
trait Step<T> {
    fn step(self, step: &'static str) -> Result<T, Failure>;
}

impl<T> Step<T> for io::Result<T> {
    fn step(self, step: &'static str) -> Result<T, Failure> {
        self.map_err(|error| Failure::new(step, error))
    }
}

/// How a restart into an update ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Finished {
    /// The new version is up: it confirmed the update.
    Confirmed { version: String },
    /// The new version quit before it confirmed, as `cause` says, and before it opened the
    /// engine's store: the previous version is back and started, and the updater leaves this
    /// one alone.
    RolledBack { version: String, cause: String },
    /// The new version quit before it confirmed, as `cause` says, but after it opened the
    /// engine's store, which the previous version may not read: the new version stays and
    /// starts again, and says so as it confirms ([`State::NotUndone`]).
    Kept { version: String, cause: String },
    /// `apply.json` holds another restart than this helper's, or this one installed already:
    /// its own helper finishes it, and this one changes and starts nothing.
    Claimed,
}

/// What update.log says: the version's numbers ([`safe_version`]), and the cause an exit status
/// or an error kind.
impl std::fmt::Display for Finished {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Confirmed { version } => write!(f, "updated to {}", safe_version(version)),
            Self::RolledBack { version, cause } => {
                write!(f, "rolled back from {}, which quit before it was up: {cause}", safe_version(version))
            }
            Self::Kept { version, cause } => write!(
                f,
                "kept {}, which quit before it was up but after it opened the store: {cause}",
                safe_version(version)
            ),
            Self::Claimed => write!(f, "another update helper finishes this restart"),
        }
    }
}

/// Finishes the restart `attempt` once the app that `exe` runs has quit: installs the update in
/// `apply.json` ([`install`]) and starts the new version. If that quits before it confirms
/// ([`confirm`]) and before it opened the engine's store ([`opening_store`]), puts the previous
/// version back, records the new one in `rejected.json`, and starts the previous one. If it
/// quits after it opened the store, which the previous version may not read
/// ([`previous_opens_store`]), the new version stays. If the update cannot be installed, starts
/// the app as it was. Until the app's lock is free, it changes and starts nothing: the app may
/// still be quitting. It holds the helper's lock ([`helper_runs`]) until it starts the app for
/// the last time: one helper runs at a time, and the app that starts then knows that none does.
/// It is the only one that swaps bundles.
pub fn finish_update(data_dir: &Path, exe: &Path, attempt: u64) -> Result<Finished, Failure> {
    let app = bundle_of(exe).ok_or_else(|| Failure::new("find the app bundle", io::ErrorKind::NotFound.into()))?;
    let helper = lock_helper(data_dir).step("wait for another update helper")?;
    let no_app_runs = lock_instance(data_dir).step("wait for the app to quit")?;
    let version = match install(data_dir, app, exe, attempt) {
        Ok(Some(version)) => version,
        Ok(None) => return Ok(Finished::Claimed),
        Err(failure) => {
            drop((no_app_runs, helper));
            Command::new(exe).spawn().step("install the update, nor start the app again")?;
            return Err(failure);
        }
    };
    drop(no_app_runs);
    let runtime = data_dir.join("pear-runtime");
    let apply = runtime.join(APPLY);
    let cause = match Command::new(exe).spawn() {
        Ok(child) => match quit_before_confirming(child, &apply).step("wait for the new version")? {
            None => return Ok(Finished::Confirmed { version }),
            Some(status) => format!("it quit with {status}"),
        },
        Err(err) => format!("it did not start ({:?})", err.kind()),
    };
    // A launch of the new version that the user started meanwhile may still be up, and have
    // confirmed: decide once no PearTube runs. Another restart in `apply.json` came from a
    // version that was up, so this one confirmed.
    let no_app_runs = lock_instance(data_dir).step("wait for the new version to quit")?;
    let update = match read_apply(&apply).step("read apply.json")? {
        Some(update) if update.attempt == attempt && update.installed => update,
        _ => return Ok(Finished::Confirmed { version }),
    };
    let previous = runtime.join(PREVIOUS);
    if update.opened && !previous_opens_store(&previous.join(BUNDLE_NAME)).step("read the store's format")? {
        save_apply(&apply, &Apply { kept: true, ..update }).step("record that the update stays")?;
        durable("record that the update stays");
        cleanup_previous(data_dir);
        durable("remove the previous version");
        drop((no_app_runs, helper));
        Command::new(exe).spawn().step("start the new version again")?;
        return Ok(Finished::Kept { version, cause });
    }
    // Recorded first: if this helper stops part-way, the app that starts next keeps whichever
    // bundle is installed, and finishes the record if that is the previous one
    // ([`check_installed`]).
    save_apply(&apply, &Apply { rolling_back: true, ..update }).step("record the rollback")?;
    durable("record the rollback");
    swap(&previous.join(BUNDLE_NAME), app).step("put the previous version back")?;
    durable("put the previous version back");
    let recorded = finish_rollback(data_dir).step("record the rejected version");
    drop((no_app_runs, helper));
    // The previous version is installed, recorded or not: it starts, and finishes the record.
    Command::new(exe).spawn().step("start the previous version")?;
    recorded?;
    Ok(Finished::RolledBack { version, cause })
}

/// Installs the restart `attempt` once the app has quit, its lock held: checks the bundle staged
/// for it ([`staged_bundle`]), swaps that in for `app`, moves the replaced bundle to `previous`,
/// and records the update as installed. The update's version; none if `apply.json` holds
/// another restart, or this one installed already, so that a second helper cannot discard the
/// copy that the first may roll back to.
fn install(data_dir: &Path, app: &Path, exe: &Path, attempt: u64) -> Result<Option<String>, Failure> {
    let runtime = data_dir.join("pear-runtime");
    let apply = runtime.join(APPLY);
    let update = match read_apply(&apply).step("read apply.json")? {
        Some(update) if update.attempt == attempt && !update.installed => update,
        _ => return Ok(None),
    };
    let exe_name =
        exe.file_name().ok_or_else(|| Failure::new("name the app's executable", io::ErrorKind::NotFound.into()))?;
    let staged = staged_bundle(data_dir, &update, exe_name).step("check the staged update")?;
    // Until the swap succeeds, `previous` may be the only usable recovery copy.
    swap(&staged, app).step("swap the bundles")?;
    durable("swap the bundles");
    let replaced = match keep_previous(&staged, &runtime.join(PREVIOUS)) {
        Ok(replaced) => replaced,
        Err(failure) => {
            swap(&staged, app).step("swap the bundles back")?;
            durable("swap the bundles back");
            return Err(failure);
        }
    };
    durable("keep the previous version");
    let installed = Apply { installed: true, ..update };
    if let Err(err) = save_apply(&apply, &installed) {
        // Not recorded, the update could not be rolled back: undo it.
        fs::rename(&replaced, &staged).step("undo the update")?;
        durable("undo: move the previous version out");
        swap(&staged, app).step("undo the update")?;
        durable("undo: swap the bundles back");
        return Err(Failure::new("record the update as installed", err));
    }
    durable("record the update as installed");
    Ok(Some(installed.version))
}

/// Move the replaced bundle out of `next` before the updater empties it at startup.
fn keep_previous(staged: &Path, previous: &Path) -> Result<PathBuf, Failure> {
    remove_dir_all_if_exists(previous).step("clear an earlier update")?;
    durable("clear an earlier update");
    fs::create_dir(previous).step("make room for the previous version")?;
    durable("make room for the previous version");
    let replaced = previous.join(BUNDLE_NAME);
    fs::rename(staged, &replaced).step("keep the previous version")?;
    Ok(replaced)
}

/// The bundle staged for `update`, checked as it is about to be swapped in, the app's lock held.
/// Its real path, which the swap uses. It must be
/// - where the updater stages bundles, `<data>/pear-runtime/next`, with no link on the way
///   from the data folder: through one, the swap would move a folder elsewhere in for the app;
/// - a whole app bundle named as the app's, whose executable `exe_name` is the app's, of
///   `update.version` (a plain version, which update.log may show);
/// - sealed by its signature (`codesign --verify --strict`): no file of the release is missing
///   or changed.
fn staged_bundle(data_dir: &Path, update: &Apply, exe_name: &std::ffi::OsStr) -> io::Result<PathBuf> {
    let next = data_dir.join("pear-runtime").join("next");
    let below = match update.app.strip_prefix(&next) {
        Ok(below) if is_inside(&update.app, &next) && update.app.ends_with(BUNDLE_NAME) => below,
        _ => return Err(invalid("the staged update is not a bundle under next")),
    };
    let staged = fs::canonicalize(data_dir)?.join("pear-runtime").join("next").join(below);
    if fs::canonicalize(&staged)? != staged {
        return Err(invalid("the staged update is reached through a link"));
    }
    let contents = staged.join("Contents");
    for dir in [&staged, &contents, &contents.join("MacOS")] {
        if !fs::symlink_metadata(dir)?.is_dir() {
            return Err(invalid("the staged update is not a whole bundle"));
        }
    }
    let executable = fs::symlink_metadata(contents.join("MacOS").join(exe_name))?;
    if !executable.is_file() || executable.mode() & 0o111 == 0 {
        return Err(invalid("the staged update has no executable"));
    }
    let plist = fs::read_to_string(contents.join("Info.plist"))?;
    if plist_string(&plist, "CFBundleExecutable") != exe_name.to_str()
        || plist_string(&plist, "CFBundleShortVersionString") != Some(update.version.as_str())
        || !is_version(&update.version)
    {
        return Err(invalid("the staged update is not the app and version it names"));
    }
    let sealed = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(&staged)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if !sealed.success() {
        return Err(invalid("the staged update's signature does not seal it"));
    }
    Ok(staged)
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// The string that `key` maps to in an XML property list, as desktop/bundle.sh writes Info.plist.
fn plist_string<'a>(plist: &'a str, key: &str) -> Option<&'a str> {
    let tag = format!("<key>{key}</key>");
    let value = plist[plist.find(&tag)? + tag.len()..].trim_start().strip_prefix("<string>")?;
    value.split_once("</string>").map(|(value, _)| value)
}

/// Whether `version` is a plain version: letters, digits, `.`, `-` and `+`.
fn is_version(version: &str) -> bool {
    (1..=64).contains(&version.len()) && version.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
}

/// Whether `previous`, the bundle an update replaced, can open the engine's store as the new
/// version left it: the store's format marker is not newer than the format `previous` reads.
/// The marker (a storage format guard that refuses a newer store with `STORAGE_FORMAT_TOO_NEW`)
/// is not in this build yet, so this cannot tell: a store that the new version opened is never
/// rolled back onto. Reading the marker belongs here, and nowhere else.
fn previous_opens_store(_previous: &Path) -> io::Result<bool> {
    Ok(false)
}

/// Waits until the new version, `child`, confirms (`apply` is gone), or quits first: then how.
fn quit_before_confirming(mut child: Child, apply: &Path) -> io::Result<Option<ExitStatus>> {
    loop {
        let status = child.try_wait()?;
        if !apply.try_exists()? {
            return Ok(None);
        }
        if status.is_some() {
            return Ok(status);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Swaps the files at `a` and `b` in one step: both exist, on one volume (`renamex_np(2)`).
fn swap(a: &Path, b: &Path) -> io::Result<()> {
    let a = CString::new(a.as_os_str().as_bytes()).map_err(io::Error::other)?;
    let b = CString::new(b.as_os_str().as_bytes()).map_err(io::Error::other)?;
    // SAFETY: both are NUL-terminated strings that outlive the call.
    if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// main.rs's single-instance lock in `data_dir`, once no PearTube holds it.
fn lock_instance(data_dir: &Path) -> io::Result<fs::File> {
    let file =
        fs::OpenOptions::new().create(true).truncate(false).write(true).open(data_dir.join("instance.lock"))?;
    file.lock()?;
    Ok(file)
}

fn remove_dir_all_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        removed => removed,
    }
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

/// Restarting into an update, with signed app bundles whose executables are shell scripts. The
/// new version's engine is this test binary's [`engine_of_a_test_bundle`]: the app's own checks
/// before it opens its store.
#[cfg(test)]
mod apply_tests {
    use super::tests::temp_dir;
    use super::*;
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    /// An app bundle at `app` of `version` whose executable runs `script`, signed ad hoc as
    /// desktop/bundle.sh signs releases, and that executable.
    fn script_app(app: &Path, version: &str, script: &str) -> PathBuf {
        let exe = app.join("Contents/MacOS/PearTube");
        fs::create_dir_all(exe.parent().expect("the MacOS folder")).expect("create the bundle");
        fs::write(&exe, format!("#!/bin/sh\n{script}\n")).expect("write the executable");
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).expect("make it executable");
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\">\n<dict>\n  \
             <key>CFBundleExecutable</key><string>PearTube</string>\n  \
             <key>CFBundleIdentifier</key><string>com.peartube.test</string>\n  \
             <key>CFBundleShortVersionString</key><string>{version}</string>\n</dict>\n</plist>\n"
        );
        fs::write(app.join("Contents/Info.plist"), plist).expect("write Info.plist");
        let signed = Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--timestamp=none"])
            .arg(app)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("run codesign");
        assert!(signed.success(), "sign {}", app.display());
        exe
    }

    /// One test at a time: these start processes, and macOS hands a process that is starting
    /// every file this test binary has open until it runs, flock locks included. A lock that a
    /// test dropped would stay held meanwhile, and an executable another test is writing open.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
        SERIAL.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Where the updater stages the new version's bundle in `data`.
    fn staged_in(data: &Path) -> PathBuf {
        data.join("pear-runtime/next/9.0/by-arch/darwin-arm64/app").join(BUNDLE_NAME)
    }

    /// The installed app in `dir/Applications`, with its data in `data`, restarting into
    /// `version`, whose executable then runs `update`. As it starts, the installed version
    /// appends `previous` to `dir/started`, and the update `update`. The installed executable,
    /// and the attempt.
    fn restarting(dir: &Path, data: &Path, version: &str, update: &str) -> (PathBuf, u64) {
        let started = dir.join("started");
        let installed = dir.join("Applications").join(BUNDLE_NAME);
        let exe = script_app(&installed, "0.4.0", &format!("# previous build\necho previous >> '{}'", started.display()));
        let staged = staged_in(data);
        script_app(&staged, version, &format!("echo update >> '{}'\n{update}", started.display()));
        let attempt = record(data, &Apply { version: version.into(), app: staged, ..Apply::default() })
            .expect("restart into the update");
        (exe, attempt)
    }

    // The old fixture simulates a different build; the staged program runs this test binary.
    fn fixture_version(exe: &Path) -> &'static str {
        if fs::read_to_string(exe).unwrap().lines().nth(1) == Some("# previous build") {
            "0.4.0"
        } else {
            VERSION
        }
    }

    /// The start of the app `exe`, as far as the engine's store: main.rs's check, then the
    /// engine's ([`opening_store`]), then the engine opens its store, which `<store>/opened`
    /// marks with a line of the version that `exe`'s bundle names. Then it confirms the update
    /// if `confirms`, and quits.
    fn engine_starts(data: &Path, exe: &Path, store: &Path, confirms: bool) -> io::Result<()> {
        let running = fixture_version(exe);
        check_installed_as(data, exe, running)?;
        opening_store_as(data, exe, running)?;
        fs::create_dir_all(store)?;
        let named = installed_version(exe)?.unwrap_or_default();
        let mut opened = fs::OpenOptions::new().create(true).append(true).open(store.join("opened"))?;
        io::Write::write_all(&mut opened, format!("{named}\n").as_bytes())?;
        if confirms {
            confirm(data)?;
        }
        Ok(())
    }

    /// The engine of a test bundle that [`engine`] runs: [`engine_starts`], in a process of its
    /// own. A test run without its variables has nothing for it to do.
    #[test]
    fn engine_of_a_test_bundle() {
        let (Some(data), Some(store), Some(exe)) = (
            std::env::var_os("PEARTUBE_TEST_DATA"),
            std::env::var_os("PEARTUBE_TEST_STORE"),
            std::env::var_os("PEARTUBE_TEST_EXE"),
        ) else {
            return;
        };
        let confirms = std::env::var_os("PEARTUBE_TEST_CONFIRMS").is_some();
        engine_starts(Path::new(&data), Path::new(&exe), Path::new(&store), confirms).expect("start the engine");
    }

    /// What a test bundle runs for its engine, which opens its store in `store` and then
    /// confirms the update if `confirms`: [`engine_of_a_test_bundle`], as the bundle's executable.
    /// It exits with a failure if the app's checks stop it, and appends its exit code to
    /// `<store>.exits` ([`exits`]).
    fn engine(data: &Path, store: &Path, confirms: bool) -> String {
        let test = std::env::current_exe().expect("this test binary");
        format!(
            "PEARTUBE_TEST_EXE=\"$0\" PEARTUBE_TEST_DATA='{}' PEARTUBE_TEST_STORE='{}' {} '{}' --exact \
             update::apply_tests::engine_of_a_test_bundle >/dev/null 2>&1\n\
             code=$?\necho $code >> '{}.exits'\nexit $code",
            data.display(),
            store.display(),
            if confirms { "PEARTUBE_TEST_CONFIRMS=1" } else { "" },
            test.display(),
            store.display()
        )
    }

    /// The exit codes of the test engines that ran on `store`, once `count` of them exited.
    fn exits(store: &Path, count: usize) -> String {
        let path = PathBuf::from(format!("{}.exits", store.display()));
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let exits = fs::read_to_string(&path).unwrap_or_default();
            if exits.lines().count() >= count || Instant::now() > deadline {
                return exits;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The sha256 of every file under `root` but the updater's own in `<data>/pear-runtime`:
    /// `apply.json`, `rejected.json`, `next/`, `previous/`, the helper's lock and `update.log`.
    fn files(root: &Path, data: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let own = [APPLY, REJECTED, "next", PREVIOUS, HELPER_LOCK, "update.log"]
            .map(|name| data.join("pear-runtime").join(name));
        let mut files = BTreeMap::new();
        let mut dirs = vec![root.to_path_buf()];
        while let Some(dir) = dirs.pop() {
            for entry in fs::read_dir(&dir).expect("list a folder") {
                let path = entry.expect("read a folder").path();
                if own.contains(&path) {
                    continue;
                }
                if path.is_dir() {
                    dirs.push(path);
                } else {
                    let sha = Sha256::digest(fs::read(&path).expect("read a file")).to_vec();
                    files.insert(path, sha);
                }
            }
        }
        files
    }

    /// The versions that started in `dir`, once they are `expected`.
    fn started(dir: &Path, expected: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let started = fs::read_to_string(dir.join("started")).unwrap_or_default();
            if started == expected || Instant::now() > deadline {
                return started;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// What started in `dir` within half a second.
    fn started_soon(dir: &Path) -> String {
        std::thread::sleep(Duration::from_millis(500));
        fs::read_to_string(dir.join("started")).unwrap_or_default()
    }

    #[test]
    fn a_restart_installs_the_update_and_starts_it() {
        let _serial = serial();
        let dir = temp_dir("restart");
        let data = dir.join("data");
        let (exe, attempt) = restarting(&dir, &data, VERSION, &engine(&data, &dir.join("store"), true));
        let finished = finish_update(&data, &exe, attempt).expect("finish the update");
        assert_eq!(finished, Finished::Confirmed { version: VERSION.into() });
        assert_eq!(exits(&dir.join("store"), 1), "0\n");
        assert_eq!(started(&dir, "update\n"), "update\n");
        assert!(fs::read_to_string(&exe).expect("the app").contains("update"));
        assert!(!data.join("pear-runtime").join(PREVIOUS).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn an_update_that_quits_before_it_opens_the_store_is_rolled_back() {
        let _serial = serial();
        let dir = temp_dir("roll-back");
        let data = dir.join("data");
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 1");
        let runtime = data.join("pear-runtime");
        let finished = finish_update(&data, &exe, attempt).expect("finish the update");
        assert!(matches!(&finished, Finished::RolledBack { version, .. } if version == "0.5.1"), "{finished:?}");
        // The previous version is the app again, and starts.
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        assert_eq!(started(&dir, "update\nprevious\n"), "update\nprevious\n");
        // The updater leaves 0.5.1 alone, and nothing of it is left.
        let rejected = load_json_state::<Apply>(&runtime.join(REJECTED)).expect("read rejected.json");
        assert_eq!(rejected.map(|update| update.version).as_deref(), Some("0.5.1"));
        assert!(!runtime.join(APPLY).exists());
        assert!(!runtime.join(PREVIOUS).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_rollback_cut_short_after_the_swap_back_is_finished_as_the_previous_version_starts() {
        let _serial = serial();
        let dir = temp_dir("rollback-cut");
        let data = dir.join("data");
        let runtime = data.join("pear-runtime");
        let apply = runtime.join(APPLY);
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 1");
        let app = bundle_of(&exe).expect("the app bundle");
        install(&data, app, &exe, attempt).expect("install the update");
        // The helper records the rollback and puts the previous version back, then stops.
        let update = read_apply(&apply).expect("read apply.json").expect("the update");
        save_apply(&apply, &Apply { rolling_back: true, ..update }).expect("record the rollback");
        swap(&runtime.join(PREVIOUS).join(BUNDLE_NAME), app).expect("put the previous version back");
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        // The previous version starts and finishes the rollback.
        check_installed_as(&data, &exe, "0.4.0").expect("start the previous version");
        let rejected = read_apply(&runtime.join(REJECTED)).expect("read rejected.json");
        assert_eq!(rejected.map(|update| update.version).as_deref(), Some("0.5.1"));
        assert!(!apply.exists());
        assert!(!runtime.join(PREVIOUS).exists());
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        engine_starts(&data, &exe, &dir.join("store"), true).expect("open the store");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    thread_local! {
        /// The step after which the helper stops on this thread: [`crashes_after`].
        static CRASH_AFTER: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    }

    /// Whether the helper stops after `step` ([`durable`]) on this thread, as a crash test
    /// asked; once.
    pub(super) fn crashes_after(step: &'static str) -> bool {
        CRASH_AFTER.with(|crash| {
            let crashes = crash.get() == Some(step);
            if crashes {
                crash.set(None);
            }
            crashes
        })
    }

    /// How a crash test's update goes: the new version quits before it opens the store, as one
    /// whose bundle runs another version than it names does, and is rolled back; or it opens the
    /// store and quits, and stays.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Flow {
        RolledBack,
        Kept,
    }

    /// The steps of [`install`] that stay done, in order.
    const INSTALL_STEPS: [&str; 5] = [
        "swap the bundles",
        "clear an earlier update",
        "make room for the previous version",
        "keep the previous version",
        "record the update as installed",
    ];

    /// A crash test: the update's flow, the step after which the helper stops, if it does, and
    /// the save of apply.json that fails (the first, the record of the install; the second, of
    /// the rollback or of the update staying), and how.
    #[derive(Debug, Clone, Copy)]
    struct Crash {
        flow: Flow,
        stop: Option<&'static str>,
        fails: Option<(usize, crate::state_file::tests::Fail)>,
    }

    impl Crash {
        /// Whether the new version starts as the helper waits for it.
        fn new_version_starts(&self) -> bool {
            let install_fails = self.fails.is_some_and(|(save, how)| save == 0 && how == crate::state_file::tests::Fail::Write);
            !install_fails && !self.stop.is_some_and(|step| INSTALL_STEPS.contains(&step) || step.starts_with("undo"))
        }
    }

    fn crashes() -> Vec<Crash> {
        use crate::state_file::tests::Fail;
        let mut crashes = Vec::new();
        for flow in [Flow::RolledBack, Flow::Kept] {
            let after: &[&str] = match flow {
                Flow::RolledBack => &[
                    "record the rollback",
                    "put the previous version back",
                    "record the rejected version",
                    "remove the rejected version",
                ],
                Flow::Kept => &["record that the update stays", "remove the previous version"],
            };
            for step in INSTALL_STEPS.iter().chain(after) {
                crashes.push(Crash { flow, stop: Some(step), fails: None });
            }
            for fails in [(0, Fail::Sync), (1, Fail::Sync), (0, Fail::Write), (1, Fail::Write)] {
                crashes.push(Crash { flow, stop: None, fails: Some(fails) });
            }
            for step in ["undo: move the previous version out", "undo: swap the bundles back"] {
                crashes.push(Crash { flow, stop: Some(step), fails: Some((0, Fail::Write)) });
            }
        }
        crashes
    }

    /// What a start leaves: `apply.json`, whether `previous` and `rejected.json` are there, and
    /// the version that the installed bundle names.
    fn state(data: &Path, app: &Path) -> (Option<Apply>, bool, bool, Option<String>) {
        let runtime = data.join("pear-runtime");
        (
            read_apply(&runtime.join(APPLY)).expect("read apply.json"),
            runtime.join(PREVIOUS).exists(),
            runtime.join(REJECTED).exists(),
            bundle_version(app).expect("the installed bundle's Info.plist"),
        )
    }

    /// One crash test, as the user would go on: the helper stops or fails as `crash` says, then
    /// the app starts three times, the helper of the same restart runs again, and the app starts
    /// once more. Each start: the app starts, and the installed bundle opens the store unless it
    /// runs another version than it names; one whole bundle is installed; the second and later
    /// starts change nothing; the previous version never opens a store that the new one opened;
    /// the user's files stay as they were.
    fn crash_and_start(crash: Crash) {
        let dir = temp_dir("crash");
        let data = dir.join("data");
        let store = dir.join("store");
        for (path, contents) in [
            ("instance.lock", ""),
            ("settings.json", "{\"theme\":\"dark\"}"),
            ("node/identity.json", "identity"),
            ("trackers/list.json", "trackers"),
            ("cast/devices.json", "devices"),
        ] {
            let path = data.join(path);
            fs::create_dir_all(path.parent().expect("a folder")).expect("make a folder");
            fs::write(path, contents).expect("write a user file");
        }
        let user_files = files(&data, &data);
        let named = match crash.flow {
            Flow::RolledBack => format!("{VERSION}-named"),
            Flow::Kept => VERSION.to_string(),
        };
        let app = dir.join("Applications").join(BUNDLE_NAME);
        let exe = script_app(&app, "0.4.0", &format!("# previous build\n{}", engine(&data, &store, true)));
        let staged = staged_in(&data);
        script_app(&staged, &named, &engine(&data, &store, false));
        let attempt =
            record(&data, &Apply { version: named.clone(), app: staged, ..Apply::default() }).expect("restart");
        let apply = data.join("pear-runtime").join(APPLY);

        CRASH_AFTER.with(|stop| stop.set(crash.stop));
        if let Some((save, how)) = crash.fails {
            crate::state_file::tests::fail_save(&apply, save, how);
        }
        let helped = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| finish_update(&data, &exe, attempt)));
        CRASH_AFTER.with(|stop| stop.set(None));
        crate::state_file::tests::fail_none();
        assert_eq!(helped.is_err(), crash.stop.is_some(), "the helper stops where it should: {helped:?}");
        let decision_failed = matches!(crash.fails, Some((1, crate::state_file::tests::Fail::Write)));
        if decision_failed {
            assert!(matches!(helped, Ok(Err(_))), "a failed decision cannot trigger another launch");
        }
        let ran = usize::from(crash.new_version_starts()) + usize::from(helped.is_ok() && !decision_failed);
        assert_eq!(exits(&store, ran).lines().count(), ran, "the app the helper started quits");

        let start = |seen: &mut Vec<_>| {
            let running = fixture_version(&exe);
            check_installed_as(&data, &exe, running).expect("the app starts");
            let opened = opening_store_as(&data, &exe, running).is_ok();
            if opened {
                engine_starts(&data, &exe, &store, true).expect("the engine starts");
            }
            let state = state(&data, &app);
            let installed = state.3.clone();
            assert!(installed.as_deref() == Some("0.4.0") || installed.as_deref() == Some(named.as_str()), "{installed:?}");
            assert!(fs::metadata(&exe).expect("the installed executable").permissions().mode() & 0o111 != 0);
            let runs_another = crash.flow == Flow::RolledBack && installed.as_deref() == Some(named.as_str());
            assert_eq!(opened, !runs_another, "only a bundle that runs another version than it names starts without the store");
            seen.push(state);
        };
        let mut seen = Vec::new();
        for _ in 0..3 {
            start(&mut seen);
        }
        assert_eq!(seen[1], seen[2], "a second start changes nothing");
        // The helper of the same restart again: it installs nothing.
        let ran = exits(&store, 0).lines().count();
        let again = finish_update(&data, &exe, attempt);
        assert!(matches!(again, Ok(Finished::Claimed) | Err(_)), "{again:?}");
        if again.is_err() {
            exits(&store, ran + 1);
        }
        start(&mut seen);
        assert_eq!(seen[3], seen[2], "a helper again changes nothing");

        let opened = fs::read_to_string(store.join("opened")).unwrap_or_default();
        if crash.flow == Flow::RolledBack {
            assert!(!opened.lines().any(|line| line == named), "{opened}");
        } else if let Some(first) = opened.lines().position(|line| line == named) {
            assert!(!opened.lines().skip(first).any(|line| line == "0.4.0"), "{opened}");
        }
        assert_eq!(files(&data, &data), user_files, "the user's files");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    /// Every step of the helper that stays done, and every save of apply.json that fails: the
    /// helper stops right after the step, or goes on past the failure, and the app starts
    /// ([`crash_and_start`]). Each crash that fails is named.
    #[test]
    fn the_app_starts_with_one_whole_bundle_wherever_the_helper_stops() {
        let _serial = serial();
        let crashes = crashes();
        let failed: Vec<String> = crashes
            .iter()
            .filter_map(|crash| {
                std::panic::catch_unwind(|| crash_and_start(*crash)).err().map(|err| {
                    let why = err
                        .downcast_ref::<String>()
                        .cloned()
                        .or_else(|| err.downcast_ref::<&str>().map(|why| why.to_string()))
                        .unwrap_or_default();
                    format!("{crash:?}: {why}")
                })
            })
            .collect();
        assert!(failed.is_empty(), "{} of {} crashes:\n{}", failed.len(), crashes.len(), failed.join("\n"));
    }

    #[test]
    fn an_install_whose_record_is_in_place_but_not_synced_starts_the_update() {
        let _serial = serial();
        let dir = temp_dir("unsynced");
        let data = dir.join("data");
        let apply = data.join("pear-runtime").join(APPLY);
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", &format!("rm '{}'", apply.display()));
        // `installed: true` lands in apply.json, but its folder does not sync.
        crate::state_file::tests::fail_next(&apply, crate::state_file::tests::Fail::Sync);
        let finished = finish_update(&data, &exe, attempt);
        // The installed update matches the record: it starts, and confirms.
        assert_eq!(finished.ok(), Some(Finished::Confirmed { version: "0.5.1".into() }));
        assert!(fs::read_to_string(&exe).expect("the app").contains("update"));
        assert_eq!(started(&dir, "update\n"), "update\n");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_rollback_that_cannot_record_the_rejected_version_still_starts_the_previous_one() {
        let _serial = serial();
        let dir = temp_dir("rollback-record");
        let data = dir.join("data");
        let runtime = data.join("pear-runtime");
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 1");
        // Something in rejected.json's place: apply.json cannot become it.
        fs::create_dir_all(runtime.join(REJECTED).join("in-the-way")).expect("block rejected.json");
        let failed = finish_update(&data, &exe, attempt);
        assert!(failed.is_err(), "{failed:?}");
        // The previous version is back, and starts.
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        assert_eq!(started(&dir, "update\nprevious\n"), "update\nprevious\n");
        // It starts as the app was, and its engine opens the store; the record waits.
        check_installed_as(&data, &exe, "0.4.0").expect("start the previous version");
        engine_starts(&data, &exe, &dir.join("store"), false).expect("open the store");
        let update = read_apply(&runtime.join(APPLY)).expect("read apply.json");
        assert!(update.as_ref().is_some_and(|update| update.rolling_back && !update.opened), "{update:?}");
        let logged = fs::read_to_string(runtime.join("update.log")).expect("read update.log");
        assert!(logged.contains("could not finish rolling back from 0.5.1"), "{logged}");
        // Once rejected.json can be written, the next start records it.
        fs::remove_dir_all(runtime.join(REJECTED)).expect("unblock rejected.json");
        check_installed_as(&data, &exe, "0.4.0").expect("start again");
        let rejected = read_apply(&runtime.join(REJECTED)).expect("read rejected.json");
        assert_eq!(rejected.map(|update| update.version).as_deref(), Some("0.5.1"));
        assert!(!runtime.join(APPLY).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    /// [`crate::worker::Worker::spawn`], as the app starts its engine, in a child process whose
    /// data folder is `PEARTUBE_TEST_SPAWN`: run by
    /// [`the_worker_starts_no_engine_unless_the_update_lets_it_open_the_store`]. A no-op
    /// otherwise.
    #[test]
    fn worker_spawn_of_a_test_bundle() {
        if std::env::var_os("PEARTUBE_TEST_SPAWN").is_none() {
            return;
        }
        let refused = crate::worker::Worker::spawn().err().expect("the worker refuses to start");
        assert!(refused.starts_with("checking the update before the store opens"), "{refused}");
    }

    #[test]
    fn the_worker_starts_no_engine_unless_the_update_lets_it_open_the_store() {
        let _serial = serial();
        let dir = temp_dir("worker-guard");
        let runtime = dir.join("pear-runtime");
        let apply = runtime.join(APPLY);
        let spawn = || {
            let test = std::env::current_exe().expect("this test binary");
            Command::new(test)
                .args(["--exact", "update::apply_tests::worker_spawn_of_a_test_bundle"])
                .env("PEARTUBE_TEST_SPAWN", "1")
                .env("PEARTUBE_STORAGE", &dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("run the worker")
        };
        // A bundle swapped in for another version.
        let other = Apply { version: format!("{VERSION}-other"), installed: true, ..Apply::default() };
        save_json_state(&apply, &other).expect("install another version");
        assert!(spawn().success());
        assert_eq!(read_apply(&apply).expect("read apply.json"), Some(other));
        // This version, which cannot mark that it opens the store: a rollback could follow.
        let this = Apply { version: VERSION.into(), installed: true, ..Apply::default() };
        save_json_state(&apply, &this).expect("install this version");
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o555)).expect("make apply.json read-only");
        let refused = spawn();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o755)).expect("make apply.json writable");
        assert!(refused.success());
        assert_eq!(read_apply(&apply).expect("read apply.json"), Some(this));
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn an_update_that_quits_after_it_opened_the_store_stays_and_says_so() {
        let _serial = serial();
        let dir = temp_dir("kept");
        let data = dir.join("data");
        let store = dir.join("store");
        let runtime = data.join("pear-runtime");
        let (exe, attempt) = restarting(&dir, &data, VERSION, &engine(&data, &store, false));
        let finished = finish_update(&data, &exe, attempt).expect("finish the update");
        assert!(matches!(&finished, Finished::Kept { version, .. } if version == VERSION), "{finished:?}");
        assert!(store.join("opened").exists());
        // It stays, and starts again: the previous version might not read the store it opened.
        assert!(fs::read_to_string(&exe).expect("the app").contains("update"));
        assert_eq!(started(&dir, "update\nupdate\n"), "update\nupdate\n");
        assert_eq!(exits(&store, 2), "0\n0\n");
        assert!(!runtime.join(PREVIOUS).exists());
        assert!(!runtime.join(REJECTED).exists());
        // It confirms this update as it starts, and so learns that it could not be undone.
        let update = load_json_state::<Apply>(&runtime.join(APPLY)).expect("read apply.json");
        assert!(update.as_ref().is_some_and(|update| update.opened && update.kept), "{update:?}");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_bundle_of_another_version_than_the_update_quits_before_it_opens_the_store_and_is_rolled_back() {
        let _serial = serial();
        let dir = temp_dir("other-version");
        let data = dir.join("data");
        let store = dir.join("store");
        let runtime = data.join("pear-runtime");
        // The drive names this version, and the bundle staged for it says so, but its executable
        // is this test binary's version: it would confirm nothing, and a quit would roll back.
        let named = format!("{VERSION}-named");
        let (exe, attempt) = restarting(&dir, &data, &named, &engine(&data, &store, true));
        let finished = finish_update(&data, &exe, attempt).expect("finish the update");
        assert!(matches!(&finished, Finished::RolledBack { version, .. } if *version == named), "{finished:?}");
        // It quit before its engine opened the store, which the previous version then runs on.
        assert_eq!(exits(&store, 1), "101\n");
        assert!(!store.join("opened").exists());
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        assert_eq!(started(&dir, "update\nprevious\n"), "update\nprevious\n");
        assert!(!runtime.join(APPLY).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn restarting_into_updates_leaves_the_engines_store_and_the_users_files_as_they_were() {
        let _serial = serial();
        let dir = temp_dir("user-files");
        let home = dir.join("home");
        let data = home.join("Library/Application Support/PearTube");
        let caches = home.join("Library/Caches/PearTube");
        // The engine's stores, the app's other files and the user's, with known bytes, beside the
        // updater's own.
        for (path, bytes) in [
            (data.join("settings.json"), "settings"),
            (data.join("node/identity.json"), "identity"),
            (data.join("trackers/list.json"), "trackers"),
            (data.join("cast/devices.json"), "cast"),
            (data.join("instance.lock"), ""),
            (data.join("pear-runtime/update.log"), "earlier"),
            (caches.join("settings.json"), "cached settings"),
            (caches.join("trackers/list.json"), "cached trackers"),
            (caches.join("node/identity.json"), "cached identity"),
            (caches.join("node/db/CURRENT"), "engine store"),
            (caches.join("cast/state.json"), "cast state"),
            (caches.join("pear-runtime/corestore/db/CURRENT"), "updater store"),
            (home.join("Movies/PearTube/clip.mp4"), "clip"),
        ] {
            fs::create_dir_all(path.parent().expect("a folder")).expect("create a folder");
            fs::write(&path, bytes).expect("write a file");
        }
        let before = files(&home, &data);
        // A restart that is rolled back, one that stays, and a new version that confirms, each
        // reported in update.log as the helper does ([`finish`]). The test engine marks its store
        // outside the home folder.
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 1");
        let finished = finish_update(&data, &exe, attempt);
        report(&data, &finished);
        assert!(matches!(finished, Ok(Finished::RolledBack { .. })), "{finished:?}");
        // The previous version that the helper started runs before the next restart rewrites
        // its bundle.
        assert_eq!(started(&dir, "update\nprevious\n"), "update\nprevious\n");
        let (exe, attempt) = restarting(&dir, &data, VERSION, &engine(&data, &dir.join("store"), false));
        let finished = finish_update(&data, &exe, attempt);
        report(&data, &finished);
        assert!(matches!(finished, Ok(Finished::Kept { .. })), "{finished:?}");
        // It started again.
        assert_eq!(exits(&dir.join("store"), 2), "0\n0\n");
        let runtime = data.join("pear-runtime");
        fs::create_dir_all(runtime.join(PREVIOUS).join(BUNDLE_NAME)).expect("keep a previous bundle");
        engine_starts(&data, &exe, &dir.join("store"), true).expect("start this version");
        assert!(!runtime.join(APPLY).exists());
        assert_eq!(files(&home, &data), before);
        // update.log keeps what it held, and says what happened.
        let logged = fs::read_to_string(runtime.join("update.log")).expect("read update.log");
        assert!(logged.starts_with("earlier"), "{logged}");
        assert!(logged.contains("rolled back from 0.5.1") && logged.contains("kept "), "{logged}");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn an_update_that_is_not_a_whole_sealed_bundle_of_its_version_is_not_installed() {
        let _serial = serial();
        type Spoil = fn(&Path, &Path);
        let cases: [(&str, Spoil); 5] = [
            // The updater emptied `next` as it started.
            ("gone", |_: &Path, staged: &Path| fs::remove_dir_all(staged).expect("remove the staged bundle")),
            ("no-executable", |_: &Path, staged: &Path| {
                fs::remove_file(staged.join("Contents/MacOS/PearTube")).expect("remove the executable")
            }),
            ("changed", |_: &Path, staged: &Path| {
                let exe = staged.join("Contents/MacOS/PearTube");
                let script = fs::read_to_string(&exe).expect("read the executable");
                fs::write(&exe, format!("{script}echo changed\n")).expect("change the executable");
            }),
            ("other-version", |_: &Path, staged: &Path| {
                let plist = staged.join("Contents/Info.plist");
                let text = fs::read_to_string(&plist).expect("read Info.plist").replace("0.5.1", "0.5.2");
                fs::write(&plist, text).expect("write Info.plist");
                let signed = Command::new("/usr/bin/codesign")
                    .args(["--force", "--sign", "-", "--timestamp=none"])
                    .arg(staged)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .expect("run codesign");
                assert!(signed.success());
            }),
            // A link on the way: the staged bundle is a folder outside `next`.
            ("linked", |dir: &Path, staged: &Path| {
                let version = staged.ancestors().nth(4).expect("the version folder");
                fs::rename(version, dir.join("outside")).expect("move the version out");
                fs::write(dir.join("outside/sentinel"), "outside").expect("write a sentinel");
                std::os::unix::fs::symlink(dir.join("outside"), version).expect("link it back");
            }),
        ];
        for (label, spoil) in cases {
            let dir = temp_dir(label);
            let data = dir.join("data");
            let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 0");
            spoil(&dir, &staged_in(&data));
            let outside = dir.join("outside").exists().then(|| files(&dir.join("outside"), &data));
            let finished = finish_update(&data, &exe, attempt);
            assert!(finished.is_err(), "{label}: {finished:?}");
            // The app is as it was, and starts again.
            assert_eq!(started(&dir, "previous\n"), "previous\n", "{label}");
            assert!(fs::read_to_string(&exe).expect("the app").contains("previous"), "{label}");
            assert!(!data.join("pear-runtime").join(PREVIOUS).exists(), "{label}");
            if let Some(outside) = outside {
                assert_eq!(files(&dir.join("outside"), &data), outside, "{label}");
            }
            fs::remove_dir_all(&dir).expect("remove the temp dir");
        }
    }

    #[test]
    fn two_restarts_install_once_and_keep_the_copy_they_roll_back_to() {
        let _serial = serial();
        let dir = temp_dir("two-helpers");
        let data = dir.join("data");
        let runtime = data.join("pear-runtime");
        let (exe, first) = restarting(&dir, &data, "0.5.1", "sleep 0.5\nexit 1");
        // The app holds its lock while the user restarts twice, so both helpers wait for it.
        let app_runs = lock_instance(&data).expect("lock as the app");
        let first = std::thread::spawn({
            let (data, exe) = (data.clone(), exe.clone());
            move || finish_update(&data, &exe, first)
        });
        let second = record(&data, &Apply { version: "0.5.1".into(), app: staged_in(&data), ..Apply::default() })
            .expect("restart again");
        let second = std::thread::spawn({
            let (data, exe) = (data.clone(), exe.clone());
            move || finish_update(&data, &exe, second)
        });
        std::thread::sleep(Duration::from_millis(200));
        drop(app_runs);
        let first = first.join().expect("the first helper");
        let second = second.join().expect("the second helper");
        assert!(matches!(first, Ok(Finished::Claimed)), "{first:?}");
        assert!(matches!(&second, Ok(Finished::RolledBack { version, .. }) if version == "0.5.1"), "{second:?}");
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        assert_eq!(started(&dir, "update\nprevious\n"), "update\nprevious\n");
        assert!(!runtime.join(PREVIOUS).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_helper_that_runs_again_after_its_install_keeps_the_copy_until_the_update_confirms() {
        let _serial = serial();
        let dir = temp_dir("interrupted");
        let data = dir.join("data");
        let runtime = data.join("pear-runtime");
        let (exe, attempt) = restarting(&dir, &data, VERSION, "exit 0");
        let app = bundle_of(&exe).expect("the app bundle");
        // The helper installed the update, and was stopped before it started it.
        let lock = lock_instance(&data).expect("lock as the helper");
        let installed = install(&data, app, &exe, attempt).expect("install the update");
        drop(lock);
        assert_eq!(installed.as_deref(), Some(VERSION));
        // Run again, it changes and starts nothing: the copy to roll back to stays.
        let again = finish_update(&data, &exe, attempt);
        assert!(matches!(again, Ok(Finished::Claimed)), "{again:?}");
        assert_eq!(started_soon(&dir), "");
        assert!(runtime.join(PREVIOUS).join(BUNDLE_NAME).exists());
        assert!(fs::read_to_string(&exe).expect("the app").contains("update"));
        // The new version starts, and confirms: the copy goes.
        engine_starts(&data, &exe, &dir.join("store"), true).expect("start the new version");
        assert!(!runtime.join(APPLY).exists());
        assert!(!runtime.join(PREVIOUS).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_helper_that_cannot_lock_the_app_starts_and_changes_nothing() {
        let _serial = serial();
        let dir = temp_dir("no-lock");
        let data = dir.join("data");
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", "exit 0");
        // The lock cannot be opened: the app may still be quitting.
        fs::create_dir_all(data.join("instance.lock")).expect("block the lock");
        let finished = finish_update(&data, &exe, attempt);
        assert!(finished.is_err(), "{finished:?}");
        assert_eq!(started_soon(&dir), "");
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        let update = load_json_state::<Apply>(&data.join("pear-runtime").join(APPLY)).expect("read apply.json");
        assert!(update.is_some_and(|update| !update.installed));
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_helper_waits_for_the_app_to_quit_before_it_installs_or_starts_anything() {
        let _serial = serial();
        let dir = temp_dir("held-lock");
        let data = dir.join("data");
        let apply = data.join("pear-runtime").join(APPLY);
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", &format!("rm '{}'", apply.display()));
        let app_runs = lock_instance(&data).expect("lock as the app");
        let helper = std::thread::spawn({
            let (data, exe) = (data.clone(), exe.clone());
            move || finish_update(&data, &exe, attempt)
        });
        assert_eq!(started_soon(&dir), "");
        assert!(fs::read_to_string(&exe).expect("the app").contains("previous"));
        drop(app_runs);
        let finished = helper.join().expect("the helper");
        assert_eq!(finished.ok(), Some(Finished::Confirmed { version: "0.5.1".into() }));
        assert_eq!(started(&dir, "update\n"), "update\n");
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn the_helper_logs_what_happened_without_paths_or_error_text() {
        let _serial = serial();
        let dir = temp_dir("log");
        let data = dir.join("home-sentinel-31f/Library/Application Support/PearTube");
        let log = data.join("pear-runtime/update.log");
        let apply = data.join("pear-runtime").join(APPLY);
        let (exe, attempt) = restarting(&dir, &data, "0.5.1", &format!("rm '{}'", apply.display()));
        report(&data, &finish_update(&data, &exe, attempt));
        let updated = fs::read_to_string(&log).expect("read update.log");
        assert!(updated.contains("updated to 0.5.1"), "{updated}");
        // A failed install: its errors name the staged bundle's path, and the system's words.
        let (exe, attempt) = restarting(&dir, &data, "0.5.2", "exit 0");
        fs::remove_file(staged_in(&data).join("Contents/MacOS/PearTube")).expect("remove the executable");
        let failed = finish_update(&data, &exe, attempt);
        assert!(failed.as_ref().is_err_and(|failure| failure.error.to_string().contains("No such file")), "{failed:?}");
        report(&data, &failed);
        // Versions as the drive names them, with text of the publisher's: only their numbers.
        let named = "0.5.3-build-sentinel+31f".to_string();
        let cause = "it quit with exit status: 1".to_string();
        report(&data, &Ok(Finished::Confirmed { version: named.clone() }));
        report(&data, &Ok(Finished::RolledBack { version: named.clone(), cause: cause.clone() }));
        report(&data, &Ok(Finished::Kept { version: named, cause }));
        let logged = fs::read_to_string(&log).expect("read update.log");
        assert!(logged.contains("the update did not finish: could not check the staged update"), "{logged}");
        assert!(logged.contains("updated to 0.5.3\n"), "{logged}");
        assert!(logged.contains("rolled back from 0.5.3,"), "{logged}");
        assert!(logged.contains("kept 0.5.3,"), "{logged}");
        for private in ["sentinel", "/", "No such file", "os error"] {
            assert!(!logged.lines().any(|line| line.contains(private)), "{private}: {logged}");
        }
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn the_new_version_marks_the_store_opened_and_confirms_its_update_as_it_starts() {
        let _serial = serial();
        let dir = temp_dir("confirm");
        let runtime = dir.join("pear-runtime");
        let apply = runtime.join(APPLY);
        fs::create_dir_all(runtime.join(PREVIOUS).join(BUNDLE_NAME)).expect("keep a previous bundle");
        // The installed bundle runs this version.
        let app = dir.join("Applications").join(BUNDLE_NAME);
        let exe = app.join("Contents/MacOS/PearTube");
        fs::create_dir_all(exe.parent().expect("the MacOS folder")).expect("install the app");
        let plist = format!("<plist><dict><key>CFBundleShortVersionString</key><string>{VERSION}</string></dict></plist>");
        fs::write(app.join("Contents/Info.plist"), plist).expect("write Info.plist");
        let staged = runtime.join("next/9.0").join(BUNDLE_NAME);
        // While the helper runs:
        let helper = lock_helper(&dir).expect("lock as the helper");
        // A restart into another version, not installed yet: not this one's to mark or confirm.
        let other = Apply { version: format!("{VERSION}-other"), app: staged.clone(), ..Apply::default() };
        save_json_state(&apply, &other).expect("restart into another version");
        check_installed(&dir, &exe).expect("start as the app was");
        opening_store(&dir, &exe).expect("open the store");
        assert_eq!(load_json_state::<Apply>(&apply).expect("read apply.json"), Some(other.clone()));
        assert_eq!(confirm(&dir).expect("check the update"), None);
        assert!(runtime.join(PREVIOUS).exists());
        // Installed in this version's place: this version does not start, nor open the store.
        let installed = Apply { installed: true, ..other.clone() };
        save_json_state(&apply, &installed).expect("install another version");
        assert!(check_installed(&dir, &exe).is_err());
        assert!(opening_store(&dir, &exe).is_err());
        assert_eq!(load_json_state::<Apply>(&apply).expect("read apply.json"), Some(installed));
        let this = Apply { version: VERSION.into(), app: staged, installed: true, ..Apply::default() };
        save_json_state(&apply, &this).expect("restart into this version");
        check_installed(&dir, &exe).expect("start this version");
        opening_store(&dir, &exe).expect("open the store");
        assert_eq!(confirm(&dir).expect("confirm the update"), Some(Apply { opened: true, ..this }));
        assert!(!apply.exists());
        assert!(!runtime.join(PREVIOUS).exists());
        assert_eq!(confirm(&dir).expect("nothing left to confirm"), None);
        // Once no helper runs, a restart whose bundle is not installed, and its `previous`, go.
        drop(helper);
        save_json_state(&apply, &other).expect("restart into another version");
        fs::create_dir_all(runtime.join(PREVIOUS).join(BUNDLE_NAME)).expect("keep a previous bundle");
        check_installed(&dir, &exe).expect("start as the app was");
        assert!(!apply.exists());
        assert!(!runtime.join(PREVIOUS).exists());
        fs::remove_dir_all(&dir).expect("remove the temp dir");
    }

    #[test]
    fn a_staged_update_stays_on_offer_whatever_the_updater_reports_next() {
        let staged =
            |version: &str| Event::Updated { version: version.into(), app: format!("/next/{version}").into() };
        let ready = State::Failed.after(staged("0.5.1"));
        assert!(matches!(&ready, State::Ready(update) if update.version == "0.5.1"), "{ready:?}");
        for event in [
            Event::Error { code: None, message: "offline".into() },
            Event::MinverRequired { minver: "0.6.0".into() },
            Event::Skipped { version: "0.5.2".into() },
        ] {
            assert_eq!(ready.clone().after(event), ready);
        }
        assert!(matches!(ready.after(staged("0.5.2")), State::Ready(update) if update.version == "0.5.2"));
        // With none staged, what keeps this version shows.
        let too_old = State::Idle.after(Event::MinverRequired { minver: "0.6.0".into() });
        assert_eq!(too_old, State::TooOld { minver: "0.6.0".into() });
        assert_eq!(State::Idle.after(Event::Error { code: None, message: "offline".into() }), State::Failed);
    }

    #[test]
    fn a_failed_second_update_cannot_let_the_wrong_executable_open_the_store() {
        let _serial = serial();
        let dir = temp_dir("second-attempt");
        let data = dir.join("data");
        let (exe, first) = restarting(&dir, &data, "9.0.1", "exit 1");
        install(&data, bundle_of(&exe).unwrap(), &exe, first).unwrap();
        check_installed(&data, &exe).unwrap();
        assert!(opening_store(&data, &exe).is_err());
        let next = Apply { version: "9.0.2".into(), app: staged_in(&data), ..Apply::default() };
        let second = record(&data, &next).unwrap();
        assert!(finish_update(&data, &exe, second).is_err());
        assert_eq!(started(&dir, "update\n"), "update\n");
        for _ in 0..2 {
            check_installed(&data, &exe).unwrap();
            confirm(&data).unwrap();
            assert!(opening_store(&data, &exe).is_err(), "pending attempt replaced the guard");
            assert!(data.join("pear-runtime/previous").join(BUNDLE_NAME).is_dir());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_second_swap_preserves_recovery_across_startup() {
        let _serial = serial();
        let dir = temp_dir("failed-swap");
        let data = dir.join("data");
        let store = dir.join("store");
        let (exe, first) = restarting(&dir, &data, "9.0.1", &engine(&data, &store, true));
        let app = bundle_of(&exe).unwrap();
        let original = fs::read(&exe).unwrap();
        install(&data, app, &exe, first).unwrap();
        check_installed(&data, &exe).unwrap();
        let recovery = data.join("pear-runtime/previous").join(BUNDLE_NAME);
        let saved = recovery.join("Contents/MacOS/PearTube");
        assert_eq!(fs::read(&saved).unwrap(), original);
        let staged = staged_in(&data);
        script_app(&staged, VERSION, "exit 0");
        let second = record(&data, &Apply { version: VERSION.into(), app: staged, ..Apply::default() }).unwrap();
        let parent = app.parent().unwrap();
        let permissions = fs::metadata(parent).unwrap().permissions();
        fs::set_permissions(parent, fs::Permissions::from_mode(0o555)).unwrap();
        let failed = finish_update(&data, &exe, second);
        fs::set_permissions(parent, permissions).unwrap();
        assert_eq!(failed.unwrap_err().step, "swap the bundles");
        assert_eq!(exits(&store, 1), "101\n");
        assert!(!store.exists());
        check_installed(&data, &exe).unwrap();
        assert_eq!(confirm(&data).unwrap(), None);
        assert!(opening_store(&data, &exe).is_err());
        assert_eq!(fs::read(saved).expect("recovery after restart"), original);
        assert!(Command::new("/usr/bin/codesign").args(["--verify", "--strict"]).arg(recovery).status().unwrap().success());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn kept_update_relaunches_despite_cleanup_failure() {
        let _serial = serial();
        let dir = temp_dir("kept-cleanup");
        let data = dir.join("data");
        let store = dir.join("store");
        let (exe, attempt) = restarting(&dir, &data, VERSION, &engine(&data, &store, false));
        let protected = bundle_of(&exe).unwrap().join("Contents/protected");
        fs::create_dir(&protected).unwrap();
        fs::write(protected.join("file"), b"protected").unwrap();
        fs::set_permissions(&protected, fs::Permissions::from_mode(0o555)).unwrap();
        let finished = finish_update(&data, &exe, attempt);
        let moved = data.join("pear-runtime/previous").join(BUNDLE_NAME).join("Contents/protected");
        fs::set_permissions(&moved, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(finished, Ok(Finished::Kept { .. })), "{finished:?}");
        assert_eq!(exits(&store, 2), "0\n0\n");
        assert_eq!(started(&dir, "update\nupdate\n"), "update\nupdate\n");
        assert!(confirm(&data).unwrap().unwrap().kept);
        assert!(!moved.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_undeletable_previous_bundle_does_not_block_repeated_starts() {
        let _serial = serial();
        let dir = temp_dir("cleanup");
        let data = dir.join("data");
        let runtime = data.join("pear-runtime");
        let nested = runtime.join(PREVIOUS).join(BUNDLE_NAME).join("Contents/protected");
        fs::create_dir_all(&nested).unwrap();
        let sentinel = nested.join("resource");
        fs::write(&sentinel, b"saved").unwrap();
        let exe = script_app(&dir.join(BUNDLE_NAME), VERSION, "exit 0");
        let update = Apply { version: VERSION.into(), installed: true, kept: true, ..Apply::default() };
        save_apply(&runtime.join(APPLY), &update).unwrap();
        fs::set_permissions(&nested, fs::Permissions::from_mode(0o555)).unwrap();
        let confirmed = confirm(&data);
        let starts = [check_installed(&data, &exe), check_installed(&data, &exe)];
        fs::set_permissions(&nested, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"saved");
        assert!(starts.iter().all(Result::is_ok), "{starts:?}");
        assert_eq!(confirmed.unwrap(), Some(update));
        opening_store(&data, &exe).unwrap();
        check_installed(&data, &exe).unwrap();
        assert!(!runtime.join(PREVIOUS).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn locked_vault_offers_a_staged_restart_even_over_video() {
        let ready = State::Idle.after(Event::Updated { version: "9.1.0".into(), app: "/next/app".into() });
        assert!(ready.strip_visible(true, false));
        assert!(ready.strip_visible(true, true));
        assert!(!ready.strip_visible(false, true));
        assert!(!State::Idle.strip_visible(true, false));
    }

    #[test]
    fn a_kept_notice_survives_an_async_startup_error() {
        let kept = Apply { version: VERSION.into(), kept: true, opened: true, ..Apply::default() };
        let state = State::at_start(Some(kept), true);
        let error = Event::Error { code: None, message: "startup failed".into() };
        assert_eq!(state.after(error), State::NotUndone { version: VERSION.into() });
    }

    #[test]
    fn confirmation_before_worker_start_does_not_bypass_the_bundle_check() {
        let _serial = serial();
        let dir = temp_dir("early-confirm");
        let data = dir.join("data");
        let exe = script_app(&dir.join(BUNDLE_NAME), "9.0.1", "exit 0");
        let apply = data.join("pear-runtime").join(APPLY);
        let pending = Apply { version: VERSION.into(), installed: true, ..Apply::default() };
        save_apply(&apply, &pending).unwrap();
        assert_eq!(confirm(&data).unwrap(), Some(pending.clone()));
        assert!(!apply.exists());
        assert!(opening_store(&data, &exe).is_err());
        opening_store(&data, &dir.join("target/debug/peartube")).unwrap();
        let valid = script_app(&dir.join("valid").join(BUNDLE_NAME), VERSION, "exit 0");
        save_apply(&apply, &pending).unwrap();
        assert_eq!(confirm(&data).unwrap(), Some(pending));
        opening_store(&data, &valid).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_kept_update_shows_even_if_the_updater_does_not_start() {
        let kept = Apply { version: "0.5.1".into(), opened: true, kept: true, ..Apply::default() };
        let not_undone = State::NotUndone { version: "0.5.1".into() };
        assert_eq!(State::at_start(Some(kept.clone()), false), not_undone);
        assert_eq!(State::at_start(Some(kept), true), not_undone);
        let confirmed = Apply { version: "0.5.1".into(), opened: true, ..Apply::default() };
        assert_eq!(State::at_start(Some(confirmed.clone()), false), State::Failed);
        assert_eq!(State::at_start(Some(confirmed), true), State::Idle);
        assert_eq!(State::at_start(None, false), State::Failed);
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
