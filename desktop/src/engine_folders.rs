//! Where the engine keeps the account, and its one-time move out of `Library/Caches`.
//!
//! macOS and cleaners may empty Caches, and these folders hold what nobody can give back: the identity, the vault
//! and the user's own channel. The move only renames. It never copies, merges or deletes.
//!
//! Only the plain case moves: a real folder with an account, to a place that is free. Everything else is opened where
//! it always was, so the engine finds what it found before. That includes `trackers/`, the layout before #769: the
//! engine takes an account over from there into `node/` by its own rules, and the next launch moves that `node/`.
//!
//! The folders stay out of Time Machine, as they were in Caches: `node/` holds the seed as plain text, and an older
//! copy put back would write a second history with the same writer key.

use std::io;
use std::path::{Path, PathBuf};

use crate::worker::{ACCOUNT_FILES, AccountStorage, account_storage, storage_with};

struct Kind {
    name: &'static str,
    /// Any of these files makes the folder one to keep.
    files: &'static [&'static str],
    /// The folders in the old place that the engine may still need there.
    old: &'static [&'static str],
}

const NODE: Kind = Kind { name: "node", files: ACCOUNT_FILES, old: &["node", "trackers"] };
/// The key pair that the paired phones know, the user's external sources, and the node that a receiver had here.
const CAST: Kind = Kind {
    name: "cast",
    files: &["receiver.json", "external-providers.json", "identity.json", "vault.enc"],
    old: &["cast"],
};

/// Missing, or an empty real folder. What cannot be read is not free.
fn is_free(dir: &Path) -> bool {
    match dir.symlink_metadata() {
        Ok(meta) => meta.is_dir() && std::fs::read_dir(dir).is_ok_and(|mut files| files.next().is_none()),
        Err(err) => err.kind() == io::ErrorKind::NotFound,
    }
}

impl Kind {
    fn left_in(&self, old_root: &Path) -> Vec<PathBuf> {
        self.old.iter().map(|name| old_root.join(name)).filter(|dir| !is_free(dir)).collect()
    }

    /// The new place wins with an account, and also if nobody can tell whether it has one: then nothing opens, which is
    /// better than an older account without a word. The user reads `Folders::other_account_note`. A link is not a
    /// plain folder: it may point into Caches, so the old place is used, as on `main`.
    fn choose(&self, old_root: &Path, new_root: &Path) -> PathBuf {
        let new = new_root.join(self.name);
        if new.is_symlink() {
            return old_root.join(self.name);
        }
        let stays = storage_with(&new, self.files) == AccountStorage::Absent && !self.left_in(old_root).is_empty();
        if stays { old_root.join(self.name) } else { new }
    }

    fn move_plain(
        &self,
        old_root: &Path,
        new_root: &Path,
        rename: impl Fn(&Path, &Path) -> io::Result<()>,
        exclude: impl Fn(&Path) -> io::Result<()>,
    ) -> io::Result<()> {
        let (old, new) = (old_root.join(self.name), new_root.join(self.name));
        if storage_with(&old, self.files) != AccountStorage::Present {
            return Err(io::Error::other("it holds no account that can be read"));
        }
        if old.is_symlink() {
            // Someone put the folder elsewhere on purpose, and a relative link would break.
            return Err(io::Error::other("it is a link"));
        }
        std::fs::read_dir(&old)?;
        std::fs::create_dir_all(new_root)?;
        // The mark moves with the folder, so a backup never sees the account without it. If it cannot be set, the
        // account is still safer out of Caches, and `mark` tries again and says so.
        let _ = exclude(&old);
        // It replaces an empty real folder, and refuses anything else that is there.
        rename(&old, &new)
    }

    /// Marks the folder in use, which may be new, before the engine writes into it. Caches needs no mark.
    fn mark(&self, new_root: &Path, exclude: impl Fn(&Path) -> io::Result<()>) -> io::Result<()> {
        use std::os::unix::fs::DirBuilderExt;
        let dir = new_root.join(self.name);
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
        exclude(&dir)
    }
}

/// Keeps a folder and what is in it out of Time Machine, with the attribute that `NSURLIsExcludedFromBackupKey` sets.
pub fn exclude_from_backup(dir: &Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    const NAME: &std::ffi::CStr = c"com.apple.metadata:com_apple_backup_excludeItem";
    /// The string "com.apple.backupd" as a binary property list.
    const VALUE: &[u8] = b"bplist00\x5f\x10\x11com.apple.backupd\x08\
        \0\0\0\0\0\0\x01\x01\0\0\0\0\0\0\0\x01\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\x1c";
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    // SAFETY: both strings end with a NUL, and VALUE is valid for its length. A null buffer of length 0 only asks for
    // the size.
    let done = unsafe {
        libc::getxattr(path.as_ptr(), NAME.as_ptr(), std::ptr::null_mut(), 0, 0, 0) > 0
            || libc::setxattr(path.as_ptr(), NAME.as_ptr(), VALUE.as_ptr().cast(), VALUE.len(), 0, 0) == 0
    };
    if done { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// The folders that this launch uses.
pub struct Folders {
    pub node: PathBuf,
    pub cast: PathBuf,
    /// The folder in the old place with an account that this launch passes over.
    other_account: Option<PathBuf>,
}

impl Folders {
    /// What the user reads when the engine cannot open `node`, if there is another account. It says nothing about the
    /// state of `node`: before some failures the engine has written there. The other account is never touched.
    pub fn other_account_note(&self) -> Option<String> {
        let (node, other) = (self.node.display(), self.other_account.as_ref()?.display());
        Some(format!(
            "PearTube can't open the account in {node}. Another account is in {other}. \
             PearTube did not open or change that one."
        ))
    }
}

/// Whether both paths lead to one folder, or `node` leads into `dir`: someone may have linked the new place to the
/// old one, or into the old `trackers/`.
fn resolves_into(node: &Path, dir: &Path) -> bool {
    let (Ok(node), Ok(dir)) = (node.canonicalize(), dir.canonicalize()) else { return false };
    node == dir || node.starts_with(dir)
}

pub fn choose(old_root: &Path, new_root: &Path) -> Folders {
    let (node, old) = (NODE.choose(old_root, new_root), old_root.join("node"));
    // The old place is only passed over when the new place is used: in Caches the engine takes `trackers/` over.
    let passed_over = node != old && account(&old) == AccountStorage::Present;
    let other_account = passed_over
        .then(|| if is_free(&old) { old_root.join("trackers") } else { old.clone() })
        .filter(|other| !resolves_into(&node, other));
    Folders { node, cast: CAST.choose(old_root, new_root), other_account }
}

/// Whether a start with the account is right for `node`. One in the `trackers/` beside a free `node/` counts too: the
/// engine takes it over only at such a start, not at a guest's.
pub fn account(node: &Path) -> AccountStorage {
    let stores = || std::fs::read_dir(node.with_file_name("trackers")).into_iter().flatten().flatten();
    if is_free(node) && stores().any(|store| account_storage(&store.path()) == AccountStorage::Present) {
        return AccountStorage::Present;
    }
    account_storage(node)
}

/// Moves `node/` and `cast/`, each on its own and with one rename. What does not move is used where it is (`choose`),
/// and the next launch tries again. Call it once, after the single-instance lock.
///
/// Returns the lines for the log, or `None` if an app from before that lock has a store open: then this launch must
/// not start the engine.
pub fn prepare(
    old_root: &Path,
    new_root: &Path,
    rename: impl Fn(&Path, &Path) -> io::Result<()>,
    exclude: impl Fn(&Path) -> io::Result<()>,
) -> Option<Vec<String>> {
    if old_root == new_root {
        return Some(Vec::new());
    }
    if ["node", "trackers", "cast"].iter().any(|name| in_use(&old_root.join(name))) {
        return None;
    }
    let line = |kind: &Kind| {
        let moved = kind.move_plain(old_root, new_root, &rename, &exclude);
        let used = kind.choose(old_root, new_root);
        let in_backups = if used.starts_with(new_root) { kind.mark(new_root, &exclude).err() } else { None };
        let mut left = kind.left_in(old_root);
        left.retain(|dir| !resolves_into(&used, dir));
        let note = match moved {
            Err(why) if used.starts_with(old_root) => format!(", which did not move to Application Support: {why}"),
            _ if !left.is_empty() => format!(", left as it is: {left:?}"),
            _ => String::new(),
        };
        let backup = in_backups.map_or_else(String::new, |why| format!(", which is not kept out of backups: {why}"));
        format!("PearTube: using {}{note}{backup}", used.display())
    };
    Some(vec![line(&NODE), line(&CAST)])
}

/// What `take_receiver` did. `locks` keep every other app off the same key; hold them until this app ends.
#[derive(Debug)]
pub struct Taken {
    pub copied: bool,
    /// What was wrong with the other place, if the key came from one of two.
    pub passed_over: Option<NotTaken>,
    pub locks: Vec<std::fs::File>,
}

/// Why the receiver must not start: the engine would make a new key, or run beside another app with the same one.
#[derive(Debug, PartialEq)]
pub enum NotTaken {
    /// The old receiver runs, or a Mac app that casts without an account, with the old receiver's key.
    InUse,
    /// This file is there, and holds no key.
    Damaged(PathBuf),
    /// What could not be read or written, and why.
    Failed(String),
}

/// Up to v0.5.0 the receiver kept its key and pairing secrets in the `cast/` of the Mac app. A receiver without a
/// `cast/` of its own gets a copy, so the paired phones still find it and are let in. The old file is only read. This
/// happens once: from then on `cast` is not empty, and what the receiver has there is never replaced.
///
/// `app_roots` are the Mac app's folders in Caches and in Application Support.
pub fn take_receiver(
    app_roots: [&Path; 2],
    cast: &Path,
    exclude: impl Fn(&Path) -> io::Result<()>,
) -> Result<Taken, NotTaken> {
    let locks = keep_others_off(app_roots)?;
    if !is_free(cast) {
        return Ok(Taken { copied: false, passed_over: None, locks });
    }
    // Caches comes first. If both have a key, the old receiver ran again after the Mac app had moved the first one, and
    // it answered with the one in Caches until now. If the Mac app moves the folder at this moment, it is found too.
    let mut problem = None;
    for root in app_roots {
        let path = root.join("cast/receiver.json");
        let file = match read_small(&path) {
            Ok(file) => file,
            Err(err) => {
                let behind_a_link = storage_with(&root.join("cast"), &["receiver.json"]) == AccountStorage::Unreadable
                    || (root.is_symlink() && !root.exists());
                if err.kind() != io::ErrorKind::NotFound || behind_a_link {
                    problem = Some(NotTaken::Failed(format!("{}: {err}", path.display())));
                }
                continue;
            }
        };
        match is_receiver(&file) {
            // A key that cannot be read now may still come back, so that counts more.
            None => problem = problem.or(Some(NotTaken::Damaged(path))),
            Some(false) => {}
            Some(true) => {
                write_whole(&file, cast, exclude)
                    .map_err(|err| NotTaken::Failed(format!("{}: {err}", cast.display())))?;
                return Ok(Taken { copied: true, passed_over: problem, locks });
            }
        }
    }
    problem.map_or(Ok(Taken { copied: false, passed_over: None, locks }), Err)
}

/// The engine's `receiver.json` has about 200 bytes. Of a much larger file only the start is read, which is no JSON.
fn read_small(path: &Path) -> io::Result<Vec<u8>> {
    use std::io::Read;
    let mut file = Vec::new();
    std::fs::File::open(path)?.take(64 * 1024).read_to_end(&mut file)?;
    Ok(file)
}

/// `cast` appears with the whole file in it, or not at all: then the next launch tries again.
fn write_whole(file: &[u8], cast: &Path, exclude: impl Fn(&Path) -> io::Result<()>) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let tmp = cast.with_extension("tmp");
    if tmp.symlink_metadata().is_ok_and(|meta| !meta.is_dir()) {
        std::fs::remove_file(&tmp)?;
    }
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&tmp)?;
    let _ = exclude(&tmp);
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(tmp.join("receiver.json"))?;
    out.write_all(file)?;
    out.sync_all()?;
    std::fs::rename(&tmp, cast)?;
    // The copy is there. If a power loss undoes the rename, the next launch makes it again.
    let _ = cast.parent().map(|dir| std::fs::File::open(dir).and_then(|dir| dir.sync_all()));
    Ok(())
}

/// Whether the receiver app wrote this `receiver.json`, or `None` if it holds no key. The Mac app has a file too if it
/// cast without an account, under the engine's default name. No phone paired with that key.
fn is_receiver(file: &[u8]) -> Option<bool> {
    let id: serde_json::Value = serde_json::from_slice(file).ok()?;
    let seed = id["seed"].as_str()?;
    (seed.len() == 64 && seed.bytes().all(|b| b.is_ascii_hexdigit())).then(|| id["name"] != "PearTube TV")
}

/// Two apps with one key take each other's phones. The engine locks this file of its store as long as it runs, and
/// does not start if another process has the lock (v0.5.0 too). So the new receiver holds the old one's lock.
fn keep_others_off(app_roots: [&Path; 2]) -> Result<Vec<std::fs::File>, NotTaken> {
    let mut locks = Vec::new();
    for cast in app_roots.map(|root| root.join("cast")) {
        if read_small(&cast.join("receiver.json")).ok().and_then(|file| is_receiver(&file)) != Some(true) {
            continue;
        }
        // Without a store, or without access to it, the old receiver does not run.
        let Ok(store) = std::fs::File::open(cast.join("corestore/CORESTORE")) else { continue };
        if matches!(store.try_lock(), Err(std::fs::TryLockError::WouldBlock)) {
            return Err(NotTaken::InUse);
        }
        locks.push(store);
    }
    Ok(locks)
}

/// Whether another process has a store in `dir`, or in a folder of it, open.
fn in_use(dir: &Path) -> bool {
    let inner = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path());
    std::iter::once(dir.to_path_buf()).chain(inner).any(|store| locked_by_another(&store.join("corestore/db/LOCK")))
}

/// The JS engine locks this file with `fcntl`, the Rust engine with `flock`. On macOS, `F_GETLK` sees both.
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::os::unix::fs::{PermissionsExt, symlink};

    const NODE: &str = "node/identity.json";
    const STORE: &str = "node/corestore/db/CURRENT";
    const LOG: &str = "node/diagnostics.log";
    const CAST: &str = "cast/receiver.json";
    const PHRASE: &str =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    /// Runs code against the engine's own files.
    fn engine(code: &str, input: Value) -> String {
        let read = "const input = JSON.parse((await process.stdin.toArray()).join(''))\n";
        let mut child = std::process::Command::new("node")
            .args(["--input-type=module", "-e", &format!("{read}{code}")])
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("run node");
        io::Write::write_all(&mut child.stdin.take().unwrap(), input.to_string().as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()
    }

    /// The engine's real take-over (worklet/helpers.js) for each start: its `node/` and the names in its settings.
    fn take_over(starts: &[(PathBuf, &Value)]) {
        let code = "import { adoptLegacyNodeStore } from './worklet/helpers.js'
            console.log = console.info = console.warn = () => {}
            for (const [node, names] of input) adoptLegacyNodeStore(node, names)";
        engine(code, json!(starts));
    }

    /// An identity.json that the engine refuses to open (`a_failed_start_names_the_other_account` runs that).
    const DAMAGED: &str = "{ \"masterSeed\": ";

    /// The account that the engine opens in `node/`.
    fn account_in(node: &Path) -> Option<String> {
        let read = |file: &&str| std::fs::read_to_string(node.join(file)).ok();
        ["identity.json", "vault.enc"].iter().find_map(read).filter(|account| account != DAMAGED)
    }

    /// The same, or else a store without an account.
    fn found_in(node: &Path) -> String {
        let store = || std::fs::read_to_string(node.join("corestore/db/CURRENT")).ok();
        account_in(node).or_else(store).unwrap_or_default()
    }

    fn rename(from: &Path, to: &Path) -> io::Result<()> {
        std::fs::rename(from, to)
    }

    struct Roots {
        root: PathBuf,
        /// Folders without full access, and their mode.
        blocked: Vec<(PathBuf, u32)>,
    }

    impl Roots {
        fn new(old: &[&str], new: &[&str]) -> Self {
            static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!("peartube-engine-folders-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let roots = Self { root, blocked: Vec::new() };
            for (at, files) in [("Caches", old), ("Support", new)] {
                for file in files {
                    roots.write(&format!("{at}/{file}"), &format!("{at} {file}"));
                }
            }
            roots
        }
        fn write(&self, file: &str, text: &str) {
            let path = self.root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        fn account(&self, dir: &str, seed: &str) {
            self.write(&format!("{dir}/identity.json"), &json!({ "masterSeed": seed, "founded": "", "was": dir }).to_string());
            self.write(&format!("{dir}/corestore/db/CURRENT"), dir);
        }
        fn block(&mut self, dir: String, mode: u32) {
            self.blocked.push((self.root.join(dir), mode));
            self.set_access(false);
        }
        fn set_access(&self, all: bool) {
            for (dir, mode) in &self.blocked {
                let mode = if all { 0o700 } else { *mode };
                std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
            }
        }
        fn old(&self) -> PathBuf {
            self.root.join("Caches")
        }
        fn support(&self) -> PathBuf {
            self.root.join("Support")
        }
        fn launch(&self) -> Vec<String> {
            prepare(&self.old(), &self.support(), rename, exclude_from_backup).expect("no other app is open")
        }
        fn choose(&self) -> Folders {
            choose(&self.old(), &self.support())
        }
        /// Every file below a root: what moved, what stayed, and that nothing is lost.
        fn files(&self, root: &str) -> Vec<String> {
            fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
                for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                    if entry.file_type().unwrap().is_dir() {
                        walk(&entry.path(), root, out);
                    } else {
                        out.push(entry.path().strip_prefix(root).unwrap().display().to_string());
                    }
                }
            }
            let (root, mut out) = (self.root.join(root), Vec::new());
            walk(&root, &root, &mut out);
            out.sort();
            out
        }
        /// Every account, wherever it is now.
        fn accounts(&self) -> Vec<String> {
            self.set_access(true);
            let is_account = |file: &String| file.ends_with("identity.json") || file.ends_with("vault.enc");
            let read = |file: String| std::fs::read_to_string(self.root.join(file)).unwrap();
            let mut found: Vec<String> = self.files("").into_iter().filter(is_account).map(read).collect();
            found.sort();
            self.set_access(false);
            found
        }
    }

    impl Drop for Roots {
        fn drop(&mut self) {
            for (dir, _) in &self.blocked {
                let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// Writes one state of `node/` and one of `trackers/`. `trackers/linked` has the account of `seed`, which owns
    /// `channel`.
    fn fill(roots: &mut Roots, at: &str, node: &str, trackers: &str, seed: &str, channel: &str) {
        const OTHER: &str = "abababababababababababababababababababababababababababababababab";
        let place = roots.root.join(at);
        std::fs::create_dir_all(&place).unwrap();
        match node {
            "missing" => {}
            "empty" => std::fs::create_dir(place.join("node")).unwrap(),
            "log" => roots.write(&format!("{at}/{LOG}"), "log"),
            "store" => roots.write(&format!("{at}/{STORE}"), at),
            "vault" => roots.write(&format!("{at}/node/vault.enc"), at),
            "account" => roots.account(&format!("{at}/node"), OTHER),
            "damaged" => roots.write(&format!("{at}/{NODE}"), DAMAGED),
            "unreadable" | "cannot be listed" => {
                roots.account(&format!("{at}/node"), OTHER);
                // Without the right to list a folder, its files still open by name.
                roots.block(format!("{at}/node"), if node == "unreadable" { 0 } else { 0o300 });
            }
            "link to an empty folder" => {
                std::fs::create_dir_all(roots.root.join("empty")).unwrap();
                symlink("../empty", place.join("node")).unwrap();
            }
            "link to an account" => {
                roots.account(&format!("{at}/elsewhere"), OTHER);
                symlink("elsewhere", place.join("node")).unwrap();
            }
            "link to a missing disk" => symlink("../no disk/node", place.join("node")).unwrap(),
            _ => unreachable!("{node}"),
        }
        let accounts: &[&str] = match trackers {
            "missing" | "empty" | "log" | "link" => &[],
            "names that the engine skips" => &["node", "cast"],
            "one" | "channel store" | "unreadable" => &["default"],
            "two" => &["default", "linked"],
            "one, one unreadable" => &["linked", "broken"],
            "one unreadable" => &["broken"],
            _ => unreachable!("{trackers}"),
        };
        for name in accounts {
            roots.account(&format!("{at}/trackers/{name}"), if *name == "linked" { seed } else { OTHER });
        }
        if accounts.contains(&"broken") {
            roots.block(format!("{at}/trackers/broken"), 0);
        }
        match trackers {
            "empty" => std::fs::create_dir(place.join("trackers")).unwrap(),
            "log" => roots.write(&format!("{at}/trackers/diagnostics.log"), "log"),
            "names that the engine skips" => roots.write(&format!("{at}/trackers/no corestore/identity.json"), at),
            "channel store" => roots.write(&format!("{at}/trackers/{channel}/corestore/db/CURRENT"), "a channel"),
            "unreadable" => roots.block(format!("{at}/trackers"), 0),
            "link" => {
                roots.account(&format!("{at}/old trackers/linked"), seed);
                symlink("old trackers", place.join("trackers")).unwrap();
            }
            _ => {}
        }
    }

    #[test]
    fn the_engine_opens_the_account_that_it_opened_in_caches() {
        const NODES: [&str; 11] = [
            "missing", "empty", "log", "store", "vault", "account", "unreadable", "cannot be listed",
            "link to an empty folder", "link to an account", "link to a missing disk",
        ];
        const TRACKERS: [&str; 11] = [
            "missing", "empty", "log", "names that the engine skips", "unreadable", "one unreadable",
            // Here the names of the start matter, if node/ is free.
            "one", "two", "channel store", "one, one unreadable", "link",
        ];
        // Application Support: node/ and trackers/. No app writes that trackers/.
        const NEW: [(&str, &str); 11] = [
            ("missing", "missing"), ("empty", "missing"), ("missing", "one"), ("log", "missing"), ("store", "missing"),
            ("vault", "missing"), ("account", "missing"), ("unreadable", "missing"), ("damaged", "missing"),
            ("link to an empty folder", "missing"), ("link to a missing disk", "missing"),
        ];
        let derive = "import { deriveIdentityFromSeed, mnemonicToMasterSeed } from './src/mnemonic.js'
            const seed = Buffer.from(mnemonicToMasterSeed(input)).toString('hex')
            process.stdout.write(seed + ' ' + deriveIdentityFromSeed(seed).channelKey)";
        let derived = engine(derive, json!(PHRASE));
        let (seed, channel) = derived.split_once(' ').unwrap();
        let starts =
            [json!({}), json!({ "tracker": channel }), json!({ "masterSeed": seed }), json!({ "mnemonic": PHRASE })];

        struct Case<'a> {
            name: String,
            names: &'a Value,
            /// The state as `main` opens it, and the same state after this launch.
            main: Roots,
            moved: Roots,
            accounts: Vec<String>,
            node: PathBuf,
            /// The new place has an account, or the old place has nothing.
            new_place: bool,
            /// The engine cannot open the new node/, so nothing opens. If `main` opens an account in Caches, that is the one
            /// intended difference from it: an older app could have written that account after the move.
            refused: bool,
        }
        let none = |it: &str| ["missing", "empty"].contains(&it);
        let mut states = Vec::new();
        for old_node in NODES {
            for (at, old_trackers) in TRACKERS.into_iter().enumerate() {
                let starts = &starts[..if at >= 6 && none(old_node) { 4 } else { 1 }];
                for new in NEW {
                    states.extend(starts.iter().map(|names| (old_node, old_trackers, new, names)));
                }
            }
        }
        let mut cases = Vec::new();
        for (old_node, old_trackers, (new_node, new_trackers), names) in states {
            let [main, moved] = [(); 2].map(|()| {
                let mut roots = Roots::new(&[], &[]);
                fill(&mut roots, "Caches", old_node, old_trackers, seed, channel);
                fill(&mut roots, "Support", new_node, new_trackers, seed, channel);
                roots
            });
            let name = format!("Caches: {old_node}, {old_trackers}; Support: {new_node}, {new_trackers}; {names}");
            // A link in the new place is never used: it may point into Caches.
            let new_is_link = new_node.starts_with("link");
            let refused = !new_is_link && ["unreadable", "damaged"].contains(&new_node);
            let new_place =
                !new_is_link && (["vault", "account"].contains(&new_node) || (none(old_node) && none(old_trackers)));
            let moves = !new_is_link && ["vault", "account"].contains(&old_node) && none(new_node);
            let accounts = moved.accounts();
            moved.launch();
            let node = moved.choose().node;
            let expected = if refused || new_place || moves { moved.support() } else { moved.old() };
            assert_eq!(node, expected.join("node"), "{name}");
            cases.push(Case { name, names, main, moved, accounts, node, new_place, refused });
        }

        let mut engines = Vec::new();
        for case in &cases {
            let nodes = [case.main.old().join("node"), case.main.support().join("node"), case.node.clone()];
            engines.extend(nodes.map(|node| (node, case.names)));
        }
        take_over(&engines);
        let mut taken = std::collections::BTreeSet::new();
        let mut intended_differences = 0;
        for case in &mut cases {
            let opened = found_in(&case.node);
            if case.refused {
                assert_eq!(opened, "", "{}: opened, but the engine cannot open the new node/", case.name);
                if let Some(on_main) = account_in(&case.main.old().join("node")) {
                    intended_differences += 1;
                    let note = case.moved.choose().other_account_note();
                    assert!(note.is_some(), "{}: main opens {on_main}, and the user is not told", case.name);
                    assert!(case.moved.accounts().contains(&on_main), "{}: {on_main} is lost", case.name);
                }
            } else {
                let place = if case.new_place { case.main.support() } else { case.main.old() };
                assert_eq!(opened, found_in(&place.join("node")), "{}: not the account that main opens", case.name);
            }
            assert_eq!(case.moved.accounts(), case.accounts, "{}: an account is lost", case.name);
            if opened.contains("trackers/linked") {
                taken.insert(case.names.to_string());
            }
            // An engine that finds no account writes one.
            if storage_with(&case.node, ACCOUNT_FILES) == AccountStorage::Absent {
                std::fs::create_dir_all(&case.node).unwrap();
                std::fs::write(case.node.join("identity.json"), "fresh").unwrap();
                case.accounts = case.moved.accounts();
            }
        }
        assert_eq!(taken.len(), starts.len(), "every kind of start took an account over: {taken:?}");
        assert!(intended_differences > 0);

        let first: Vec<String> = cases.iter().map(|case| found_in(&case.node)).collect();
        for case in &mut cases {
            case.moved.launch();
            case.node = case.moved.choose().node;
        }
        take_over(&cases.iter().map(|case| (case.node.clone(), case.names)).collect::<Vec<_>>());
        for (case, first) in cases.iter().zip(first) {
            assert_eq!(found_in(&case.node), first, "{}: the second launch", case.name);
            assert_eq!(case.moved.accounts(), case.accounts, "{}: lost at the second launch", case.name);
        }
    }

    #[test]
    fn the_engine_folders_stay_out_of_backups() {
        let marked = |dir: &Path| {
            let out = std::process::Command::new("/usr/bin/xattr").arg(dir).output().expect("run xattr");
            String::from_utf8(out.stdout).unwrap().contains("com_apple_backup_excludeItem")
        };
        let roots = Roots::new(&[NODE, CAST], &["settings.json"]);
        let both = ["node", "cast"].map(|name| roots.support().join(name));
        // Time Machine may run at any moment, so an account never arrives in the new place without the mark.
        let marked_rename = |from: &Path, to: &Path| {
            assert!(marked(from), "{} has no mark yet", from.display());
            rename(from, to)
        };
        prepare(&roots.old(), &roots.support(), marked_rename, exclude_from_backup).expect("no other app is open");
        assert_eq!(roots.files("Support"), [CAST, NODE, "settings.json"]);
        assert!(both.iter().all(|dir| marked(dir)));
        assert!(!marked(&roots.support()), "the settings are backed up as before");

        for dir in &both {
            assert!(std::process::Command::new("/usr/bin/xattr").arg("-c").arg(dir).status().unwrap().success());
        }
        roots.launch();
        assert!(both.iter().all(|dir| marked(dir)), "the next start sets a missing mark again");

        // The first start of a new Mac: the folders are there, with the mark, before the engine writes into them.
        let roots = Roots::new(&[], &[]);
        roots.launch();
        assert!(["node", "cast"].iter().all(|name| marked(&roots.support().join(name))));

        // Without the mark the account still leaves Caches, and the log says it.
        let roots = Roots::new(&[NODE], &[]);
        let refuse = |_: &Path| Err(io::Error::from_raw_os_error(libc::ENOTSUP));
        let log = prepare(&roots.old(), &roots.support(), rename, refuse).expect("no other app is open");
        assert_eq!(roots.files("Support"), [NODE]);
        assert!(log[0].contains("Support/node, which is not kept out of backups: "), "{log:?}");
    }

    /// The process can end between any two steps. Each change is one call here, so an end before change `n` is a
    /// launch in which every call from `n` on does nothing.
    #[test]
    fn a_launch_that_ends_at_any_step_loses_no_account() {
        for ends_before in 0.. {
            let roots = Roots::new(&[CAST, STORE], &["settings.json"]);
            roots.account("Caches/node", "seed");
            let before = (roots.accounts(), found_in(&roots.old().join("node")));
            let calls = std::cell::Cell::new(0);
            let ended = || {
                calls.set(calls.get() + 1);
                if calls.get() > ends_before { Err(io::Error::other("the process ended")) } else { Ok(()) }
            };
            let stopping_rename = |from: &Path, to: &Path| ended().and_then(|()| rename(from, to));
            let stopping_mark = |dir: &Path| ended().and_then(|()| exclude_from_backup(dir));
            prepare(&roots.old(), &roots.support(), stopping_rename, stopping_mark).expect("no other app is open");
            assert_eq!(found_in(&roots.choose().node), before.1, "before step {ends_before}");

            roots.launch();
            assert_eq!(roots.choose().node, roots.support().join("node"), "before step {ends_before}");
            assert_eq!((roots.accounts(), found_in(&roots.choose().node)), before, "before step {ends_before}");
            assert_eq!(roots.files("Caches"), [""; 0], "before step {ends_before}");
            assert_eq!(roots.files("Support"), [CAST, STORE, NODE, "settings.json"], "before step {ends_before}");
            if calls.get() <= ends_before {
                assert_eq!(calls.get(), 6, "a mark, a rename and the check of the mark, for node/ and cast/");
                break;
            }
        }
    }

    #[test]
    fn an_account_from_before_769_moves_at_the_second_launch() {
        let roots = Roots::new(&["trackers/channel/corestore/db/CURRENT"], &[]);
        roots.account("Caches/trackers/default", "");
        let log = roots.launch();
        assert!(log[0].contains("Caches/node, which did not move"), "{log:?}");
        assert_eq!(roots.choose().node, roots.old().join("node"));
        take_over(&[(roots.choose().node, &json!({}))]);
        let account = found_in(&roots.old().join("node"));
        assert!(account.contains("trackers/default"), "the engine took it over: {account:?}");

        let log = roots.launch();
        let left = [roots.old().join("trackers")];
        assert!(log[0].ends_with(&format!("Support/node, left as it is: {left:?}")), "{log:?}");
        assert_eq!(roots.choose().node, roots.support().join("node"));
        assert_eq!(found_in(&roots.choose().node), account);
        assert_eq!(roots.files("Caches"), ["trackers/channel/corestore/db/CURRENT"]);
    }

    #[test]
    fn the_note_names_both_folders_only_if_an_account_is_passed_over() {
        // Files in Caches, and the folder that the note names.
        let rows: [(&[&str], Option<&str>); 5] = [
            (&[NODE], Some("Caches/node")),
            (&["trackers/channel/identity.json"], Some("Caches/trackers")),
            (&[NODE, "trackers/channel/identity.json"], Some("Caches/node")),
            (&[LOG], None),
            (&[], None),
        ];
        for (old, named) in rows {
            let roots = Roots::new(old, &[NODE]);
            let note = roots.choose().other_account_note();
            assert_eq!(note.is_some(), named.is_some(), "{old:?}: {note:?}");
            if let (Some(note), Some(named)) = (note, named) {
                for folder in [roots.support().join("node"), roots.root.join(named)] {
                    assert!(note.contains(&format!("in {}", folder.display())), "{old:?}: {note}");
                }
            }
        }
        let roots = Roots::new(&[NODE], &[]);
        assert_eq!(choose(&roots.old(), &roots.old()).other_account_note(), None, "one place for both");
        assert_eq!(roots.choose().other_account_note(), None, "the account in Caches is the one in use");
        let roots = Roots::new(&["trackers/channel/identity.json"], &[]);
        assert_eq!(roots.choose().node, roots.old().join("node"));
        assert_eq!(roots.choose().other_account_note(), None, "the engine takes it over in Caches");
    }

    #[test]
    fn a_link_to_the_old_folder_is_not_another_account() {
        let roots = Roots::new(&[NODE], &[]);
        std::fs::create_dir(roots.support()).unwrap();
        symlink("../Caches/node", roots.support().join("node")).unwrap();
        let log = roots.launch();
        let old = roots.old().join("node");
        assert!(log[0].starts_with(&format!("PearTube: using {}", old.display())), "{log:?}");
        assert_eq!(roots.choose().node, old);
        assert_eq!(roots.choose().other_account_note(), None);
        assert_eq!(roots.files("Caches"), [NODE]);
        assert!(roots.support().join("node").is_symlink(), "the link is not moved");
    }

    #[test]
    fn a_link_into_the_old_trackers_is_left_to_main() {
        const KEEP: &str = "trackers/default/corestore/keep";
        let roots = Roots::new(&[KEEP], &[]);
        symlink("no disk/identity.json", &roots.old().join("trackers/default/identity.json")).unwrap();
        std::fs::create_dir_all(roots.support()).unwrap();
        symlink("../Caches/trackers/default", roots.support().join("node")).unwrap();
        let before = roots.files("Caches/trackers/default");
        let log = roots.launch();
        assert!(log[0].starts_with(&format!("PearTube: using {}", roots.old().join("node").display())), "{log:?}");
        assert_eq!(roots.choose().node, roots.old().join("node"));
        assert_eq!(roots.choose().other_account_note(), None);
        assert_eq!(roots.files("Caches/trackers/default"), before);
        assert!(roots.support().join("node").is_symlink(), "the link is not moved");
    }

    #[test]
    fn a_receiver_starts_with_the_account_that_the_engine_can_take_over() {
        const TRACKERS: &str = "trackers/channel/identity.json";
        let rows: [(&[&str], AccountStorage); 6] = [
            (&[TRACKERS, "trackers/channel/corestore/db/CURRENT"], AccountStorage::Present),
            (&[NODE], AccountStorage::Present),
            (&[TRACKERS, LOG], AccountStorage::Absent),
            (&["trackers/default/corestore/db/CURRENT"], AccountStorage::Absent),
            (&[LOG], AccountStorage::Absent),
            (&[], AccountStorage::Absent),
        ];
        for (files, expected) in rows {
            let roots = Roots::new(files, &[]);
            assert_eq!(account(&roots.old().join("node")), expected, "{files:?}");
        }
        let roots = Roots::new(&[TRACKERS], &[]);
        std::fs::create_dir(roots.old().join("node")).unwrap();
        assert_eq!(account(&roots.old().join("node")), AccountStorage::Present, "an empty node/");
        let mut roots = Roots::new(&[TRACKERS, NODE], &[]);
        roots.block("Caches/node".into(), 0);
        assert_eq!(account(&roots.old().join("node")), AccountStorage::Unreadable);
    }

    #[test]
    fn the_new_account_wins_and_the_log_names_the_old_one() {
        let roots = Roots::new(&[NODE], &[NODE]);
        let log = roots.launch();
        let left = [roots.old().join("node")];
        assert!(log[0].ends_with(&format!("Support/node, left as it is: {left:?}")), "{log:?}");
        assert_eq!(roots.choose().node, roots.support().join("node"));
        assert_eq!(roots.files(""), [format!("Caches/{NODE}"), format!("Support/{NODE}")]);
    }

    #[test]
    fn the_cast_folder_moves_on_its_own() {
        const SOURCES: &str = "cast/external-providers.json";
        const CAST_LOG: &str = "cast/diagnostics.log";
        type Files = &'static [&'static str];
        // Files in Caches and in Application Support, the same after the launch, and the place of the cast/ in use.
        let rows: [(Files, Files, Files, Files, &str); 10] = [
            (&[CAST, NODE], &[], &[], &[CAST, NODE], "Support"),
            (&[CAST], &[NODE], &[], &[CAST, NODE], "Support"),
            (&[CAST, LOG], &[], &[LOG], &[CAST], "Support"),
            (&[SOURCES], &[], &[], &[SOURCES], "Support"),
            (&["cast/identity.json"], &[], &[], &["cast/identity.json"], "Support"),
            (&["cast/vault.enc"], &[], &[], &["cast/vault.enc"], "Support"),
            (&[CAST], &[CAST], &[CAST], &[CAST], "Support"),
            (&[CAST], &[CAST_LOG], &[CAST], &[CAST_LOG], "Caches"),
            (&[CAST_LOG], &[], &[CAST_LOG], &[], "Caches"),
            (&[], &[], &[], &[], "Support"),
        ];
        for (old, new, old_left, new_left, used) in rows {
            let roots = Roots::new(old, new);
            for launch in ["first", "second"] {
                roots.launch();
                assert_eq!(roots.files("Caches"), old_left, "{old:?}, {new:?}: {launch} launch");
                assert_eq!(roots.files("Support"), new_left, "{old:?}, {new:?}: {launch} launch");
                assert_eq!(roots.choose().cast, roots.root.join(used).join("cast"), "{old:?}, {new:?}: {launch} launch");
            }
        }
    }

    #[test]
    fn what_cannot_move_is_used_where_it_is() {
        let roots = Roots::new(&[CAST, NODE], &[]);
        let no_move = |_: &Path, _: &Path| Err(io::Error::other("another volume"));
        let log = prepare(&roots.old(), &roots.support(), no_move, exclude_from_backup).unwrap();
        assert!(log.iter().all(|line| line.ends_with("did not move to Application Support: another volume")), "{log:?}");
        assert_eq!(roots.files("Caches"), [CAST, NODE]);
        assert_eq!(roots.choose().node, roots.old().join("node"));
        assert_eq!(roots.choose().cast, roots.old().join("cast"));
    }

    #[test]
    fn an_old_place_that_cannot_be_read_stays_in_use() {
        let mut roots = Roots::new(&[CAST, NODE], &[]);
        roots.block("Caches".into(), 0);
        roots.launch();
        assert_eq!(roots.choose().node, roots.old().join("node"));
        assert_eq!(roots.choose().cast, roots.old().join("cast"));
        roots.set_access(true);
        assert_eq!(roots.files(""), [CAST, NODE].map(|file| format!("Caches/{file}")));
    }

    #[test]
    fn one_place_for_both_moves_nothing() {
        let roots = Roots::new(&[NODE], &[]);
        let only = roots.old();
        let nothing = |_: &Path, _: &Path| panic!("nothing to move");
        assert_eq!(prepare(&only, &only, nothing, |_| panic!("nothing to mark")), Some(Vec::new()));
        assert_eq!(choose(&only, &only).node, only.join("node"));
    }

    #[test]
    fn a_receiver_takes_its_old_key_once() {
        let id = |name: &str| json!({ "name": name, "seed": "1f".repeat(32), "pairToken": "aa" }).to_string();
        let file = "cast/receiver.json";
        let take = |roots: &Roots| {
            let took = take(roots).unwrap().copied;
            (took, std::fs::read_to_string(roots.support().join("own").join(file)).ok())
        };
        let old = id("PearTube Mac TV");
        // The Mac app may have moved its folder before the receiver starts.
        for place in ["Caches", "Support"] {
            let roots = Roots::new(&[], &[]);
            roots.write(&format!("{place}/{file}"), &old);
            // What a launch leaves that ended during the write; longer than the file.
            roots.write("Support/own/cast.tmp/receiver.json", &"{".repeat(999));
            let left = roots.support().join("own/cast.tmp/receiver.json");
            std::fs::set_permissions(left, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert_eq!(take(&roots), (true, Some(old.clone())), "{place}");
            let cast = roots.support().join("own/cast");
            assert_eq!(cast.join("receiver.json").metadata().unwrap().permissions().mode() & 0o777, 0o600);
            assert!(!cast.with_extension("tmp").exists());
            assert_eq!(std::fs::read_to_string(roots.root.join(place).join(file)).unwrap(), old, "only read");
            // From now on the receiver's own file counts.
            let own = id("Bedroom");
            roots.write(&format!("Support/own/{file}"), &own);
            assert_eq!(take(&roots), (false, Some(own)), "{place}");
        }
        let roots = Roots::new(&[], &[]);
        roots.write(&format!("Caches/{file}"), &id("PearTube TV"));
        assert_eq!(take(&roots), (false, None), "the Mac app's own file");
        assert_eq!(take(&Roots::new(&[], &[])), (false, None));
    }

    const OWN: &str = "own/cast/receiver.json";
    const OLD_LOCK: &str = "cast/corestore/CORESTORE";

    fn take(roots: &Roots) -> Result<Taken, NotTaken> {
        take_receiver([&roots.old(), &roots.support()], &roots.support().join("own/cast"), exclude_from_backup)
    }

    fn receiver(seed: &str) -> String {
        json!({ "name": "PearTube Mac TV", "seed": seed.repeat(32), "pairToken": "aa" }).to_string()
    }

    /// Bytes, times and file numbers of the old place, folders included.
    fn stamps(roots: &Roots) -> Vec<String> {
        use std::os::unix::fs::MetadataExt;
        let mut paths = roots.files("Caches");
        paths.extend(["", "cast", "cast/corestore"].map(String::from));
        let stamp = |path: String| {
            let (meta, path) = (roots.old().join(&path).symlink_metadata().ok()?, roots.old().join(&path));
            let times = (meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec());
            Some(format!("{path:?} {} {times:?} {:?}", meta.ino(), std::fs::read(&path).ok()))
        };
        paths.into_iter().filter_map(stamp).collect()
    }

    /// A new key would lock out every paired phone for good, so the receiver must stop before the engine makes one.
    #[test]
    fn an_old_key_that_cannot_be_taken_stops_the_receiver_until_it_can() {
        for state in ["no access", "link to a missing disk", "damaged", "empty", "no seed", "failing write"] {
            let mut roots = Roots::new(&[], &[]);
            let old = roots.old().join(CAST);
            roots.write(&format!("Caches/{CAST}"), &receiver("1f"));
            match state {
                "no access" => roots.block("Caches/cast".into(), 0),
                "link to a missing disk" => {
                    std::fs::rename(roots.old().join("cast"), roots.root.join("disk")).unwrap();
                    symlink("../no disk", roots.old().join("cast")).unwrap();
                }
                "damaged" => std::fs::write(&old, "{\"seed\":").unwrap(),
                "empty" => std::fs::write(&old, "").unwrap(),
                "no seed" => std::fs::write(&old, "{\"name\":\"PearTube Mac TV\"}").unwrap(),
                // A folder is where the copy goes first.
                _ => std::fs::create_dir_all(roots.support().join("own/cast.tmp/receiver.json")).unwrap(),
            }
            let before = stamps(&roots);
            for start in 1..=2 {
                match take(&roots) {
                    Err(NotTaken::Damaged(file)) if ["damaged", "empty", "no seed"].contains(&state) => {
                        assert_eq!(file, old, "{state}")
                    }
                    Err(NotTaken::Failed(why)) if state != "damaged" && state != "empty" && state != "no seed" => {
                        let place = if state == "failing write" { roots.support() } else { roots.old() };
                        assert!(why.contains(&place.display().to_string()), "{state}: {why}")
                    }
                    other => panic!("{state}, start {start}: {other:?}"),
                }
                assert!(!roots.support().join("own/cast").exists(), "{state}: the next start must try again");
            }
            assert_eq!(stamps(&roots), before, "{state}: the old folder is only read");
            match state {
                "no access" => roots.set_access(true),
                "link to a missing disk" => symlink("disk", roots.root.join("no disk")).unwrap(),
                "failing write" => std::fs::remove_dir(roots.support().join("own/cast.tmp/receiver.json")).unwrap(),
                _ => std::fs::write(&old, receiver("1f")).unwrap(),
            }
            assert!(take(&roots).expect(state).copied, "{state}");
            assert_eq!(std::fs::read_to_string(roots.support().join(OWN)).unwrap(), receiver("1f"), "{state}");
        }
    }

    #[test]
    fn a_bad_file_in_one_place_does_not_hide_the_key_in_the_other() {
        for (bad, good) in [("Support", "Caches"), ("Caches", "Support")] {
            for state in ["a folder", "no access", "link to a missing disk", "damaged", "too large"] {
                let mut roots = Roots::new(&[], &[]);
                roots.write(&format!("{good}/{CAST}"), &receiver("1f"));
                let file = roots.root.join(bad).join(CAST);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                match state {
                    "a folder" => std::fs::create_dir(&file).unwrap(),
                    "no access" => {
                        std::fs::write(&file, receiver("2e")).unwrap();
                        roots.block(format!("{bad}/{CAST}"), 0);
                    }
                    "link to a missing disk" => symlink("no disk", &file).unwrap(),
                    "damaged" => std::fs::write(&file, "{").unwrap(),
                    _ => std::fs::write(&file, " ".repeat(1 << 20) + &receiver("2e")).unwrap(),
                }
                let taken = take(&roots).unwrap_or_else(|why| panic!("{state} in {bad}: {why:?}"));
                assert!(taken.copied, "{state} in {bad}");
                assert_eq!(std::fs::read_to_string(roots.support().join(OWN)).unwrap(), receiver("1f"), "{state} in {bad}");
                // The place that is read first is the only one that can be passed over.
                assert_eq!(taken.passed_over.is_some(), bad == "Caches", "{state} in {bad}");
                assert!(file.symlink_metadata().is_ok(), "{state} in {bad}: it stays");
            }
        }
    }

    /// While a key may be there that nobody can read now, the user is not offered a new pairing.
    #[test]
    fn a_key_that_cannot_be_read_counts_more_than_a_damaged_one() {
        for (unreadable, damaged) in [("Support", "Caches"), ("Caches", "Support")] {
            let roots = Roots::new(&[], &[]);
            roots.write(&format!("{damaged}/{CAST}"), "{");
            std::fs::create_dir_all(roots.root.join(unreadable).join(CAST)).unwrap();
            let why = take(&roots).unwrap_err();
            assert!(matches!(&why, NotTaken::Failed(why) if why.contains(unreadable)), "{unreadable}: {why:?}");
            assert!(!roots.support().join("own/cast").exists(), "{unreadable}");
        }
    }

    /// The Mac app of v0.5.1 moves the old key to Application Support. A v0.5.0 receiver that runs after that makes
    /// another one in Caches, and answers with it until the update.
    #[test]
    fn of_two_old_keys_the_last_one_in_use_is_taken() {
        let roots = Roots::new(&[], &[]);
        roots.write(&format!("Support/{CAST}"), &receiver("1f"));
        roots.write(&format!("Caches/{CAST}"), &receiver("2e"));
        assert!(take(&roots).unwrap().copied);
        assert_eq!(std::fs::read_to_string(roots.support().join(OWN)).unwrap(), receiver("2e"));
    }

    #[test]
    fn a_file_in_place_of_the_temporary_folder_does_not_block() {
        for link in [false, true] {
            let roots = Roots::new(&[], &["own/keep"]);
            roots.write(&format!("Caches/{CAST}"), &receiver("1f"));
            let tmp = roots.support().join("own/cast.tmp");
            if link { symlink("nowhere", &tmp).unwrap() } else { std::fs::write(&tmp, "").unwrap() }
            assert!(take(&roots).unwrap().copied, "link: {link}");
            assert!(roots.support().join("own/cast").symlink_metadata().unwrap().is_dir(), "link: {link}");
        }
    }

    /// The old receiver holds this lock as long as it runs, and does not start if another process has it. So does a
    /// Mac app that casts without an account: it uses the same key.
    #[test]
    fn two_apps_never_use_one_receiver_key() {
        for place in ["Caches", "Support"] {
            let roots = Roots::new(&[], &[]);
            roots.write(&format!("{place}/{CAST}"), &receiver("1f"));
            roots.write(&format!("{place}/{OLD_LOCK}"), "");
            let before = stamps(&roots);
            let other_app = || std::fs::File::open(roots.root.join(place).join(OLD_LOCK)).unwrap();
            // Closing is not enough here: a process that another test starts may have the file for a moment.
            let quit = |lock: &std::fs::File| lock.unlock().unwrap();
            let running = other_app();
            running.try_lock().unwrap();
            assert_eq!(take(&roots).err(), Some(NotTaken::InUse), "{place}: first start");
            assert!(!roots.support().join("own").exists(), "{place}: nothing is copied while it runs");
            quit(&running);

            let taken = take(&roots).unwrap();
            assert!(taken.copied, "{place}: it has ended");
            assert!(other_app().try_lock().is_err(), "{place}: the old one must not start beside the new one");
            taken.locks.iter().for_each(quit);

            let running = other_app();
            running.try_lock().unwrap();
            assert_eq!(take(&roots).err(), Some(NotTaken::InUse), "{place}: a later start");
            // Two receivers on one Mac do not work, whatever their keys are. The new one keeps its own.
            roots.write(&format!("Support/{OWN}"), &receiver("2e"));
            assert_eq!(take(&roots).err(), Some(NotTaken::InUse), "{place}: another key");
            quit(&running);
            assert!(!take(&roots).unwrap().copied, "{place}: another key");
            assert_eq!(std::fs::read_to_string(roots.support().join(OWN)).unwrap(), receiver("2e"), "{place}");
            assert_eq!(stamps(&roots), before, "{place}: the old folder is only read");
        }
    }

    /// What is wrong with the old file does not matter to a receiver that has its own.
    #[test]
    fn a_receiver_with_its_own_key_starts_beside_a_damaged_old_one() {
        for old in [receiver("1f"), "{".into(), String::new()] {
            let roots = Roots::new(&[OLD_LOCK], &[]);
            roots.write(&format!("Caches/{CAST}"), &old);
            roots.write(&format!("Support/{OWN}"), &receiver("2e"));
            assert!(!take(&roots).unwrap().copied, "{old}");
            assert_eq!(std::fs::read_to_string(roots.support().join(OWN)).unwrap(), receiver("2e"), "{old}");
        }
    }

    #[test]
    fn an_older_app_that_has_a_store_open_stops_this_launch() {
        // The apps from before the single-instance lock had only trackers/<folder>.
        let stores = ["trackers/default", "node", "cast"].map(|store| format!("{store}/corestore/db/LOCK"));
        for (lock, call) in stores.iter().flat_map(|lock| ["lockf", "flock"].map(|call| (lock, call))) {
            let roots = Roots::new(&[lock, NODE], &[]);
            let before = roots.files("");
            // A process does not see its own locks, so another one holds it, as an older app would.
            let mut app = std::process::Command::new("python3")
                .args(["-c", "import fcntl,sys\nf=open(sys.argv[1],'r+')\ngetattr(fcntl,sys.argv[2])(f,fcntl.LOCK_EX)\nprint(flush=True)\nsys.stdin.read()"])
                .arg(roots.old().join(lock))
                .arg(call)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .expect("run python3");
            io::BufRead::read_line(&mut io::BufReader::new(app.stdout.as_mut().unwrap()), &mut String::new()).unwrap();
            let started = prepare(&roots.old(), &roots.support(), rename, exclude_from_backup);
            let while_open = roots.files("");
            drop(app.stdin.take());
            app.wait().unwrap();
            assert_eq!(started, None, "{lock}, {call}: this launch must not start the engine");
            assert_eq!(while_open, before, "{lock}, {call}: nothing moves");
            roots.launch();
            assert!(roots.support().join(NODE).is_file(), "{lock}: the older app has ended");
        }
    }
}
