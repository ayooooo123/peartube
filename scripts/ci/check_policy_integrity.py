#!/usr/bin/env python3
"""Policy-integrity review flagger for pull requests.

Fails (exit 1) and lists every changed policy file whenever a PR modifies:
- `.github/workflows/`
- `scripts/ci/`
- `ast-grep/` or `sgconfig*.yml` / `sgconfig*.yaml`
- `.github/baselines/`

Runs as a normal `pull_request` check (kept out of every ruleset so it never blocks a legitimate
policy fix) to list policy edits for the maintainer at merge time. Because workflows run from the
PR branch, a PR can edit a gate, script, or baseline; the maintainer's merge is the trust boundary.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

POLICY_PREFIXES = (
    ".github/workflows/",
    "scripts/ci/",
    "ast-grep/",
    ".github/baselines/",
)


def is_policy_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if any(norm.startswith(prefix) for prefix in POLICY_PREFIXES):
        return True
    name = Path(norm).name
    if name.startswith("sgconfig") and (name.endswith(".yml") or name.endswith(".yaml")):
        return True
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Fail and list changed CI/audit policy files.")
    parser.add_argument("--repo-dir", help="Target git repo checkout to inspect (default: script repo root).")
    parser.add_argument("--base", required=True, help="Base revision or SHA (e.g. HEAD^1 in a merge-commit checkout).")
    parser.add_argument("--head", default=None, help="PR head revision or SHA (defaults to pull_request.head.sha from event).")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"))
    args = parser.parse_args()

    head_ref = args.head
    if not head_ref and args.event_path and Path(args.event_path).is_file():
        ev = json.loads(Path(args.event_path).read_text(encoding="utf-8"))
        head_ref = ((ev.get("pull_request") or {}).get("head") or {}).get("sha")
    head_ref = head_ref or "HEAD"

    root = Path(args.repo_dir).resolve() if args.repo_dir else Path(__file__).resolve().parents[2]
    proc = subprocess.run(
        ["git", "diff", "--no-renames", "--name-only", "-z", f"{args.base}...{head_ref}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        print(
            f"Policy integrity ERROR: git diff failed ({proc.returncode}): {proc.stderr.strip()}",
            file=sys.stderr,
        )
        return 2

    changed = [p for p in proc.stdout.split("\0") if p]
    policy_files = sorted({p for p in changed if is_policy_path(p)})

    if not policy_files:
        print(
            "Policy integrity PASS: no workflows, scripts/ci, ast-grep configs/rules, or baselines changed."
        )
        return 0

    annotate = os.environ.get("GITHUB_ACTIONS") == "true"
    print(
        f"Policy integrity FAIL (review at merge; not a ruleset check): "
        f"{len(policy_files)} policy file(s) changed in this PR:",
        file=sys.stderr,
    )
    for path in policy_files:
        print(f"  - {path}", file=sys.stderr)
        if annotate:
            print(f"::error file={path}::Policy file changed; maintainer review required at merge.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
