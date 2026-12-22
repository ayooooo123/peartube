//! Where the engine keeps the account, and its one-time move out of `Library/Caches`.
//!
//! macOS and cleaners may empty Caches, and these folders hold what nobody can give back: the identity, the vault
//! and the user's own channel. The move only renames. It never copies, merges or deletes.

use std::io;
use std::path::{Path, PathBuf};

use crate::worker::{AccountStorage, account_storage, storage_with};

/// `trackers/` is the layout before #769: the engine adopts an account from the `trackers/` beside its `node/`.
/// `cast/` holds the receiver's key pair and its paired senders. In the order in which they move.
const FOLDERS: [&str; 3] = ["trackers", "cast", "node"];

/// Whether a root's folder holds what cannot be made again.
fn storage(root: &Path, name: &str) -> AccountStorage {
    let dir = root.join(name);
    match name {
        "cast" => storage_with(&dir, &["receiver.json", "identity.json", "vault.enc"]),
        // One account per folder in it.
        "trackers" => {
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(err) if err.kind() == io::ErrorKind::NotFound && !dir.is_symlink() => return AccountStorage::Absent,
                Err(_) => return AccountStorage::Unreadable,
            };
            let accounts: Vec<_> = entries
                .map(|entry| entry.map_or(AccountStorage::Unreadable, |entry| match entry.file_type() {
                    Ok(kind) if kind.is_file() => AccountStorage::Absent,
                    _ => account_storage(&entry.path()),
                }))
                .collect();
            [AccountStorage::Present, AccountStorage::Unreadable]
                .into_iter()
                .find(|answer| accounts.contains(answer))
                .unwrap_or(AccountStorage::Absent)
        }
        _ => account_storage(&dir),
    }
}

/// `dir` and the folders in it: `trackers/` has one account per folder.
fn stores(dir: &Path) -> Vec<PathBuf> {
    let inner = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path());
    std::iter::once(dir.to_path_buf()).chain(inner).collect()
}

/// Whether another process has a store in `dir` open. An app from before the single-instance lock shows only here.
fn in_use(dir: &Path) -> bool {
    stores(dir).iter().any(|store| locked_by_another(&store.join("corestore/db/LOCK")))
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

/// The folder to use: the new one, unless only the old one is there or only the old one may hold an account. An old
/// one that cannot be read counts as one that may, so that nothing new starts in its place.
pub fn folder(old_root: &Path, new_root: &Path, name: &str) -> PathBuf {
    let (old, new) = (old_root.join(name), new_root.join(name));
    let nothing = |root| storage(root, name) == AccountStorage::Absent;
    let left_behind = name == "node"
        && !old.exists()
        && !new.exists()
        && old_root.join("trackers").exists()
        && !new_root.join("trackers").exists();
    if left_behind || (nothing(new_root) && (!nothing(old_root) || (old.exists() && !new.exists()))) {
        old
    } else {
        new
    }
}

/// Moves each folder that the new place does not have. Call it once, after the single-instance lock and before the
/// engine starts. Whatever does not move is used where it is (`folder`), and the next launch tries again.
pub fn move_all(old_root: &Path, new_root: &Path, rename: impl Fn(&Path, &Path) -> io::Result<()>) {
    if old_root == new_root {
        return;
    }
    if let Some(name) = FOLDERS.iter().find(|name| in_use(&old_root.join(name))) {
        eprintln!("PearTube: {name}/ stays in Caches: another PearTube has it open");
        return;
    }
    let unreadable = |name: &&&str| [old_root, new_root].iter().any(|root| storage(root, name) == AccountStorage::Unreadable);
    if let Some(name) = FOLDERS.iter().find(unreadable) {
        eprintln!("PearTube: nothing moves out of Caches: {name}/ cannot be read");
        return;
    }
    let account = [old_root, new_root].iter().any(|root| storage(root, "node") == AccountStorage::Present);
    for name in FOLDERS {
        let (old, new) = (old_root.join(name), new_root.join(name));
        // Beside an account, an old trackers/ is a leftover, and its vault would make the app look locked.
        if !old.exists() || (name == "trackers" && account) {
            continue;
        }
        if new.exists() {
            let used = folder(old_root, new_root, name);
            eprintln!("PearTube: {name}/ exists in Caches and in Application Support; using {}", used.display());
            continue;
        }
        let moved = std::fs::create_dir_all(new_root).and_then(|()| rename(&old, &new));
        match moved {
            Ok(()) => eprintln!("PearTube: moved {name}/ out of Caches"),
            Err(err) => eprintln!("PearTube: {name}/ stays in Caches: {err}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE: &str = "node/identity.json";
    const CAST: &str = "cast/receiver.json";
    const TRACKERS: &str = "trackers/default/identity.json";

    struct Roots(PathBuf);

    impl Roots {
        fn new(old: &[&str], new: &[&str]) -> Self {
            let root = std::env::temp_dir().join(format!("peartube-engine-folders-{:?}", std::thread::current().id()));
            let _ = std::fs::remove_dir_all(&root);
            let roots = Self(root);
            for (at, files) in [(roots.old(), old), (roots.new_root(), new)] {
                for file in files {
                    let path = at.join(file);
                    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                    std::fs::write(path, format!("{} {file}", at.file_name().unwrap().display())).unwrap();
                }
            }
            roots
        }
        fn old(&self) -> PathBuf {
            self.0.join("Caches")
        }
        fn new_root(&self) -> PathBuf {
            self.0.join("Support")
        }
        fn move_all(&self, rename: impl Fn(&Path, &Path) -> io::Result<()>) {
            move_all(&self.old(), &self.new_root(), rename);
        }
        /// What the app reads in `file`: its content names the place where it was written.
        fn read(&self, file: &str) -> String {
            let (name, rest) = file.split_once('/').unwrap();
            std::fs::read_to_string(folder(&self.old(), &self.new_root(), name).join(rest)).unwrap_or_default()
        }
        /// Every file below a root, so that a row sees what moved, what stayed and that nothing is lost.
        fn files(&self, root: &Path) -> Vec<String> {
            fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
                for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                    if entry.path().is_dir() {
                        walk(&entry.path(), root, out);
                    } else {
                        out.push(entry.path().strip_prefix(root).unwrap().display().to_string());
                    }
                }
            }
            let mut out = Vec::new();
            walk(root, root, &mut out);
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
    fn the_account_moves_out_of_caches_once_and_is_never_lost() {
        const LOG: &str = "node/diagnostics.log";
        // name, files in Caches, files in Application Support, left in Caches, then in Application Support,
        // what the app reads
        type Row = (&'static str, &'static [&'static str], &'static [&'static str], &'static [&'static str], &'static [&'static str], &'static [(&'static str, &'static str)]);
        let rows: &[Row] = &[
            ("first launch", &[NODE, CAST], &[], &[], &[CAST, NODE], &[(NODE, "Caches node/identity.json"), (CAST, "Caches cast/receiver.json")]),
            ("already moved", &[], &[NODE, CAST], &[], &[CAST, NODE], &[(NODE, "Support node/identity.json")]),
            ("cache folder gone", &[], &[], &[], &[], &[(NODE, "")]),
            ("stopped between the folders", &[NODE], &[CAST], &[], &[CAST, NODE], &[(NODE, "Caches node/identity.json"), (CAST, "Support cast/receiver.json")]),
            ("both hold an account", &[NODE], &[NODE], &[NODE], &[NODE], &[(NODE, "Support node/identity.json")]),
            ("the new one holds only a log", &[NODE], &[LOG], &[NODE], &[LOG], &[(NODE, "Caches node/identity.json")]),
            ("neither holds an account", &[LOG], &[LOG], &[LOG], &[LOG], &[(LOG, "Support node/diagnostics.log")]),
            ("before #769", &[TRACKERS], &[], &[], &[TRACKERS], &[(TRACKERS, "Caches trackers/default/identity.json")]),
            ("a leftover from before #769", &[NODE, TRACKERS], &[], &[TRACKERS], &[NODE], &[(NODE, "Caches node/identity.json")]),
        ];
        for (name, old, new, old_left, new_left, reads) in rows {
            let roots = Roots::new(old, new);
            // The second launch must change nothing.
            for launch in ["first", "second"] {
                roots.move_all(rename);
                assert_eq!(roots.files(&roots.old()), *old_left, "{name}: Caches, {launch} launch");
                assert_eq!(roots.files(&roots.new_root()), *new_left, "{name}: Application Support, {launch} launch");
                for (file, content) in *reads {
                    assert_eq!(roots.read(file), *content, "{name}, {launch} launch");
                }
            }
        }
    }

    #[test]
    fn a_folder_that_cannot_move_is_used_where_it_is() {
        for files in [&[CAST, NODE][..], &[TRACKERS]] {
            let roots = Roots::new(files, &[]);
            roots.move_all(|_, _| Err(io::ErrorKind::CrossesDevices.into()));
            assert_eq!(roots.files(&roots.old()), files);
            assert_eq!(folder(&roots.old(), &roots.new_root(), "node"), roots.old().join("node"));
        }
    }

    #[test]
    fn a_folder_that_cannot_be_read_moves_nothing_and_is_never_replaced() {
        use std::os::unix::fs::PermissionsExt;
        const LOG: &str = "node/diagnostics.log";
        // name, files in Caches, files in Application Support, the folder without access, the node/ that the app opens
        let rows: [(&str, &[&str], &[&str], &str, &str); 5] = [
            ("the old account", &[CAST, NODE], &[], "Caches/node", "Caches/node"),
            ("the old account, a new log", &[CAST, NODE], &[LOG], "Caches/node", "Caches/node"),
            ("the new account", &[CAST, NODE], &[NODE], "Support/node", "Support/node"),
            ("both, the old one unreadable", &[CAST, NODE], &[NODE], "Caches/node", "Support/node"),
            ("an account from before #769", &[TRACKERS], &[], "Caches/trackers/default", "Caches/node"),
        ];
        for (name, old, new, blocked, node) in rows {
            let roots = Roots::new(old, new);
            let blocked = roots.0.join(blocked);
            let mode = |mode| std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(mode)).unwrap();
            mode(0o000);
            roots.move_all(rename);
            let used = folder(&roots.old(), &roots.new_root(), "node");
            mode(0o700);
            assert_eq!(used, roots.0.join(node), "{name}");
            assert_eq!(roots.files(&roots.old()), old, "{name}: Caches");
            assert_eq!(roots.files(&roots.new_root()), new, "{name}: Application Support");
        }
    }

    #[test]
    fn an_older_app_that_has_the_store_open_blocks_the_move() {
        const LOCK: &str = "node/corestore/db/LOCK";
        let roots = Roots::new(&[NODE, LOCK], &[]);
        // A process does not see its own locks, so another one holds it, as an older app would.
        let mut app = std::process::Command::new("python3")
            .args(["-c", "import fcntl,sys\nf=open(sys.argv[1],'r+')\nfcntl.lockf(f,fcntl.LOCK_EX)\nprint(flush=True)\ninput()"])
            .arg(roots.old().join(LOCK))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("run python3");
        io::BufRead::read_line(&mut io::BufReader::new(app.stdout.as_mut().unwrap()), &mut String::new()).unwrap();
        roots.move_all(rename);
        let while_open = roots.files(&roots.old());
        drop(app.stdin.take());
        app.wait().unwrap();
        roots.move_all(rename);
        assert_eq!(while_open, [LOCK, NODE], "nothing moves while the older app runs");
        assert_eq!(roots.files(&roots.new_root()), [LOCK, NODE], "the next launch moves it");
    }
}
