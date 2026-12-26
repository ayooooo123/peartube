#!/usr/bin/env python3
"""Data-only shrink-only ratchet for EVERY committed baseline file (.github/baselines/*.json).

Runs as a normal `pull_request` check in GitHub's default test merge-commit checkout
(`HEAD = refs/pull/N/merge`, `HEAD^1 = main`, `HEAD^2 = PR head`) without executing Cargo,
npm, oxlint, or ast-grep:
- Every `.github/baselines/*.json` on `--base` (`HEAD^1`, main) is validated via `git show`.
- A baseline file that the PR did not edit relative to `merge-base(base, head)` (already main's
  copy in the merge tree) passes after validating `HEAD^1:<file>`.
- Every edited baseline file (and any colliding file added on an unrebased branch) is compared
  directly against `git show <base>:<file>` (main), NEVER against the merge base: any count above
  main, metadata drift (`gate`/`tool`), or dropped rule fails (exit 1).
- Deleting a committed baseline file that existed at `merge-base(base, head)` fails (exit 1).
- An unrebased pre-gate PR whose `merge-base` predates a baseline file passes cleanly.
- Any brand-new `.github/baselines/*.json` added by a PR is schema/total validated.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_audit_baseline import (
    git_blob_exists,
    git_read_blob_text,
    pr_edited_file,
    validate_baseline_doc,
)


def list_worktree_baselines(root: Path) -> set[str]:
    base_dir = root / ".github" / "baselines"
    if not base_dir.is_dir():
        return set()
    return {
        f".github/baselines/{p.name}"
        for p in sorted(base_dir.iterdir())
        if p.is_file() and p.suffix == ".json"
    }


def list_git_baselines(root: Path, rev: str) -> set[str]:
    proc = subprocess.run(
        ["git", "ls-tree", "--name-only", "-r", "-z", rev, "--", ".github/baselines"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        return set()
    return {
        p
        for p in proc.stdout.split("\0")
        if p.startswith(".github/baselines/") and p.endswith(".json") and "/" not in p[len(".github/baselines/") :]
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Data-only ratchet for all .github/baselines/*.json against main.")
    parser.add_argument("--repo-dir", help="Git repo root to inspect (default: script repo root).")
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

    rev_check = subprocess.run(
        ["git", "rev-parse", "--verify", f"{args.base}^{{commit}}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if rev_check.returncode != 0:
        print(
            f"Baseline ratchets FAIL: cannot resolve base revision {args.base!r}: {rev_check.stderr.strip()}",
            file=sys.stderr,
        )
        return 2

    head_sha_proc = subprocess.run(
        ["git", "rev-parse", "--verify", f"{head_ref}^{{commit}}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if head_sha_proc.returncode != 0:
        print(
            f"Baseline ratchets FAIL: cannot resolve head revision {head_ref!r}: {head_sha_proc.stderr.strip()}",
            file=sys.stderr,
        )
        return 2
    head_sha = head_sha_proc.stdout.strip()

    main_baselines = list_git_baselines(root, args.base)
    pr_baselines = list_worktree_baselines(root)

    if not main_baselines and not pr_baselines:
        print("Baseline ratchets PASS: no baseline files present.")
        return 0

    mb = subprocess.run(
        ["git", "merge-base", args.base, head_sha],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    mb_sha = mb.stdout.strip() if mb.returncode == 0 else ""

    errors: list[str] = []
    fatal_errors: list[str] = []
    checked = 0

    for rel in sorted(main_baselines):
        try:
            main_text = git_read_blob_text(root, args.base, rel)
            main_doc = json.loads(main_text)
            main_files, _ = validate_baseline_doc(main_doc, f"{args.base}:{rel}")
        except (OSError, RuntimeError, json.JSONDecodeError, ValueError) as exc:
            fatal_errors.append(f"main baseline {args.base}:{rel} failed to parse: {exc}")
            continue

        mb_has_file = bool(mb_sha and git_blob_exists(root, mb_sha, rel))
        pr_path = root / rel

        if not pr_path.is_file():
            if mb_has_file:
                errors.append(
                    f"{rel}: PR deleted committed baseline file (baselines may only shrink, never be removed)."
                )
            else:
                checked += 1
            continue

        # If the PR did not edit this baseline relative to merge-base, main's validated copy stands
        # (and is already on disk in a merge-commit checkout).
        if mb_has_file and not pr_edited_file(root, mb_sha, head_sha, rel):
            checked += 1
            continue

        # Any edited baseline (or colliding new file) is compared directly against main, never merge-base.
        try:
            cur_doc = json.loads(pr_path.read_text(encoding="utf-8"))
            cur_files, _ = validate_baseline_doc(cur_doc, f"pr:{rel}")
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            fatal_errors.append(f"PR baseline {rel} is invalid: {exc}")
            continue

        if cur_doc.get("gate") != main_doc.get("gate") or cur_doc.get("tool") != main_doc.get("tool"):
            errors.append(
                f"{rel}: metadata changed vs {args.base} (gate/tool {main_doc.get('gate')}/{main_doc.get('tool')} -> "
                f"{cur_doc.get('gate')}/{cur_doc.get('tool')})."
            )

        main_rules = set(main_doc.get("rules") or [])
        cur_rules = set(cur_doc.get("rules") or [])
        dropped_rules = sorted(main_rules - cur_rules)
        if dropped_rules:
            errors.append(f"{rel}: dropped rule(s) vs {args.base}: {', '.join(dropped_rules)}.")

        for path, rule_map in cur_files.items():
            for rule, new_n in rule_map.items():
                old_n = main_files.get(path, {}).get(rule, 0)
                if new_n > old_n:
                    errors.append(f"{rel}: {path} [{rule}] exceeds {args.base} ({old_n} -> {new_n}).")

        checked += 1

    # Validate any newly introduced baseline JSON files in the checked-out merge/PR tree.
    for rel in sorted(pr_baselines - main_baselines):
        try:
            cur_doc = json.loads((root / rel).read_text(encoding="utf-8"))
            validate_baseline_doc(cur_doc, f"pr:{rel}")
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            fatal_errors.append(f"new PR baseline {rel} is invalid: {exc}")
        checked += 1

    if fatal_errors:
        print("Baseline ratchets FAIL (corrupt or unreadable baseline):", file=sys.stderr)
        for msg in fatal_errors:
            print(f"  - {msg}", file=sys.stderr)
        return 2

    if errors:
        print(
            "Baseline ratchets FAIL (edited baselines may only shrink relative to main, even on exempt PRs):",
            file=sys.stderr,
        )
        for msg in errors:
            print(f"  - {msg}", file=sys.stderr)
        return 1

    print(f"Baseline ratchets PASS: verified {checked} baseline file(s) data-only against {args.base}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
