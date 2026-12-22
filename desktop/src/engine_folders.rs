//! Where the engine keeps the account, and its one-time move out of `Library/Caches`.
//!
//! macOS and cleaners may empty Caches, and these folders hold what nobody can give back: the identity, the vault
//! and the user's own channel. The move only renames. It never copies, merges or deletes.
//!
//! A root (Caches or Application Support) has up to three folders. `node/` is the account. `trackers/` is the layout
//! before #769, one account per folder: the engine takes the account over from there when `node/` is missing or empty.
//! `cast/` is the receiver's key pair with its paired senders.

use std::io;
use std::path::{Path, PathBuf};

use crate::worker::{ACCOUNT_FILES, AccountStorage, storage_with};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Holds {
    Account,
    /// Nobody can tell, so it may be an account.
    Unreadable,
    /// An account in `trackers/` that the engine does not take over from there.
    Stuck,
    /// The engine's store without an identity: a channel, or what a guest start left.
    Data,
    Nothing,
}

fn holds(dir: &Path, files: &[&str]) -> Holds {
    match storage_with(dir, files) {
        AccountStorage::Present => Holds::Account,
        AccountStorage::Unreadable => Holds::Unreadable,
        AccountStorage::Absent => match std::fs::read_dir(dir.join("corestore")) {
            Ok(mut store) => if store.next().is_some() { Holds::Data } else { Holds::Nothing },
            Err(err) if err.kind() == io::ErrorKind::NotFound => Holds::Nothing,
            Err(_) => Holds::Unreadable,
        },
    }
}

/// The engine's rules for `trackers/`, from worklet/helpers.js. The test runs the engine's own code against them.
/// `isUnusedDir`: it takes a store over only if `node/` is missing or an empty folder, and not a link.
fn is_unused(dir: &Path) -> bool {
    match dir.symlink_metadata() {
        Ok(meta) => meta.is_dir() && std::fs::read_dir(dir).is_ok_and(|mut files| files.next().is_none()),
        Err(err) => err.kind() == io::ErrorKind::NotFound,
    }
}

/// `isNodeStore`: a real folder with a real `corestore/`.
fn is_node_store(dir: &Path) -> bool {
    [dir.to_path_buf(), dir.join("corestore")].iter().all(|it| it.symlink_metadata().is_ok_and(|meta| meta.is_dir()))
}

fn in_node(root: &Path) -> Holds {
    holds(&root.join("node"), ACCOUNT_FILES)
}

fn in_trackers(root: &Path) -> Holds {
    let dir = root.join("trackers");
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == io::ErrorKind::NotFound && !dir.is_symlink() => return Holds::Nothing,
        Err(_) => return Holds::Unreadable,
    };
    let found: Vec<Holds> = entries
        .map(|entry| match entry {
            Ok(entry) if entry.path().is_file() => Holds::Nothing,
            Ok(entry) => match holds(&entry.path(), ACCOUNT_FILES) {
                Holds::Account | Holds::Data if !is_node_store(&entry.path()) => Holds::Stuck,
                found => found,
            },
            Err(_) => Holds::Unreadable,
        })
        .collect();
    [Holds::Unreadable, Holds::Account, Holds::Stuck, Holds::Data]
        .into_iter()
        .find(|it| found.contains(it))
        .unwrap_or(Holds::Nothing)
}

/// What the engine would open in this root.
fn in_root(root: &Path) -> Holds {
    match (in_node(root), in_trackers(root)) {
        (Holds::Nothing, Holds::Account | Holds::Data) if !is_unused(&root.join("node")) => Holds::Stuck,
        (Holds::Nothing, found) | (found, _) => found,
    }
}

fn in_cast(root: &Path) -> Holds {
    holds(&root.join("cast"), &["receiver.json", "identity.json", "vault.enc"])
}

/// An account in the new place wins. After that, whatever may be one: a store without an identity never hides it.
fn keep_old(old: Holds, new: Holds) -> bool {
    use Holds::{Account, Data, Nothing, Stuck, Unreadable};
    match (old, new) {
        (_, Account | Unreadable) => false,
        (Account | Unreadable, _) => true,
        (_, Stuck) => false,
        (Stuck, _) => true,
        (_, Data) => false,
        (Data, Nothing) => true,
        (Nothing, Nothing) => false,
    }
}

/// The folders that this launch uses.
pub struct Folders {
    pub node: PathBuf,
    pub cast: PathBuf,
}

pub fn choose(old_root: &Path, new_root: &Path) -> Folders {
    let root = |old| if old { old_root } else { new_root };
    Folders {
        node: root(keep_old(in_root(old_root), in_root(new_root))).join("node"),
        cast: root(keep_old(in_cast(old_root), in_cast(new_root))).join("cast"),
    }
}

/// Whether the engine finds an account when it opens `node`.
pub fn account(node: &Path) -> AccountStorage {
    match node.parent().map_or(Holds::Nothing, in_root) {
        Holds::Account => AccountStorage::Present,
        Holds::Unreadable | Holds::Stuck => AccountStorage::Unreadable,
        Holds::Data | Holds::Nothing => AccountStorage::Absent,
    }
}

/// Whether another process has a store in `dir`, or in a folder of it, open.
fn in_use(dir: &Path) -> bool {
    let inner = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path());
    std::iter::once(dir.to_path_buf()).chain(inner).any(|store| locked_by_another(&store.join("corestore/db/LOCK")))
}

/// RocksDB locks this file with `fcntl`, which `File::try_lock` does not see.
fn locked_by_another(file: &Path) -> bool {
    use std::os::fd::AsRawFd;
    let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(file) else { return false };
    // SAFETY: an all-zero `flock` is valid, and `F_GETLK` only reads and writes the one passed here.
    unsafe {
        let mut lock: libc::flock = std::mem::zeroed();
        lock.l_type = libc::F_WRLCK as libc::c_short;
        lock.l_whence = libc::SEEK_SET as libc::c_short;
        libc::fcntl(file.as_raw_fd(), libc::F_GETLK, &mut lock) == 0 && lock.l_type != libc::F_UNLCK as libc::c_short
    }
}

/// Moves the account and the receiver's folder, each with one rename. What does not move is used where it is
/// (`choose`), and the next launch tries again. Call it once, after the single-instance lock.
///
/// Only after `Ready` may this launch start the engine.
pub fn prepare(old_root: &Path, new_root: &Path, rename: impl Fn(&Path, &Path) -> io::Result<()>) -> Start {
    if old_root != new_root {
        if ["node", "trackers", "cast"].iter().any(|name| in_use(&old_root.join(name))) {
            eprintln!("PearTube: another PearTube has the library in Caches open");
            return Start::OtherAppOpen;
        }
        move_out(old_root, new_root, rename);
    }
    let node = choose(old_root, new_root).node;
    match node.parent() {
        Some(root) if in_root(root) == Holds::Stuck => {
            eprintln!("PearTube: the engine cannot open the account in {}", root.join("trackers").display());
            Start::Stuck(root.to_path_buf())
        }
        _ => Start::Ready,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Start {
    Ready,
    /// An app from before the single-instance lock has a store open. The engine would open it, or take it over.
    OtherAppOpen,
    /// This root has an account that the engine would pass over, and it would write a new one.
    Stuck(PathBuf),
}

fn move_out(old_root: &Path, new_root: &Path, rename: impl Fn(&Path, &Path) -> io::Result<()>) {
    let (account, cast) = ((in_root(old_root), in_root(new_root)), (in_cast(old_root), in_cast(new_root)));
    if [account.0, account.1, cast.0, cast.1].contains(&Holds::Unreadable) {
        eprintln!("PearTube: nothing moves out of Caches: a folder cannot be read");
        return;
    }
    let move_one = |name: &str, must_be_free: &[&str]| {
        let old = old_root.join(name);
        let moved = if must_be_free.iter().any(|name| !is_unused(&new_root.join(name))) {
            Err(io::Error::other("Application Support has such a folder too"))
        } else if old.is_symlink() {
            // Someone put the folder elsewhere on purpose, and a relative link would break.
            Err(io::Error::other("it is a link"))
        } else {
            std::fs::create_dir_all(new_root).and_then(|()| rename(&old, &new_root.join(name)))
        };
        match moved {
            Ok(()) => eprintln!("PearTube: moved {name}/ out of Caches"),
            Err(err) => eprintln!("PearTube: {name}/ stays in Caches and is used there: {err}"),
        }
    };
    if keep_old(account.0, account.1) {
        // Only the folder that the engine would open: a leftover trackers/ beside an account stays.
        let name = if in_node(old_root) == Holds::Nothing { "trackers" } else { "node" };
        if name == "node" || in_trackers(old_root) != Holds::Stuck {
            move_one(name, &["node", name]);
        }
    }
    if keep_old(cast.0, cast.1) {
        move_one("cast", &["cast"]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE: &str = "node/identity.json";
    const VAULT: &str = "node/vault.enc";
    const STORE: &str = "node/corestore/db/CURRENT";
    const LOG: &str = "node/diagnostics.log";
    const CAST: &str = "cast/receiver.json";
    const TRACKERS: &str = "trackers/default/identity.json";
    /// The engine takes over only a folder with a `corestore/`.
    const TRACKERS_STORE: &str = "trackers/default/corestore/db/CURRENT";
    const TRACKERS_LOG: &str = "trackers/diagnostics.log";

    /// Runs the engine's own take-over (worklet/helpers.js) in each place that this launch would open, and names
    /// the account that `node/` has then by the place where it was written.
    fn opened_by_the_engine(launches: &[&Roots]) -> Vec<String> {
        let nodes: Vec<PathBuf> = launches.iter().map(|roots| roots.choose().node).collect();
        let engine = "import { adoptLegacyNodeStore } from './worklet/helpers.js'
            for (const node of process.argv.slice(1)) adoptLegacyNodeStore(node, {})";
        let ran = std::process::Command::new("node")
            .args(["--input-type=module", "-e", engine])
            .args(&nodes)
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .stdout(std::process::Stdio::null())
            .status()
            .expect("run node");
        assert!(ran.success());
        let account = |node: &PathBuf| {
            ["identity.json", "vault.enc", "corestore/db/CURRENT"]
                .iter()
                .find_map(|file| std::fs::read_to_string(node.join(file)).ok())
                .unwrap_or_default()
        };
        nodes.iter().map(account).collect()
    }

    struct Roots(PathBuf);

    impl Roots {
        fn new(old: &[&str], new: &[&str]) -> Self {
            static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!("peartube-engine-folders-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let roots = Self(root);
            for (at, files) in [("Caches", old), ("Support", new)] {
                for file in files {
                    let path = roots.0.join(at).join(file);
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(path, format!("{at} {file}")).unwrap();
                }
            }
            roots
        }
        fn prepare(&self, rename: impl Fn(&Path, &Path) -> io::Result<()>) -> Start {
            prepare(&self.0.join("Caches"), &self.0.join("Support"), rename)
        }
        fn choose(&self) -> Folders {
            choose(&self.0.join("Caches"), &self.0.join("Support"))
        }
        fn opened(&self) -> String {
            opened_by_the_engine(&[self]).remove(0)
        }
        /// Every file below a root: what moved, what stayed, and that nothing is lost.
        fn files(&self, root: &str) -> Vec<String> {
            fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
                for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                    if entry.path().is_dir() {
                        walk(&entry.path(), root, out);
                    } else {
                        out.push(entry.path().strip_prefix(root).unwrap().display().to_string());
                    }
                }
            }
            let (root, mut out) = (self.0.join(root), Vec::new());
            walk(&root, &root, &mut out);
            out.sort();
            out
        }
    }

    impl Drop for Roots {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn rename(from: &Path, to: &Path) -> io::Result<()> {
        std::fs::rename(from, to)
    }

    #[test]
    fn the_account_moves_out_of_caches_once_and_is_never_passed_over() {
        // name, files in Caches and in Application Support, the same after the launch, the account that opens; `STUCK`
        // if the engine would open none of them, so the launch must stop
        const STUCK: &str = "stuck";
        type Files = &'static [&'static str];
        const BEFORE_769: Files = &[TRACKERS_STORE, TRACKERS];
        let rows: &[(&str, Files, Files, Files, Files, &str)] = &[
            ("first launch", &[CAST, NODE], &[], &[], &[CAST, NODE], "Caches node/identity.json"),
            ("a vault without an identity file", &[VAULT], &[], &[], &[VAULT], "Caches node/vault.enc"),
            ("a store without an identity file", &[STORE], &[], &[], &[STORE], "Caches node/corestore/db/CURRENT"),
            ("already moved", &[], &[CAST, NODE], &[], &[CAST, NODE], "Support node/identity.json"),
            ("cache folder gone", &[], &[], &[], &[], ""),
            ("stopped between the renames", &[CAST], &[NODE], &[], &[CAST, NODE], "Support node/identity.json"),
            ("both have an account", &[NODE], &[NODE], &[NODE], &[NODE], "Support node/identity.json"),
            ("the new one has only a log", &[NODE], &[LOG], &[NODE], &[LOG], "Caches node/identity.json"),
            ("the new one has only a guest's store", &[NODE], &[STORE], &[NODE], &[STORE], "Caches node/identity.json"),
            ("a store against a log", &[STORE], &[LOG], &[STORE], &[LOG], "Caches node/corestore/db/CURRENT"),
            ("neither has an account", &[LOG], &[LOG], &[LOG], &[LOG], ""),
            ("before #769", BEFORE_769, &[], &[], BEFORE_769, "Caches trackers/default/identity.json"),
            ("before #769, a log in the new trackers", BEFORE_769, &[TRACKERS_LOG], BEFORE_769, &[TRACKERS_LOG], "Caches trackers/default/identity.json"),
            ("before #769, a log in the new node", BEFORE_769, &[LOG], BEFORE_769, &[LOG], "Caches trackers/default/identity.json"),
            ("before #769, a log in the old node", &[LOG, TRACKERS_STORE, TRACKERS], &[], &[LOG], BEFORE_769, "Caches trackers/default/identity.json"),
            ("before #769, a log in both nodes", &[LOG, TRACKERS_STORE, TRACKERS], &[LOG], &[LOG, TRACKERS_STORE, TRACKERS], &[LOG], STUCK),
            ("before #769, logs in the old node and the new trackers", &[LOG, TRACKERS_STORE, TRACKERS], &[TRACKERS_LOG], &[LOG, TRACKERS_STORE, TRACKERS], &[TRACKERS_LOG], STUCK),
            ("before #769, without a corestore", &[TRACKERS], &[], &[TRACKERS], &[], STUCK),
            ("before #769, stuck, but the new place has an account", &[LOG, TRACKERS_STORE, TRACKERS], &[NODE], &[LOG, TRACKERS_STORE, TRACKERS], &[NODE], "Support node/identity.json"),
            ("a leftover from before #769", &[NODE, TRACKERS_STORE, TRACKERS], &[], BEFORE_769, &[NODE], "Caches node/identity.json"),
            ("a log in the new trackers", &[NODE], &[TRACKERS_LOG], &[], &[NODE, TRACKERS_LOG], "Caches node/identity.json"),
        ];
        let mut launched = Vec::new();
        for (name, old, new, old_left, new_left, opened) in rows {
            let roots = Roots::new(old, new);
            // The second launch must change nothing.
            for launch in ["first", "second"] {
                let start = if *opened == STUCK { Start::Stuck(roots.0.join("Caches")) } else { Start::Ready };
                assert_eq!(roots.prepare(rename), start, "{name}, {launch} launch");
                assert_eq!(roots.files("Caches"), *old_left, "{name}: Caches, {launch} launch");
                assert_eq!(roots.files("Support"), *new_left, "{name}: Application Support, {launch} launch");
            }
            launched.push(roots);
        }
        let opens = opened_by_the_engine(&launched.iter().collect::<Vec<_>>());
        for ((name, .., opened), found) in rows.iter().zip(opens) {
            assert_eq!(found, if *opened == STUCK { "" } else { opened }, "{name}");
        }
    }

    #[test]
    fn a_linked_node_folder_blocks_the_take_over_as_in_the_engine() {
        for (new, stuck) in [(&[][..], false), (&[LOG][..], true)] {
            let roots = Roots::new(&[TRACKERS_STORE, TRACKERS], new);
            std::fs::create_dir(roots.0.join("empty")).unwrap();
            std::os::unix::fs::symlink("../empty", roots.0.join("Caches/node")).unwrap();
            let start = if stuck { Start::Stuck(roots.0.join("Caches")) } else { Start::Ready };
            assert_eq!(roots.prepare(rename), start);
            assert_eq!(roots.opened(), if stuck { "" } else { "Caches trackers/default/identity.json" });
        }
    }

    #[test]
    fn what_cannot_move_is_used_where_it_is() {
        for (files, opened) in [(&[CAST, NODE][..], "Caches node/identity.json"), (&[TRACKERS_STORE, TRACKERS], "Caches trackers/default/identity.json")] {
            let roots = Roots::new(files, &[]);
            assert_eq!(roots.prepare(|_, _| Err(io::ErrorKind::CrossesDevices.into())), Start::Ready);
            assert_eq!(roots.files("Caches"), files);
            assert_eq!(roots.opened(), opened);
        }
        // The receiver's folder on its own: its key pair is what the paired phones know.
        let roots = Roots::new(&[CAST], &["cast/diagnostics.log"]);
        assert_eq!(roots.prepare(rename), Start::Ready);
        assert_eq!(roots.choose().cast, roots.0.join("Caches/cast"));
    }

    #[test]
    fn a_linked_folder_stays_a_working_link() {
        let roots = Roots::new(&["elsewhere/identity.json"], &[]);
        std::os::unix::fs::symlink("elsewhere", roots.0.join("Caches/node")).unwrap();
        assert_eq!(roots.prepare(rename), Start::Ready);
        assert_eq!(roots.opened(), "Caches elsewhere/identity.json");
    }

    #[test]
    fn one_place_for_both_moves_nothing() {
        let roots = Roots::new(&[NODE], &[]);
        let only = roots.0.join("Caches");
        assert_eq!(prepare(&only, &only, |_, _| panic!("nothing to move")), Start::Ready);
        assert_eq!(choose(&only, &only).node, only.join("node"));
    }

    #[test]
    fn a_folder_that_cannot_be_read_moves_nothing_and_is_never_replaced() {
        use std::os::unix::fs::PermissionsExt;
        // name, files in Caches and in Application Support, the folder without access, the node/ that opens, and
        // whether that is known to be an account
        let rows: [(&str, &[&str], &[&str], &str, &str, AccountStorage); 6] = [
            ("the old account", &[CAST, NODE], &[], "Caches/node", "Caches/node", AccountStorage::Unreadable),
            ("the old account, a new log", &[CAST, NODE], &[LOG], "Caches/node", "Caches/node", AccountStorage::Unreadable),
            ("the old store", &[STORE], &[LOG], "Caches/node/corestore", "Caches/node", AccountStorage::Unreadable),
            ("the new account", &[CAST, NODE], &[NODE], "Support/node", "Support/node", AccountStorage::Unreadable),
            ("the old one beside a new account", &[CAST, NODE], &[NODE], "Caches/node", "Support/node", AccountStorage::Present),
            ("before #769", &[TRACKERS_STORE, TRACKERS], &[], "Caches/trackers/default", "Caches/node", AccountStorage::Unreadable),
        ];
        for (name, old, new, blocked, node, known) in rows {
            let roots = Roots::new(old, new);
            let blocked = roots.0.join(blocked);
            let mode = |mode| std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(mode)).unwrap();
            mode(0o000);
            let ready = roots.prepare(rename);
            let used = roots.choose().node;
            let found = account(&used);
            mode(0o700);
            assert_eq!(ready, Start::Ready, "{name}");
            assert_eq!(used, roots.0.join(node), "{name}");
            assert_eq!(found, known, "{name}");
            assert_eq!(roots.files("Caches"), old, "{name}: Caches");
            assert_eq!(roots.files("Support"), new, "{name}: Application Support");
        }
    }

    #[test]
    fn an_older_app_that_has_a_store_open_stops_this_launch() {
        // The apps from before the single-instance lock had only trackers/<folder>.
        const LOCK: &str = "trackers/default/corestore/db/LOCK";
        let roots = Roots::new(&[LOCK, TRACKERS], &[]);
        // A process does not see its own locks, so another one holds it, as an older app would.
        let mut app = std::process::Command::new("python3")
            .args(["-c", "import fcntl,sys\nf=open(sys.argv[1],'r+')\nfcntl.lockf(f,fcntl.LOCK_EX)\nprint(flush=True)\ninput()"])
            .arg(roots.0.join("Caches").join(LOCK))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("run python3");
        io::BufRead::read_line(&mut io::BufReader::new(app.stdout.as_mut().unwrap()), &mut String::new()).unwrap();
        let ready = roots.prepare(rename);
        let while_open = roots.files("Caches");
        drop(app.stdin.take());
        app.wait().unwrap();
        assert_eq!(ready, Start::OtherAppOpen, "this launch must not start the engine");
        assert_eq!(while_open, [LOCK, TRACKERS], "nothing moves");
        assert_eq!(roots.prepare(rename), Start::Ready, "the older app has ended");
        assert_eq!(roots.files("Support"), [LOCK, TRACKERS]);
    }
}
