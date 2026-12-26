//! Prepares the P2P engine this build runs.
//!
//! Default: packs worklet/worker.js for this Mac and links bare-kit, which
//! runs it. Needs `npm ci` at the repo root and `sh worklet/bare-kit.sh darwin`
//! once. The Android app (android/) packs the same worker with android/worklet.mjs.
//!
//! With `--features engine-rust`: fetches the pinned peartube-native library
//! with sync-native.py, checks the app's engine contract against it, and links
//! it. The Rust engine is prebuilt (its 13 sibling crates cannot be built from
//! a git dependency), so nothing here compiles Rust.
//!
//! bare-kit only loads linked addons, so the worker's native addons are
//! linked with bare-link into target/bare-addons/worker/<host> as frameworks,
//! and the bundle loads them by name. A Rust-engine build skips all of that and
//! stages the dylib in target/native/<host> for desktop/bundle.sh.
//!
//! With `--features updater`, in either engine: packs worklet/updater.js, the Pear
//! OTA updater, beside the engine and links its addons the same way, into
//! target/bare-addons/worker+updater/<host> (updater/<host> with the Rust
//! engine): each set of worklets has its own frameworks. bundle.sh turns it on for
//! builds with an upgrade link (`PEARTUBE_UPGRADE_LINK`), which this checks names
//! a drive.
//!
//! The binary finds what it needs through its rpaths: in place for `cargo run`,
//! and in Contents/Frameworks once desktop/bundle.sh has built PearTube.app.
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

mod build_native;

fn main() {
    println!("cargo:rerun-if-env-changed=PEARTUBE_DESKTOP_DIR");
    let manifest = env::var_os("PEARTUBE_DESKTOP_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()));
    let root = manifest.parent().unwrap();
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());

    let host = match (env::var("CARGO_CFG_TARGET_OS").unwrap().as_str(), env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str()) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        target => panic!("PearTube's desktop app builds for macOS only, not {target:?}"),
    };

    build_macos_auth(&manifest, &out);
    build_ipc_codegen(root);
    app_metadata(root);

    let engine_js = env::var_os("CARGO_FEATURE_ENGINE_RUST").is_none();
    let updater = env::var_os("CARGO_FEATURE_UPDATER").is_some();
    if updater {
        check_upgrade_link(root);
    }
    // Static linking (engine-rust-static) links peartube-native-ffi as an rlib directly into the binary.
    let rust_dylib = !engine_js && env::var_os("CARGO_FEATURE_ENGINE_RUST_STATIC").is_none();
    if rust_dylib {
        rust_engine(&manifest, root, &out, host);
    }
    let worklets: Vec<&str> = [("worker", engine_js), ("updater", updater)]
        .into_iter()
        .filter_map(|(name, on)| on.then_some(name))
        .collect();
    if !worklets.is_empty() {
        bare_worklet(&manifest, root, &out, host, &worklets);
    }
    if rust_dylib || !worklets.is_empty() {
        // Bundled, the engine's libraries and the addons load from Contents/Frameworks.
        println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
    }
}

/// The app's version and name are package.json's: `PEARTUBE_VERSION` and `PEARTUBE_PRODUCT_NAME`.
fn app_metadata(root: &Path) {
    let path = root.join("package.json");
    println!("cargo:rerun-if-changed={}", path.display());
    let text = fs::read_to_string(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    let pkg: serde_json::Value =
        serde_json::from_str(&text).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    for (key, var) in [("version", "PEARTUBE_VERSION"), ("productName", "PEARTUBE_PRODUCT_NAME")] {
        let value = pkg[key].as_str().unwrap_or_else(|| panic!("{} has no {key}", path.display()));
        println!("cargo:rustc-env={var}={value}");
    }
}

/// The link an updater build follows, `PEARTUBE_UPGRADE_LINK`, must name a drive:
/// pear-runtime-updater follows nothing else. Without one the app has no updater.
fn check_upgrade_link(root: &Path) {
    println!("cargo:rerun-if-env-changed=PEARTUBE_UPGRADE_LINK");
    if env::var_os("PEARTUBE_UPGRADE_LINK").is_none_or(|link| link.is_empty()) {
        return;
    }
    println!("cargo:rerun-if-changed={}", root.join("desktop/check-upgrade-link.mjs").display());
    // The child inherits the link and prints nothing; neither it nor a path reaches the log.
    let status = Command::new("node")
        .arg(root.join("desktop/check-upgrade-link.mjs"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    match status {
        Ok(status) if status.success() => {}
        Ok(_) => panic!("PEARTUBE_UPGRADE_LINK names no Pear drive"),
        Err(err) => panic!("could not run node to check PEARTUBE_UPGRADE_LINK: {}", err.kind()),
    }
}

/// Generates Rust codecs and HRPC client/server bindings from `spec/ipc-*`.
fn build_ipc_codegen(root: &Path) {
    hyperschema::build(
        root.join("spec/ipc-schema/schema.json"),
        "peartube_ipc_schema.rs",
        &hyperschema::Options::new(),
    )
    .expect("compile PearTube IPC schema");
    hrpc::build(
        root.join("spec/ipc-hrpc/hrpc.json"),
        "peartube_ipc_hrpc.rs",
        "super::ipc_schema",
    )
    .expect("compile PearTube IPC HRPC");
}

/// Compiles the tiny LocalAuthentication.framework shim so Touch ID / macOS login password prompts
/// work reliably even on ad-hoc signed desktop bundles.
fn build_macos_auth(manifest: &Path, out: &Path) {
    let src = manifest.join("src/macos_auth.m");
    println!("cargo:rerun-if-changed={}", src.display());
    let obj = out.join("macos_auth.o");
    let lib = out.join("libpt_macos_auth.a");
    run(Command::new("clang")
        .args(["-fobjc-arc", "-O2", "-mmacosx-version-min=13.0", "-c"])
        .arg(&src)
        .arg("-o")
        .arg(&obj));
    run(Command::new("ar").args(["rcs"]).arg(&lib).arg(&obj));
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=pt_macos_auth");
    println!("cargo:rustc-link-lib=framework=LocalAuthentication");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=AppKit");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");
    println!("cargo:rustc-link-lib=framework=ImageIO");
    println!("cargo:rustc-link-lib=framework=QuartzCore");
}

/// The Rust engine: sync-native.py's pinned library, a local checkout, or a prebuilt dylib,
/// linked by the C ABI.
fn rust_engine(manifest: &Path, root: &Path, out: &Path, host: &str) {
    for path in ["native.lock", "sync-native.py"] {
        println!("cargo:rerun-if-changed={}", root.join(path).display());
    }
    println!("cargo:rerun-if-env-changed=PEARTUBE_NATIVE_LOCAL");
    println!("cargo:rerun-if-env-changed=PEARTUBE_NATIVE_PREBUILT");
    let local = env::var_os("PEARTUBE_NATIVE_LOCAL");
    let prebuilt = env::var_os("PEARTUBE_NATIVE_PREBUILT");
    let source = build_native::resolve_native_source(local.as_deref(), prebuilt.as_deref(), host)
        .unwrap_or_else(|err| panic!("{err}"));

    let native = out.join("native");
    let lib = native.join("libpeartube_native_ffi.dylib");

    match source {
        build_native::NativeSource::Prebuilt(prebuilt) => {
            // An explicit prebuilt override skips `sync-native.py check --strict` and network fetch,
            // matching Android's NativeEngine.kt `--native-prebuilt` contract. Desktop declares the
            // C ABI in `src/worker.rs` directly, so a sibling `peartube_native.h` is watched and
            // copied when present but not required.
            if let Some(dir) = &prebuilt.watch_dir {
                println!("cargo:rerun-if-changed={}", dir.display());
            }
            println!("cargo:rerun-if-changed={}", prebuilt.dylib.display());
            fs::create_dir_all(&native).unwrap();
            copy_if_distinct(&prebuilt.dylib, &lib);
            if let Some(header) = &prebuilt.header {
                println!("cargo:rerun-if-changed={}", header.display());
                copy_if_distinct(header, &native.join("peartube_native.h"));
            }
        }
        build_native::NativeSource::Pinned | build_native::NativeSource::Local(_) => {
            if host != "darwin-arm64" {
                panic!("the pinned Rust engine ships for darwin-arm64 only, not {host}");
            }
            // A local checkout is unpinned on purpose: it cannot drift from itself.
            if matches!(source, build_native::NativeSource::Pinned) {
                run(Command::new("python3")
                    .arg(root.join("sync-native.py"))
                    .arg("check")
                    .arg("--strict")
                    .current_dir(root));
            }
            let mut fetch = Command::new("python3");
            fetch.arg(root.join("sync-native.py")).arg("fetch");
            if let build_native::NativeSource::Local(local_dir) = &source {
                fetch.arg("--local").arg(local_dir);
            }
            run(fetch.arg(host).arg("header").arg(&native).current_dir(root));

            // The library's install name is @rpath/libpeartube_native_ffi.dylib; the
            // fetched asset carries the release's name, so give it the name it asks for.
            if let Ok(entries) = fs::read_dir(&native) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path != lib && path.extension().is_some_and(|ext| ext == "dylib") {
                        fs::rename(&path, &lib).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
                    }
                }
            }
            assert!(lib.is_file(), "sync-native.py fetch left no dylib in {}", native.display());
        }
    }

    // desktop/bundle.sh copies the library the build linked (pinned, local checkout, or prebuilt).
    let stage = manifest.join("target/native").join(host);
    fs::create_dir_all(&stage).unwrap();
    copy_if_distinct(&lib, &stage.join("libpeartube_native_ffi.dylib"));

    println!("cargo:rustc-link-search=native={}", native.display());
    println!("cargo:rustc-link-lib=dylib=peartube_native_ffi");
    // In place for `cargo run`.
    println!("cargo:rustc-link-arg=-Wl,-rpath,{}", native.display());
}

fn copy_if_distinct(src: &Path, dst: &Path) {
    let same = match (fs::canonicalize(src), fs::canonicalize(dst)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if same {
        return;
    }
    if dst.exists() {
        fs::remove_file(dst).unwrap_or_else(|err| panic!("remove {}: {err}", dst.display()));
    }
    fs::copy(src, dst)
        .unwrap_or_else(|err| panic!("copy {} -> {}: {err}", src.display(), dst.display()));
}

/// The worklets bare-kit-rust runs, packed with bare-pack into `<name>.bundle`: the JS engine,
/// worklet/worker.js, and the updater, worklet/updater.js.
fn bare_worklet(manifest: &Path, root: &Path, out: &Path, host: &str, names: &[&str]) {
    let worklet = root.join("worklet");
    for path in ["worker.js", "hrpc-server.js", "helpers.js", "addons.js", "updater.js", "updater-core.js", "build.mjs", "pack.cjs", "imports.json", "crypto", "vendor/bare-kit/rust-darwin"] {
        println!("cargo:rerun-if-changed={}", worklet.join(path).display());
    }
    for path in ["src", "spec", "patches", "package.json", "package-lock.json"] {
        println!("cargo:rerun-if-changed={}", root.join(path).display());
    }

    // Pack every entry and link all of their addons with identical builtin overrides. A build
    // with other worklets links other frameworks, so each set has a folder of its own.
    let addons = manifest.join("target/bare-addons").join(names.join("+")).join(host);
    let mut build = Command::new("node");
    build.arg(worklet.join("build.mjs")).arg(host).arg(out.join(format!("{}.bundle", names[0])));
    build.arg(&addons).arg(worklet.join("imports.json"));
    for name in &names[1..] {
        build.arg(out.join(format!("{name}.bundle")));
    }
    run(build.current_dir(root));

    let kit = worklet.join("vendor/bare-kit/rust-darwin/libbare_kit.a");
    if !kit.is_file() {
        panic!("bare-kit is not built for macOS: run `sh worklet/bare-kit.sh darwin`");
    }
    // bare-kit-rust links libbare_kit.a statically via BARE_KIT_DIR (.cargo/config.toml),
    // and native addon frameworks resolve Bare/libuv/js/napi symbols dynamically from the
    // host executable. Under release LTO + dead_strip + strip, ld64 strips unreferenced
    // archive symbols unless explicitly exported.
    let exports = out.join("bare_kit_exports.txt");
    write_bare_kit_exports(&kit, &exports);
    println!("cargo:rustc-link-arg=-Wl,-exported_symbols_list,{}", exports.display());
    // Native addons load in place for `cargo run`.
    println!("cargo:rustc-link-arg=-Wl,-rpath,{}", addons.display());
}

fn write_bare_kit_exports(kit: &Path, dest: &Path) {
    let out = Command::new("nm")
        .args(["-gU"])
        .arg(kit)
        .output()
        .unwrap_or_else(|err| panic!("nm -gU {}: {err}", kit.display()));
    assert!(out.status.success(), "nm -gU {} failed: {}", kit.display(), out.status);
    let stdout = String::from_utf8(out.stdout).unwrap();
    let mut syms: Vec<&str> = stdout
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let _addr = parts.next()?;
            let kind = parts.next()?;
            let name = parts.next()?;
            matches!(kind, "T" | "D" | "S").then_some(name)
        })
        .collect();
    assert!(!syms.is_empty(), "no global symbols found in {}", kit.display());
    syms.sort_unstable();
    syms.dedup();
    let mut list = String::from("_main\n");
    for sym in syms {
        list.push_str(sym);
        list.push('\n');
    }
    fs::write(dest, list).unwrap_or_else(|err| panic!("write {}: {err}", dest.display()));
}

fn run(command: &mut Command) {
    let status = command.status().unwrap_or_else(|err| panic!("{command:?}: {err}"));
    assert!(status.success(), "{command:?} failed: {status}");
}
