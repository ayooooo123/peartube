//! One question before the engine starts on data that another Mac used last.
//!
//! Two Macs that write with one copied store split the user's channel for good, and no engine can see the other one.
//! So a small file beside the store names the Mac that used it last: a hash of this Mac's hardware ID with a random
//! salt. It stays on this Mac: no log line shows it, and it is kept out of backups like the store.
use std::io::{self, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::engine_folders::exclude_from_backup;

const FILE: &str = "last-mac.json";
const ASK: &str = "--ask-which-mac";
/// What the process that asks ends with if the user goes on. Everything else means Quit, also a crash or a kill.
const GO_ON: i32 = 10;

#[derive(Serialize, Deserialize)]
struct LastMac {
    salt: String,
    mac: String,
}

impl LastMac {
    fn new(id: &[u8; 16], salt: String) -> Self {
        let mac = Sha256::new().chain_update(&salt).chain_update(id).finalize();
        Self { salt, mac: format!("{mac:x}") }
    }
}

/// Why the user is asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Doubt {
    OtherMac,
    /// The file is there, but it is damaged or cannot be read. An answer replaces it, so nobody is locked out.
    Unknown,
}

impl Doubt {
    fn body(self) -> &'static str {
        match self {
            Self::OtherMac => {
                "This PearTube data may have come from another Mac. \
                 Using it on two Macs can permanently break your channel."
            }
            Self::Unknown => {
                "PearTube can't tell which Mac last used this data. \
                 Using it on two Macs can permanently break your channel."
            }
        }
    }
}

/// Whether the engine may start on the data in `dir`. `ask` returns whether the user goes on; until then nothing is
/// written. A failed write does not stop the start, and the next launch asks again.
pub(crate) fn may_start(
    dir: &Path,
    id: io::Result<[u8; 16]>,
    ask: impl FnOnce(Doubt) -> bool,
    log: impl Fn(&str),
) -> bool {
    let id = match id {
        Ok(id) => id,
        Err(err) => {
            log(&format!("PearTube: this Mac's ID cannot be read, so its data was not checked: {err}"));
            return true;
        }
    };
    let file = dir.join(FILE);
    let doubt = match std::fs::read(&file) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(_) => Some(Doubt::Unknown),
        Ok(bytes) => match serde_json::from_slice::<LastMac>(&bytes) {
            Ok(last) if LastMac::new(&id, last.salt.clone()).mac == last.mac => return true,
            Ok(_) => Some(Doubt::OtherMac),
            Err(_) => Some(Doubt::Unknown),
        },
    };
    if doubt.is_some_and(|doubt| !ask(doubt)) {
        return false;
    }
    if let Err(err) = save(&file, &id) {
        log(&format!("PearTube: {FILE} was not written: {err}"));
    }
    true
}

fn save(file: &Path, id: &[u8; 16]) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut salt = [0u8; 16];
    // SAFETY: the buffer is valid for its length, which is below the limit of 256.
    if unsafe { libc::getentropy(salt.as_mut_ptr().cast(), salt.len()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let text = serde_json::to_vec(&LastMac::new(id, format!("{:032x}", u128::from_ne_bytes(salt))))?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = file.with_extension("json.tmp");
    // One that a kill left behind would keep its own mode.
    let _ = std::fs::remove_file(&tmp);
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    out.write_all(&text)?;
    out.sync_all()?;
    // A backup without the mark holds only a hash, so the file is still worth having.
    let _ = exclude_from_backup(&tmp);
    std::fs::rename(&tmp, file)
}

/// The hardware ID that macOS also shows as `IOPlatformUUID`.
pub(crate) fn this_mac() -> io::Result<[u8; 16]> {
    let mut id = [0u8; 16];
    let wait = libc::timespec { tv_sec: 5, tv_nsec: 0 };
    // SAFETY: the function writes 16 bytes, and only reads `wait`.
    if unsafe { libc::gethostuuid(id.as_mut_ptr(), &wait) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(id)
}

/// Asks in a process of its own: an alert here would create the app object before GPUI makes its own kind.
pub(crate) fn ask(doubt: Doubt) -> bool {
    let answer = std::env::current_exe()
        .and_then(|exe| std::process::Command::new(exe).args([ASK, doubt.body()]).status());
    match answer {
        Ok(status) => status.code() == Some(GO_ON),
        Err(err) => {
            eprintln!("PearTube: cannot ask about the other Mac: {err}");
            false
        }
    }
}

/// Both apps call this first. In the process that `ask` starts, it shows the question and ends the process.
pub fn answer_if_asked() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(ASK) {
        return;
    }
    unsafe extern "C" {
        fn pt_ask_which_mac(title: *const libc::c_char, body: *const libc::c_char) -> libc::c_int;
    }
    let body = std::ffi::CString::new(args.next().unwrap_or_default()).unwrap_or_default();
    // SAFETY: both strings end with a NUL and live through the call, which is on the main thread.
    let go_on = unsafe { pt_ask_which_mac(c"Is PearTube still used on another Mac?".as_ptr(), body.as_ptr()) } == 1;
    std::process::exit(if go_on { GO_ON } else { 0 });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    const HERE: [u8; 16] = [1; 16];
    const THERE: [u8; 16] = [2; 16];

    struct Data(PathBuf);

    impl Data {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("peartube-mac-guard-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn file(&self) -> PathBuf {
            self.0.join(FILE)
        }
        /// One launch: whether the engine may start, what was asked, and the log.
        fn launch(&self, id: io::Result<[u8; 16]>, go_on: bool) -> (bool, Option<Doubt>, Vec<String>) {
            let (asked, log) = (RefCell::new(None), RefCell::new(Vec::new()));
            let before = std::fs::read(self.file()).ok();
            let ask = |doubt| {
                assert_eq!(std::fs::read(self.file()).ok(), before, "nothing is written before the answer");
                *asked.borrow_mut() = Some(doubt);
                go_on
            };
            let started = may_start(&self.0, id, ask, |line| log.borrow_mut().push(line.to_string()));
            (started, asked.into_inner(), log.into_inner())
        }
    }

    impl Drop for Data {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_same_mac_is_never_asked() {
        let data = Data::new("same");
        assert_eq!(data.launch(Ok(HERE), false), (true, None, vec![]), "the first launch");
        let first = std::fs::read(data.file()).unwrap();
        assert_eq!(data.launch(Ok(HERE), false), (true, None, vec![]), "the second launch");
        assert_eq!(std::fs::read(data.file()).unwrap(), first, "written once");
    }

    #[test]
    fn the_file_is_private_salted_and_not_in_backups() {
        let (one, two) = (Data::new("private-1"), Data::new("private-2"));
        for data in [&one, &two] {
            // As a kill in the middle of the write leaves it.
            std::fs::write(data.file().with_extension("json.tmp"), "{").unwrap();
            data.launch(Ok(HERE), false);
            assert_eq!(std::fs::metadata(data.file()).unwrap().permissions().mode() & 0o777, 0o600);
            let marks = std::process::Command::new("/usr/bin/xattr").arg(data.file()).output().unwrap().stdout;
            assert!(String::from_utf8(marks).unwrap().contains("com_apple_backup_excludeItem"));
            assert_eq!(std::fs::read_dir(&data.0).unwrap().count(), 1, "no temporary file stays");
        }
        assert_ne!(std::fs::read(one.file()).unwrap(), std::fs::read(two.file()).unwrap(), "one Mac, two salts");
    }

    #[test]
    fn another_mac_is_asked_until_it_goes_on() {
        let data = Data::new("other");
        data.launch(Ok(THERE), false);
        for _ in 0..2 {
            assert_eq!(data.launch(Ok(HERE), false), (false, Some(Doubt::OtherMac), vec![]), "Quit");
        }
        assert_eq!(data.launch(Ok(HERE), true), (true, Some(Doubt::OtherMac), vec![]));
        assert_eq!(data.launch(Ok(HERE), false), (true, None, vec![]), "the answer is kept");
        assert_eq!(data.launch(Ok(THERE), false).1, Some(Doubt::OtherMac), "the first Mac is asked now");
    }

    #[test]
    fn a_file_that_says_nothing_asks_and_an_answer_replaces_it() {
        let data = Data::new("damaged");
        for (text, mode) in [("", 0o600), ("{\"salt\": \"", 0o600), ("{}", 0o600), ("{}", 0)] {
            std::fs::write(data.file(), text).unwrap();
            std::fs::set_permissions(data.file(), std::fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(data.launch(Ok(HERE), false), (false, Some(Doubt::Unknown), vec![]), "{text:?} {mode:o}");
            assert_eq!(data.launch(Ok(HERE), true), (true, Some(Doubt::Unknown), vec![]), "{text:?} {mode:o}");
            assert_eq!(data.launch(Ok(HERE), false), (true, None, vec![]), "{text:?} {mode:o}");
        }
    }

    #[test]
    fn a_mac_without_an_id_starts_and_the_log_says_so() {
        let data = Data::new("no-id");
        for known in [false, true] {
            if known {
                data.launch(Ok(THERE), false);
            }
            let before = std::fs::read(data.file()).ok();
            let (started, asked, log) = data.launch(Err(io::Error::other("no ID")), false);
            assert_eq!((started, asked, log.len()), (true, None, 1));
            assert_eq!(std::fs::read(data.file()).ok(), before);
        }
    }

    #[test]
    fn a_failed_write_starts_and_asks_again() {
        let data = Data::new("read-only");
        data.launch(Ok(THERE), false);
        std::fs::set_permissions(&data.0, std::fs::Permissions::from_mode(0o500)).unwrap();
        for _ in 0..2 {
            let (started, asked, log) = data.launch(Ok(HERE), true);
            assert_eq!((started, asked, log.len()), (true, Some(Doubt::OtherMac), 1));
        }
    }
}
