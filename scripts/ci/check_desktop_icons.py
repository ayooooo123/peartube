#!/usr/bin/env python3
"""Verify every Lucide::<Icon> used in desktop/src/*.rs is registered in icon_assets!(PlayerIcons, [...])."""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = ROOT / "desktop" / "src"
MAIN = SRC / "main.rs"

used = set()
for path in sorted(SRC.glob("*.rs")):
    if path.name.startswith("receiver"):
        continue
    used.update(re.findall(r"Lucide::([A-Za-z0-9_]+)", path.read_text()))

m = re.search(r"icon_assets!\(PlayerIcons,\s*\[(.*?)\]\);", MAIN.read_text(), re.S)
if not m:
    print("ERROR: icon_assets!(PlayerIcons, [...]) not found in desktop/src/main.rs", file=sys.stderr)
    sys.exit(1)

bundled = set(re.findall(r"[A-Za-z0-9_]+", m.group(1)))
missing = sorted(used - bundled)
if missing:
    print(f"ERROR: Lucide icons missing from desktop/src/main.rs PlayerIcons: {missing}", file=sys.stderr)
    sys.exit(1)

print(f"check_desktop_icons ok ({len(used)} used, {len(bundled)} bundled)")
