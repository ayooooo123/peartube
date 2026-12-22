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

/// `isNodeStore`: a real folder with a real `corestore/`, and not one of the names that belong to the root.
fn is_node_store(dir: &Path) -> bool {
    !dir.ends_with("node")
        && !dir.ends_with("cast")
        && [dir.to_path_buf(), dir.join("corestore")].iter().all(|it| it.symlink_metadata().is_ok_and(|meta| meta.is_dir()))
}

/// `findLegacyStore`: whether the engine takes an account over from these stores. `tracker` is the saved channel.
fn takes_one(stores: &[PathBuf], tracker: &str) -> bool {
    let mut accounts = stores.iter().filter(|dir| is_node_store(dir) && holds(dir, ACCOUNT_FILES) == Holds::Account);
    if tracker.is_empty() {
        return accounts.next().is_some() && accounts.next().is_none();
    }
    // The folder with the channel's name, or else the one account that owns the channel. The engine reads the owner
    // from the identity; here nobody can tell, so any account may be the one.
    let named = stores.iter().find(|dir| is_node_store(dir) && dir.ends_with(tracker.trim().to_lowercase()));
    named.map_or_else(|| accounts.next().is_some(), |dir| holds(dir, ACCOUNT_FILES) == Holds::Account)
}

fn in_node(root: &Path) -> Holds {
    holds(&root.join("node"), ACCOUNT_FILES)
}

/// The folders in `trackers/`, or `None` if it cannot be read.
fn trackers(root: &Path) -> Option<Vec<PathBuf>> {
    let dir = root.join("trackers");
    match std::fs::read_dir(&dir) {
        Ok(entries) => entries
            .map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| !path.as_ref().is_some_and(|path| path.is_file()))
            .collect(),
        Err(err) if err.kind() == io::ErrorKind::NotFound && !dir.is_symlink() => Some(Vec::new()),
        Err(_) => None,
    }
}

/// What the engine would take over from `trackers/`, if `node/` lets it.
fn in_trackers(root: &Path, tracker: &str) -> Holds {
    let Some(stores) = trackers(root) else { return Holds::Unreadable };
    let found: Vec<Holds> = stores.iter().map(|dir| holds(dir, ACCOUNT_FILES)).collect();
    if found.contains(&Holds::Unreadable) {
        Holds::Unreadable
    } else if found.contains(&Holds::Account) {
        if takes_one(&stores, tracker) { Holds::Account } else { Holds::Stuck }
    } else if found.contains(&Holds::Data) {
        Holds::Data
    } else {
        Holds::Nothing
    }
}

/// What the engine would open in this root.
fn in_root(root: &Path, tracker: &str) -> Holds {
    match (in_node(root), in_trackers(root, tracker)) {
        (found @ (Holds::Account | Holds::Unreadable), _) => found,
        // Whatever is in node/, the engine opens that, and passes the account over.
        (_, Holds::Account) if !is_unused(&root.join("node")) => Holds::Stuck,
        (_, found @ (Holds::Account | Holds::Stuck | Holds::Unreadable)) => found,
        (Holds::Nothing, found) | (found, _) => found,
    }
}

/// Every folder with an account.
fn accounts(root: &Path) -> Vec<PathBuf> {
    let mut found = trackers(root).unwrap_or_default();
    found.push(root.join("node"));
    found.retain(|dir| holds(dir, ACCOUNT_FILES) == Holds::Account);
    found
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

pub fn choose(old_root: &Path, new_root: &Path, tracker: &str) -> Folders {
    let root = |old| if old { old_root } else { new_root };
    Folders {
        node: root(keep_old(in_root(old_root, tracker), in_root(new_root, tracker))).join("node"),
        cast: root(keep_old(in_cast(old_root), in_cast(new_root))).join("cast"),
    }
}

/// Whether the engine finds an account when it opens `node`.
pub fn account(node: &Path, tracker: &str) -> AccountStorage {
    match node.parent().map_or(Holds::Nothing, |root| in_root(root, tracker)) {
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
/// Only after `Ready` may this launch start the engine. That holds for any choice made here: if an account exists in
/// either place, `Ready` means that the engine opens one. It never writes a new identity beside a forgotten one.
pub fn prepare(
    old_root: &Path,
    new_root: &Path,
    tracker: &str,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
) -> Start {
    let two_places = old_root != new_root;
    if two_places && ["node", "trackers", "cast"].iter().any(|name| in_use(&old_root.join(name))) {
        eprintln!("PearTube: another PearTube has the library in Caches open");
        return Start::OtherAppOpen;
    }
    let readable = ![old_root, new_root].iter().any(|root| in_root(root, tracker) == Holds::Unreadable);
    if !readable {
        eprintln!("PearTube: nothing moves out of Caches: a folder cannot be read");
    } else if two_places {
        move_account(old_root, new_root, tracker, &rename);
    }
    let node = choose(old_root, new_root, tracker).node;
    let mut found = accounts(new_root);
    if two_places {
        found.extend(accounts(old_root));
    }
    if account(&node, tracker) != AccountStorage::Present && !found.is_empty() {
        eprintln!("PearTube: the engine would open none of these accounts: {found:?}");
        return Start::Stuck(found);
    }
    if found.len() > 1 {
        eprintln!("PearTube: using the account of {}; accounts exist in {found:?}", node.display());
    }
    if two_places && readable {
        move_cast(old_root, new_root, &rename);
    }
    Start::Ready
}

#[derive(Debug, PartialEq, Eq)]
pub enum Start {
    Ready,
    /// An app from before the single-instance lock has a store open. The engine would open it, or take it over.
    OtherAppOpen,
    /// These folders have an account, and the engine would pass all of them over and write a new one.
    Stuck(Vec<PathBuf>),
}

type Rename<'a> = &'a dyn Fn(&Path, &Path) -> io::Result<()>;

fn move_account(old_root: &Path, new_root: &Path, tracker: &str, rename: Rename) {
    if !keep_old(in_root(old_root, tracker), in_root(new_root, tracker)) {
        return;
    }
    // Only the folder that the engine would open in the new place.
    let node = in_node(old_root);
    match in_trackers(old_root, tracker) {
        Holds::Account if node != Holds::Account => move_one(old_root, new_root, "trackers", &["node", "trackers"], rename),
        Holds::Data if node == Holds::Nothing => move_one(old_root, new_root, "trackers", &["node", "trackers"], rename),
        Holds::Stuck if node != Holds::Account => {}
        _ => move_one(old_root, new_root, "node", &["node"], rename),
    }
}

fn move_cast(old_root: &Path, new_root: &Path, rename: Rename) {
    let (old, new) = (in_cast(old_root), in_cast(new_root));
    if ![old, new].contains(&Holds::Unreadable) && keep_old(old, new) {
        move_one(old_root, new_root, "cast", &["cast"], rename);
    }
}

fn move_one(old_root: &Path, new_root: &Path, name: &str, must_be_free: &[&str], rename: Rename) {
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
        Err(err) => eprintln!("PearTube: {name}/ stays in Caches: {err}"),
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
            prepare(&self.0.join("Caches"), &self.0.join("Support"), "", rename)
        }
        fn choose(&self) -> Folders {
            choose(&self.0.join("Caches"), &self.0.join("Support"), "")
        }
        /// Runs the launch, and names what stopped it.
        fn launch(&self) -> &'static str {
            match self.prepare(rename) {
                Start::Ready => "ready",
                Start::OtherAppOpen => "other app",
                Start::Stuck(folders) => {
                    assert!(!folders.is_empty() && folders.iter().all(|dir| dir.starts_with(&self.0)), "{folders:?}");
                    "stuck"
                }
            }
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
                assert_eq!(roots.launch(), if *opened == STUCK { STUCK } else { "ready" }, "{name}, {launch} launch");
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
            assert_eq!(roots.launch(), if stuck { "stuck" } else { "ready" });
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
        assert_eq!(prepare(&only, &only, "", |_, _| panic!("nothing to move")), Start::Ready);
        assert_eq!(choose(&only, &only, "").node, only.join("node"));
    }

    #[test]
    fn an_existing_account_opens_or_nothing_starts() {
        const NODES: [&str; 6] = ["missing", "empty", "log", "store", "account", "link"];
        const TRACKERS: [&str; 6] = ["missing", "default", "node", "cast", "without corestore", "two accounts"];
        let write = |path: PathBuf| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, path.file_stem().unwrap().as_encoded_bytes()).unwrap();
        };
        let fill = |root: &Path, node: &str, trackers: &str| {
            std::fs::create_dir_all(root).unwrap();
            match node {
                "empty" => std::fs::create_dir(root.join("node")).unwrap(),
                "log" => write(root.join(LOG)),
                "store" => write(root.join(STORE)),
                "account" => {
                    write(root.join(STORE));
                    write(root.join(NODE));
                }
                "link" => std::os::unix::fs::symlink("../empty", root.join("node")).unwrap(),
                _ => {}
            }
            let names: &[&str] = match trackers {
                "missing" => &[],
                "without corestore" => &["default"],
                "two accounts" => &["default", "linked"],
                name => &[name],
            };
            for name in names {
                write(root.join("trackers").join(name).join("identity.json"));
                if trackers != "without corestore" {
                    write(root.join("trackers").join(name).join("corestore/db/CURRENT"));
                }
            }
        };
        let mut launched = Vec::new();
        for (old_node, old_trackers, new_node, new_trackers) in NODES.iter().flat_map(|a| {
            TRACKERS.iter().flat_map(move |b| NODES.iter().flat_map(move |c| TRACKERS.iter().map(move |d| (a, b, c, d))))
        }) {
            let name = format!("Caches: node {old_node}, trackers {old_trackers}; Support: node {new_node}, trackers {new_trackers}");
            let roots = Roots::new(&[CAST], &[]);
            std::fs::create_dir(roots.0.join("empty")).unwrap();
            fill(&roots.0.join("Caches"), old_node, old_trackers);
            fill(&roots.0.join("Support"), new_node, new_trackers);
            let exists = [old_node, new_node].contains(&&"account") || [old_trackers, new_trackers].iter().any(|it| **it != "missing");
            // No launch stops without need: the engine can open an account in place, or after the one possible move.
            let free = |node: &str| ["missing", "empty"].contains(&node);
            let opens = |node: &str, trackers: &str| node == "account" || (free(node) && trackers == "default");
            let moves = *old_trackers == "default" && free(new_node) && *new_trackers == "missing";
            let can_open = opens(old_node, old_trackers) || opens(new_node, new_trackers) || moves;
            let before = (roots.files("Caches"), roots.files("Support"));
            let start = roots.launch();
            assert_eq!(start, if can_open || !exists { "ready" } else { "stuck" }, "{name}");
            let after = (roots.files("Caches"), roots.files("Support"));
            assert_eq!(before.0.len() + before.1.len(), after.0.len() + after.1.len(), "{name}: a file is lost");
            assert!(start == "ready" || (exists && before == after), "{name}: stopped, but not untouched");
            assert_eq!(roots.launch(), start, "{name}: the second launch");
            launched.push((name, exists, start, roots));
        }
        // The engine's own code, last, because it moves the store that it takes over.
        let opens = opened_by_the_engine(&launched.iter().map(|(.., roots)| roots).collect::<Vec<_>>());
        for ((name, exists, start, _), opened) in launched.iter().zip(&opens) {
            // Without an account the engine may find a store, which has no identity.
            assert_eq!(opened == "identity", *exists && *start == "ready", "{name}: {start}, the engine opened {opened:?}");
        }
    }

    #[test]
    fn the_saved_channel_names_the_account() {
        let both = [TRACKERS_STORE, TRACKERS, "trackers/cafe/corestore/db/CURRENT", "trackers/cafe/identity.json"];
        // The saved channel, and whether the engine takes an account over.
        for (tracker, ready) in [("", false), ("cafe", true), ("CAFE", true)] {
            let roots = Roots::new(&both, &[]);
            let start = prepare(&roots.0.join("Caches"), &roots.0.join("Support"), tracker, rename);
            assert_eq!(start == Start::Ready, ready, "{tracker:?}");
        }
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
            let found = account(&used, "");
            mode(0o700);
            // An account that this launch would not open stops it. Else the app shows that it cannot read the folder.
            let other = known == AccountStorage::Unreadable && old.contains(&NODE) && new.contains(&NODE);
            assert_eq!(ready == Start::Ready, !other, "{name}");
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
