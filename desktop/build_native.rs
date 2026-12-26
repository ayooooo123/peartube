//! Resolves the native Rust engine library source for `desktop/build.rs`.
//!
//! Kept dependency-free so `desktop/build.rs` and standalone `rustc --test`
//! runs can exercise the exact same path-resolution and validation rules.

use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

/// The source of the `peartube_native_ffi` dynamic library for an `engine-rust` desktop build.
#[derive(Debug, PartialEq, Eq)]
pub enum NativeSource {
    /// Fetch and verify the pinned release from `native.lock` (after `sync-native.py check --strict`).
    Pinned,
    /// Build and fetch from a local `peartube-native` checkout via `sync-native.py fetch --local`.
    Local(PathBuf),
    /// Link a prebuilt `.dylib` directly (skipping `sync-native.py check --strict` and network fetch).
    Prebuilt(PrebuiltNative),
}

/// Resolved prebuilt desktop dylib, optional sibling `peartube_native.h`, and optional directory to watch.
#[derive(Debug, PartialEq, Eq)]
pub struct PrebuiltNative {
    pub dylib: PathBuf,
    pub header: Option<PathBuf>,
    pub watch_dir: Option<PathBuf>,
}

/// Resolves which native engine source to use from `PEARTUBE_NATIVE_LOCAL` and
/// `PEARTUBE_NATIVE_PREBUILT`. Empty environment values count as unset.
pub fn resolve_native_source(
    local: Option<&OsStr>,
    prebuilt: Option<&OsStr>,
    host: &str,
) -> Result<NativeSource, String> {
    let local = local.filter(|v| !v.is_empty());
    let prebuilt = prebuilt.filter(|v| !v.is_empty());
    match (local, prebuilt) {
        (Some(_), Some(_)) => Err(
            "PEARTUBE_NATIVE_LOCAL and PEARTUBE_NATIVE_PREBUILT cannot both be set".to_string(),
        ),
        (Some(local), None) => Ok(NativeSource::Local(PathBuf::from(local))),
        (None, Some(prebuilt)) => {
            let resolved = resolve_prebuilt_dylib(Path::new(prebuilt), host)?;
            Ok(NativeSource::Prebuilt(resolved))
        }
        (None, None) => Ok(NativeSource::Pinned),
    }
}

/// Resolves `PEARTUBE_NATIVE_PREBUILT` from either a direct `.dylib` file path
/// or a directory containing `libpeartube_native_ffi.dylib` or
/// `peartube_native_ffi-<host>.dylib`.
pub fn resolve_prebuilt_dylib(path: &Path, host: &str) -> Result<PrebuiltNative, String> {
    let meta = fs::metadata(path).map_err(|err| {
        format!(
            "PEARTUBE_NATIVE_PREBUILT path '{}' does not exist or cannot be read: {err}",
            path.display()
        )
    })?;

    let (dylib, watch_dir) = if meta.is_file() {
        validate_dylib_file(path, meta.len())?;
        (path.to_path_buf(), None)
    } else if meta.is_dir() {
        let canonical_name = "libpeartube_native_ffi.dylib";
        let host_name = format!("peartube_native_ffi-{host}.dylib");
        let candidates = [path.join(canonical_name), path.join(&host_name)];
        let found = candidates.into_iter().find_map(|candidate| {
            let candidate_meta = fs::metadata(&candidate).ok()?;
            candidate_meta.is_file().then_some((candidate, candidate_meta.len()))
        });
        let Some((found_path, len)) = found else {
            return Err(format!(
                "PEARTUBE_NATIVE_PREBUILT directory '{}' contains neither '{canonical_name}' nor '{host_name}'",
                path.display()
            ));
        };
        validate_dylib_file(&found_path, len)?;
        (found_path, Some(path.to_path_buf()))
    } else {
        return Err(format!(
            "PEARTUBE_NATIVE_PREBUILT path '{}' is neither a regular file nor a directory",
            path.display()
        ));
    };

    let header = dylib
        .parent()
        .map(|dir| dir.join("peartube_native.h"))
        .filter(|candidate| fs::metadata(candidate).is_ok_and(|m| m.is_file()));

    Ok(PrebuiltNative { dylib, header, watch_dir })
}

fn validate_dylib_file(path: &Path, len: u64) -> Result<(), String> {
    if path.extension().and_then(|ext| ext.to_str()) != Some("dylib") {
        return Err(format!(
            "PEARTUBE_NATIVE_PREBUILT file '{}' must have a .dylib extension",
            path.display()
        ));
    }
    if len == 0 {
        return Err(format!(
            "PEARTUBE_NATIVE_PREBUILT file '{}' is empty",
            path.display()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "peartube-build-native-{label}-{}-{id}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            if self.0.exists() {
                fs::remove_dir_all(&self.0).expect("clean up temp test dir");
            }
        }
    }

    #[test]
    fn defaults_to_pinned_when_both_unset_or_empty() {
        assert_eq!(resolve_native_source(None, None, "darwin-arm64"), Ok(NativeSource::Pinned));
        assert_eq!(
            resolve_native_source(Some(OsStr::new("")), Some(OsStr::new("")), "darwin-arm64"),
            Ok(NativeSource::Pinned)
        );
    }

    #[test]
    fn selects_local_when_only_local_set() {
        assert_eq!(
            resolve_native_source(Some(OsStr::new("/tmp/peartube-native")), None, "darwin-arm64"),
            Ok(NativeSource::Local(PathBuf::from("/tmp/peartube-native")))
        );
    }

    #[test]
    fn rejects_local_and_prebuilt_together() {
        let err = resolve_native_source(
            Some(OsStr::new("/tmp/peartube-native")),
            Some(OsStr::new("/tmp/prebuilt")),
            "darwin-arm64",
        )
        .expect_err("setting both local and prebuilt must fail");
        assert!(err.contains("PEARTUBE_NATIVE_LOCAL"), "unexpected error: {err}");
        assert!(err.contains("PEARTUBE_NATIVE_PREBUILT"), "unexpected error: {err}");
    }

    #[test]
    fn resolves_direct_dylib_file_with_and_without_sibling_header() {
        let tmp = TempDir::new("direct-file");
        let dylib = tmp.path().join("peartube_native_ffi-darwin-arm64.dylib");
        fs::write(&dylib, b"fake-macho-dylib").expect("write fake dylib");

        let resolved = resolve_native_source(None, Some(dylib.as_os_str()), "darwin-arm64")
            .expect("direct dylib path without header must succeed");
        assert_eq!(
            resolved,
            NativeSource::Prebuilt(PrebuiltNative {
                dylib: dylib.clone(),
                header: None,
                watch_dir: None,
            })
        );

        let header = tmp.path().join("peartube_native.h");
        fs::write(&header, b"#define PT_ABI_VERSION 2u\n").expect("write sibling header");

        let resolved_with_header =
            resolve_native_source(None, Some(dylib.as_os_str()), "darwin-arm64")
                .expect("direct dylib path with sibling header must succeed");
        assert_eq!(
            resolved_with_header,
            NativeSource::Prebuilt(PrebuiltNative {
                dylib,
                header: Some(header),
                watch_dir: None,
            })
        );
    }

    #[test]
    fn resolves_directory_with_host_asset_and_sibling_header() {
        let tmp = TempDir::new("dir-host");
        let dylib = tmp.path().join("peartube_native_ffi-darwin-arm64.dylib");
        let header = tmp.path().join("peartube_native.h");
        fs::write(&dylib, b"fake-macho-dylib").expect("write host dylib");
        fs::write(&header, b"#define PT_ABI_VERSION 2u\n").expect("write header");

        let resolved = resolve_native_source(None, Some(tmp.path().as_os_str()), "darwin-arm64")
            .expect("directory with host dylib must succeed");
        assert_eq!(
            resolved,
            NativeSource::Prebuilt(PrebuiltNative {
                dylib,
                header: Some(header),
                watch_dir: Some(tmp.path().to_path_buf()),
            })
        );
    }

    #[test]
    fn resolves_directory_preferring_canonical_dylib_name() {
        let tmp = TempDir::new("dir-canonical");
        let canonical = tmp.path().join("libpeartube_native_ffi.dylib");
        let host = tmp.path().join("peartube_native_ffi-darwin-arm64.dylib");
        fs::write(&canonical, b"canonical-dylib").expect("write canonical dylib");
        fs::write(&host, b"host-dylib").expect("write host dylib");

        let resolved = resolve_native_source(None, Some(tmp.path().as_os_str()), "darwin-arm64")
            .expect("directory with canonical dylib must succeed");
        assert_eq!(
            resolved,
            NativeSource::Prebuilt(PrebuiltNative {
                dylib: canonical,
                header: None,
                watch_dir: Some(tmp.path().to_path_buf()),
            })
        );
    }

    #[test]
    fn rejects_missing_path() {
        let tmp = TempDir::new("missing");
        let missing = tmp.path().join("does-not-exist.dylib");
        let err = resolve_native_source(None, Some(missing.as_os_str()), "darwin-arm64")
            .expect_err("missing path must fail");
        assert!(err.contains("does not exist"), "unexpected error: {err}");
    }

    #[test]
    fn rejects_directory_without_matching_dylib() {
        let tmp = TempDir::new("empty-dir");
        fs::write(tmp.path().join("peartube_native.h"), b"header").expect("write header");
        let err = resolve_native_source(None, Some(tmp.path().as_os_str()), "darwin-arm64")
            .expect_err("directory lacking dylib must fail");
        assert!(err.contains("libpeartube_native_ffi.dylib"), "unexpected error: {err}");
        assert!(err.contains("peartube_native_ffi-darwin-arm64.dylib"), "unexpected error: {err}");
    }

    #[test]
    fn rejects_non_dylib_file_and_empty_dylib() {
        let tmp = TempDir::new("invalid-file");
        let header = tmp.path().join("peartube_native.h");
        fs::write(&header, b"header").expect("write header");
        let err = resolve_native_source(None, Some(header.as_os_str()), "darwin-arm64")
            .expect_err("non-dylib file must fail");
        assert!(err.contains(".dylib"), "unexpected error: {err}");

        let empty = tmp.path().join("libpeartube_native_ffi.dylib");
        fs::write(&empty, b"").expect("write empty dylib");
        let err = resolve_native_source(None, Some(empty.as_os_str()), "darwin-arm64")
            .expect_err("empty dylib file must fail");
        assert!(err.contains("empty"), "unexpected error: {err}");
    }
}
