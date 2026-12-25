//! Test help for the JSON files of the apps: a temp folder, and one check of every way that a file can fail to load.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);

pub struct TestDir(pub PathBuf);

impl TestDir {
    pub fn new() -> Self {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("peartube-files-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp folder");
        TestDir(dir)
    }

    pub fn with(name: &str, bytes: &[u8]) -> Self {
        let dir = Self::new();
        fs::write(dir.0.join(name), bytes).expect("write file");
        dir
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn is_json(path: &Path) -> bool {
    fs::read(path).is_ok_and(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).is_ok())
}

/// `load_then_save` starts the app's store on a folder and saves it, as the first change after a start does.
pub fn check_failed_loads(name: &str, good: &[u8], load_then_save: impl Fn(&Path)) {
    let mut wrong = Vec::new();

    let missing = TestDir::new();
    load_then_save(&missing.0);
    if !is_json(&missing.0.join(name)) {
        wrong.push("missing: nothing was saved");
    }

    for (kept, saved, bytes) in [
        ("empty: the file was written over", "empty: nothing was saved after it", &b""[..]),
        ("cut: the file was written over", "cut: nothing was saved after it", &good[..good.len() / 2]),
        ("wrong type: the file was written over", "wrong type: nothing was saved after it", &b"\"text\""[..]),
    ] {
        let dir = TestDir::with(name, bytes);
        load_then_save(&dir.0);
        let mut files = fs::read_dir(&dir.0).expect("list").flatten();
        if !files.any(|file| fs::read(file.path()).is_ok_and(|b| b == bytes)) {
            wrong.push(kept);
        }
        let file = dir.0.join(name);
        if !is_json(&file) || fs::read(&file).is_ok_and(|b| b == bytes) {
            wrong.push(saved);
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = TestDir::with(name, good);
        let file = dir.0.join(name);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).expect("close file");
        load_then_save(&dir.0);
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("open file");
        if fs::read(&file).expect("read") != good {
            wrong.push("unreadable: the file was written over");
        }
    }

    assert!(wrong.is_empty(), "{name}: {wrong:?}");
}
