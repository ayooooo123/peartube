#!/usr/bin/env python3
"""Generate an overlay Cargo manifest for statically linking peartube-native-ffi
into Android's single libpeartube.so under one Fat LTO pass.

Keeps android/native/Cargo.toml free of sibling relative paths (so JS-engine builds
and standalone checks never require a peartube-native-stack checkout).
"""

import argparse
import pathlib
import re
import shutil

HOT_ENGINE_CRATES = (
    "sha2",
    "blake2b_simd",
    "poly1305",
    "curve25519-dalek",
    "ed25519-dalek",
    "hypercore-rs",
    "chacha20",
    "chacha20poly1305",
)


def toml_escape(path: pathlib.Path) -> str:
    return str(path.resolve()).replace("\\", "\\\\").replace('"', '\\"')


def find_native_dir(stack: pathlib.Path, native_override: pathlib.Path | None) -> pathlib.Path:
    if native_override is not None:
        if (native_override / "ffi" / "Cargo.toml").is_file():
            return native_override.resolve()
        raise SystemExit(
            f"static-manifest: could not find ffi/Cargo.toml under {native_override}"
        )
    for name in ("peartube-native", "peartube-native-parity"):
        cand = stack / name
        if (cand / "ffi" / "Cargo.toml").is_file():
            return cand.resolve()
    if (stack / "ffi" / "Cargo.toml").is_file():
        return stack.resolve()
    raise SystemExit(
        f"static-manifest: could not find peartube-native/ffi/Cargo.toml under {stack}"
    )


def generate(
    android_native: pathlib.Path,
    stack: pathlib.Path,
    out_dir: pathlib.Path,
    native_override: pathlib.Path | None = None,
) -> pathlib.Path:
    android_native = android_native.resolve()
    stack = stack.resolve()
    out_dir = out_dir.resolve()
    native = find_native_dir(stack, native_override)
    sibling_root = native.parent
    peeroxide_root = sibling_root / "peeroxide"
    if not (peeroxide_root / "peeroxide" / "Cargo.toml").is_file():
        peeroxide_root = stack / "peeroxide"
    if not (peeroxide_root / "peeroxide" / "Cargo.toml").is_file():
        raise SystemExit(
            f"static-manifest: expected sibling peeroxide checkout under {sibling_root / 'peeroxide'}"
        )
    compact_enc = sibling_root / "compact-encoding-rs"
    if not (compact_enc / "Cargo.toml").is_file():
        compact_enc = stack / "compact-encoding-rs"

    src = (android_native / "Cargo.toml").read_text(encoding="utf-8")

    # Point [lib] back at android/native/src/lib.rs.
    lib_path = f'path = "{toml_escape(android_native / "src" / "lib.rs")}"\n'
    src, n = re.subn(
        r'(^\[lib\]\n)',
        lambda m: m.group(1) + lib_path,
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit("static-manifest: could not locate [lib] in android/native/Cargo.toml")

    # Wire engine-rust-static to pull in peartube-native-ffi (rlib).
    src, n = re.subn(
        r'^engine-rust-static\s*=\s*\[\]',
        'engine-rust-static = ["dep:peartube-native-ffi"]',
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit("static-manifest: could not locate engine-rust-static feature")

    ffi_dep = f'peartube-native-ffi = {{ path = "{toml_escape(native / "ffi")}", optional = true }}\n'
    src, n = re.subn(
        r'(^\[dependencies\]\n)',
        lambda m: m.group(1) + ffi_dep,
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit("static-manifest: could not locate [dependencies] in android/native/Cargo.toml")

    # Keep hot P2P crypto crates at opt-level = 3 alongside hot media codecs.
    hot_block = "\n" + "".join(
        f"[profile.release.package.{crate}]\nopt-level = 3\n"
        for crate in HOT_ENGINE_CRATES
    )
    src, n = re.subn(
        r'(^\[profile\.dev\.package\."\*\"\])',
        lambda m: hot_block + "\n" + m.group(1),
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit('static-manifest: could not locate [profile.dev.package."*"] section')

    # Append peartube-native's [patch.crates-io] (including regex shim: android/native has no regex dep).
    patches = [
        ("peeroxide", peeroxide_root / "peeroxide"),
        ("peeroxide-dht", peeroxide_root / "peeroxide-dht"),
        ("libudx", peeroxide_root / "libudx"),
    ]
    shims_dir = native / "crates" / "shims"
    for shim in ("librqbit-sha1-wrapper", "librqbit-upnp", "reqwest", "regex"):
        shim_path = shims_dir / shim
        if (shim_path / "Cargo.toml").is_file():
            patches.append((shim, shim_path))

    patch_lines = "".join(
        f'{name} = {{ path = "{toml_escape(path)}" }}\n'
        for name, path in patches
    )
    if not src.endswith("\n"):
        src += "\n"
    src += patch_lines
    if (compact_enc / "Cargo.toml").is_file():
        src += (
            '\n[patch."https://github.com/ayooooo123/compact-encoding-rs"]\n'
            f'compact-encoding-rs = {{ path = "{toml_escape(compact_enc)}" }}\n'
        )

    out_dir.mkdir(parents=True, exist_ok=True)
    out_manifest = out_dir / "Cargo.toml"
    if not out_manifest.is_file() or out_manifest.read_text(encoding="utf-8") != src:
        out_manifest.write_text(src, encoding="utf-8")

    # Seed Cargo.lock from android/native/Cargo.lock if absent so pinned media versions stay exact.
    out_lock = out_dir / "Cargo.lock"
    base_lock = android_native / "Cargo.lock"
    if not out_lock.is_file() and base_lock.is_file():
        shutil.copy2(base_lock, out_lock)

    return out_manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack", type=pathlib.Path, help="peartube-native-stack root directory")
    parser.add_argument("out_dir", type=pathlib.Path, help="directory for the generated Cargo.toml")
    parser.add_argument(
        "--native-dir",
        type=pathlib.Path,
        default=None,
        help="explicit peartube-native checkout directory (for worktree builds)",
    )
    args = parser.parse_args()
    android_native = pathlib.Path(__file__).resolve().parent
    manifest = generate(android_native, args.stack, args.out_dir, args.native_dir)
    print(manifest)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
