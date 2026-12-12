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
//! linked with bare-link into target/bare-addons/<host> as frameworks, and the
//! bundle loads them by name. A Rust-engine build skips all of that and stages
//! the dylib in target/native/<host> for desktop/bundle.sh.
//!
//! The binary finds what it needs through its rpaths: in place for `cargo run`,
//! and in Contents/Frameworks once desktop/bundle.sh has built PearTube.app.
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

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

    if env::var_os("CARGO_FEATURE_ENGINE_RUST_STATIC").is_some() {
        // Static linking: peartube-native-ffi is linked as an rlib directly into the binary.
        return;
    }
    if env::var_os("CARGO_FEATURE_ENGINE_RUST").is_some() {
        rust_engine(&manifest, root, &out, host);
        return;
    }
    bare_worklet(&manifest, root, &out, host);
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

/// The Rust engine: sync-native.py's pinned library, linked by the C ABI.
fn rust_engine(manifest: &Path, root: &Path, out: &Path, host: &str) {
    for path in ["native.lock", "sync-native.py"] {
        println!("cargo:rerun-if-changed={}", root.join(path).display());
    }
    println!("cargo:rerun-if-env-changed=PEARTUBE_NATIVE_LOCAL");
    if host != "darwin-arm64" {
        panic!("the pinned Rust engine ships for darwin-arm64 only, not {host}");
    }
    let native = out.join("native");
    let local = env::var_os("PEARTUBE_NATIVE_LOCAL");
    // A local checkout is unpinned on purpose: it cannot drift from itself.
    if local.is_none() {
        run(Command::new("python3").arg(root.join("sync-native.py")).arg("check").arg("--strict").current_dir(root));
    }
    let mut fetch = Command::new("python3");
    fetch.arg(root.join("sync-native.py")).arg("fetch");
    if let Some(local) = &local {
        fetch.arg("--local").arg(local);
    }
    run(fetch.arg(host).arg("header").arg(&native).current_dir(root));

    // The library's install name is @rpath/libpeartube_native_ffi.dylib; the
    // fetched asset carries the release's name, so give it the name it asks for.
    let lib = native.join("libpeartube_native_ffi.dylib");
    if let Ok(entries) = fs::read_dir(&native) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path != lib && path.extension().is_some_and(|ext| ext == "dylib") {
                fs::rename(&path, &lib).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
            }
        }
    }
    assert!(lib.is_file(), "sync-native.py fetch left no dylib in {}", native.display());

    // desktop/bundle.sh copies the library the build linked, local or pinned.
    let stage = manifest.join("target/native").join(host);
    fs::create_dir_all(&stage).unwrap();
    fs::copy(&lib, stage.join("libpeartube_native_ffi.dylib")).unwrap();

    println!("cargo:rustc-link-search=native={}", native.display());
    println!("cargo:rustc-link-lib=dylib=peartube_native_ffi");
    // In place for `cargo run`, and in Contents/Frameworks once bundled.
    for rpath in [native.display().to_string(), "@executable_path/../Frameworks".into()] {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{rpath}");
    }
}

/// The JS engine: worklet/worker.js packed with bare-pack and run by bare-kit-rust.
fn bare_worklet(manifest: &Path, root: &Path, out: &Path, host: &str) {
    let worklet = root.join("worklet");
    for path in ["worker.js", "hrpc-server.js", "helpers.js", "addons.js", "build.mjs", "pack.cjs", "imports.json", "crypto", "vendor/bare-kit/rust-darwin"] {
        println!("cargo:rerun-if-changed={}", worklet.join(path).display());
    }
    for path in ["src", "spec", "patches", "package.json", "package-lock.json"] {
        println!("cargo:rerun-if-changed={}", root.join(path).display());
    }

    // Pack and link one entry graph with identical builtin overrides.
    let bundle = out.join("worker.bundle");
    let addons = manifest.join("target/bare-addons").join(host);
    run(Command::new("node")
        .arg(worklet.join("build.mjs"))
        .arg(host)
        .arg(&bundle)
        .arg(&addons)
        .current_dir(root));

    // HRPC can resolve a different bare-rpc than the app root. The embedded
    // worklet has no wire negotiation, so query its public constants at build time.
    println!("cargo:rerun-if-env-changed=PEARTUBE_WORKLET_ROOT");
    if let Some(dir) = env::var_os("PEARTUBE_WORKLET_ROOT").filter(|v| !v.is_empty()) {
        let resolved = root.join(dir);
        for file in ["package.json", "package-lock.json"] {
            println!("cargo:rerun-if-changed={}", resolved.join(file).display());
        }
    }
    run(Command::new("node")
        .arg("-e")
        .arg(r#"
            const { createRequire } = require('node:module')
            const entry = require('node:path').resolve(process.env.PEARTUBE_WORKLET_ROOT || '.', 'spec/ipc-hrpc/index.js')
            const runtime = createRequire(createRequire(entry).resolve('hrpc/runtime'))
            const constants = runtime.resolve('bare-rpc/constants')
            console.log('cargo:rerun-if-changed=' + constants)
            console.log('cargo:rustc-env=WORKLET_RPC_CANCEL=' + (runtime(constants).type.CANCEL === 4))
        "#)
        .current_dir(root));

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
    // Native addons still load from target/bare-addons/<host> or Contents/Frameworks.
    for rpath in [addons.display().to_string(), "@executable_path/../Frameworks".into()] {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{rpath}");
    }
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
