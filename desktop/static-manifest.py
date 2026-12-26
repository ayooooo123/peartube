#!/usr/bin/env python3
"""Generate an overlay Cargo manifest for statically linking peartube-native-ffi.

Keeps desktop/Cargo.toml free of sibling relative paths (so standalone builds and
CI checks never require a peartube-native stack checkout), while letting
desktop/bundle.sh build PearTube and PearTubeReceiver with peartube-native-ffi
statically linked as an rlib under a single Fat LTO pass.
"""

import argparse
import pathlib
import re
import shutil
import sys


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


def find_native_dir(stack: pathlib.Path) -> pathlib.Path:
    for name in ("peartube-native", "peartube-native-parity"):
        cand = stack / name
        if (cand / "ffi" / "Cargo.toml").is_file():
            return cand.resolve()
    if (stack / "ffi" / "Cargo.toml").is_file():
        return stack.resolve()
    raise SystemExit(
        f"static-manifest: could not find peartube-native/ffi/Cargo.toml under {stack}"
    )


def generate(desktop: pathlib.Path, stack: pathlib.Path, out_dir: pathlib.Path) -> pathlib.Path:
    desktop = desktop.resolve()
    stack = stack.resolve()
    out_dir = out_dir.resolve()
    native = find_native_dir(stack)
    peeroxide_root = stack / "peeroxide"
    if not (peeroxide_root / "peeroxide" / "Cargo.toml").is_file():
        peeroxide_root = native.parent / "peeroxide"
    if not (peeroxide_root / "peeroxide" / "Cargo.toml").is_file():
        raise SystemExit(
            f"static-manifest: expected sibling peeroxide checkout under {stack / 'peeroxide'}"
        )

    src = (desktop / "Cargo.toml").read_text(encoding="utf-8")

    # Point package build script and explicit [lib] + [[bin]] targets back at desktop/.
    build_line = f'build = "{toml_escape(desktop / "build.rs")}"\n'
    src, n = re.subn(
        r'(^\[package\]\n)',
        lambda m: m.group(1) + build_line,
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit("static-manifest: could not locate [package] in desktop/Cargo.toml")

    lib_block = f'\n[lib]\nname = "peartube"\npath = "{toml_escape(desktop / "src" / "lib.rs")}"\n'
    src, n = re.subn(
        r'(^\[\[bin\]\])',
        lambda m: lib_block + "\n" + m.group(1),
        src,
        count=1,
        flags=re.MULTILINE,
    )
    if n != 1:
        raise SystemExit("static-manifest: could not locate [[bin]] in desktop/Cargo.toml")

    # Rewrite relative paths in [[bin]] and vendor/ [patch.crates-io].
    def rewrite_rel_path(match: re.Match) -> str:
        rel = match.group(1)
        if rel.startswith(("src/", "vendor/")):
            return f'path = "{toml_escape(desktop / rel)}"'
        return match.group(0)

    src = re.sub(r'path = "([^"]+)"', rewrite_rel_path, src)

    # Wire engine-rust-static to pull in peartube-native-ffi (rlib).
    src, n = re.subn(
        r'^engine-rust-static\s*=\s*\["engine-rust"\]',
        'engine-rust-static = ["engine-rust", "dep:peartube-native-ffi"]',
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
        raise SystemExit("static-manifest: could not locate [dependencies] in desktop/Cargo.toml")

    # Keep hot P2P crypto crates at opt-level = 3 alongside codecs and GPUI.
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
        raise SystemExit("static-manifest: could not locate [profile.dev.package.\"*\" ] section")

    # Append peartube-native's [patch.crates-io] (never patch regex: gpui-pre needs full regex).
    patches = [
        ("peeroxide", peeroxide_root / "peeroxide"),
        ("peeroxide-dht", peeroxide_root / "peeroxide-dht"),
        ("libudx", peeroxide_root / "libudx"),
    ]
    shims_dir = native / "crates" / "shims"
    for shim in ("librqbit-sha1-wrapper", "librqbit-upnp", "reqwest"):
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

    out_dir.mkdir(parents=True, exist_ok=True)
    out_manifest = out_dir / "Cargo.toml"
    if not out_manifest.is_file() or out_manifest.read_text(encoding="utf-8") != src:
        out_manifest.write_text(src, encoding="utf-8")

    # Seed Cargo.lock from desktop/Cargo.lock if absent so pinned media/GPUI versions stay exact.
    out_lock = out_dir / "Cargo.lock"
    desktop_lock = desktop / "Cargo.lock"
    if not out_lock.is_file() and desktop_lock.is_file():
        shutil.copy2(desktop_lock, out_lock)

    return out_manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desktop", required=True, type=pathlib.Path)
    parser.add_argument("--stack", required=True, type=pathlib.Path)
    parser.add_argument("--out", required=True, type=pathlib.Path)
    args = parser.parse_args()
    manifest = generate(args.desktop, args.stack, args.out)
    print(manifest)


if __name__ == "__main__":
    main()
