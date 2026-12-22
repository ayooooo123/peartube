#!/usr/bin/env python3
"""Pins the apps' player to a peartube-media commit.

Sets the `rev` of the `player` and `codecs` git dependencies in
desktop/Cargo.toml (the Mac app), android/native/Cargo.toml, and
ios/native/Cargo.toml (the mobile player libraries), and copies
peartube-media's [patch.crates-io] block into each, which pins every OxideAV
crate (Cargo applies patches only from the top-level manifest).

    python3 sync-player.py [--local] [path to a peartube-media checkout]

The default checkout is ~/projects/peartube-media; without `--local`, its HEAD must be pushed.
"""
import os, pathlib, re, subprocess, sys

args = [a for a in sys.argv[1:] if a != "--local"]
local_mode = "--local" in sys.argv[1:]
media = pathlib.Path(args[0] if args else "~/projects/peartube-media").expanduser().resolve()
root = pathlib.Path(__file__).resolve().parent
manifests = [
    root / "desktop" / "Cargo.toml",
    root / "android" / "native" / "Cargo.toml",
    root / "ios" / "native" / "Cargo.toml",
    root / "web" / "Cargo.toml",
]

block = re.search(r"# BEGIN pin-oxideav\n.*?# END pin-oxideav\n", (media / "Cargo.toml").read_text(), re.S)
if not block:
    sys.exit("peartube-media/Cargo.toml has no pin-oxideav block")
pattern = re.compile(r"# BEGIN pin-oxideav\n.*?# END pin-oxideav\n", re.S)

MEDIA_CRATES = (
    "player",
    "codecs",
    "audio-trim",
    "hevc-packets",
    "codec-mlp",
    "codec-dca",
    "codec-lpcm",
    "codec-mp2",
    "subs-text",
    "subs-bitmap",
    "subs-cc",
)

def preserve_options(match):
    opts = []
    for pat in (
        r'(,\s*default-features\s*=\s*(?:true|false))',
        r'(,\s*features\s*=\s*\[[^\]]*\])',
        r'(,\s*optional\s*=\s*(?:true|false))',
    ):
        m = re.search(pat, match.group(0))
        if m:
            opts.append(m.group(1))
    return "".join(opts)

if local_mode:
    def rewrite_patch_paths(patch_text, manifest_dir):
        def repl(m):
            p = pathlib.Path(m.group(1))
            abs_p = (media / p).resolve() if not p.is_absolute() else p
            rel_p = os.path.relpath(abs_p, manifest_dir).replace("\\", "/")
            return f'path = "{rel_p}"'
        return re.sub(r'path\s*=\s*"([^"]+)"', repl, patch_text)

    for manifest in manifests:
        text = manifest.read_text()
        rel_crates = os.path.relpath(media / "crates", manifest.parent).replace("\\", "/")
        for crate in MEDIA_CRATES:
            text = re.sub(
                rf'^({re.escape(crate)}\s*=\s*\{{[^\n]*\}})',
                lambda m, c=crate: f'{c} = {{ path = "{rel_crates}/{c}"{preserve_options(m)} }}',
                text,
                flags=re.M,
            )
        rewritten = rewrite_patch_paths(block.group(0), manifest.parent)
        text = pattern.sub(lambda _: rewritten, text) if pattern.search(text) else text.rstrip("\n") + "\n\n" + rewritten
        manifest.write_text(text)
    print(f"player wired locally to {media}")
else:
    rev = subprocess.check_output(["git", "-C", media, "rev-parse", "HEAD"], text=True).strip()
    pushed = subprocess.run(["git", "-C", media, "branch", "-r", "--contains", rev], capture_output=True, text=True).stdout
    if not pushed.strip():
        sys.exit(f"peartube-media {rev[:9]} is not pushed (pass --local to wire local path)")
    for manifest in manifests:
        text = manifest.read_text()
        for crate in MEDIA_CRATES:
            text = re.sub(
                rf'^({re.escape(crate)}\s*=\s*\{{[^\n]*\}})',
                lambda m, c=crate: f'{c} = {{ git = "https://github.com/ayooooo123/peartube-media", rev = "{rev}"{preserve_options(m)} }}',
                text,
                flags=re.M,
            )
        text = pattern.sub(lambda _: block.group(0), text) if pattern.search(text) else text.rstrip("\n") + "\n\n" + block.group(0)
        manifest.write_text(text)
    print(f"player pinned to peartube-media {rev[:9]}")
