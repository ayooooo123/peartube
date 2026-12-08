#!/usr/bin/env python3
"""Data-only shrink-only ratchet for EVERY committed baseline file (.github/baselines/*.json).

Runs as a normal `pull_request` check (after fetching `origin/<base>`) without executing Cargo,
npm, oxlint, or ast-grep. Protects Clippy, Oxlint, and AST baseline files unconditionally before
any PR, bot, or outside-author exemption:
- Every `.github/baselines/*.json` on `--base` (main) is validated as JSON with `total == sum(files)`.
- If a PR did not edit a baseline file relative to `merge-base(base, head)` (and did not delete it),
  the file passes after validating the main copy, so shrinking main does not break unrelated open PRs.
- Every edited baseline file (and any colliding file added on an unrebased branch) is compared
  directly against `--base` (main), NEVER against the merge base: any count above main, metadata
  drift (`gate`/`tool`), or dropped rule fails (exit 1).
- Deleting a committed baseline file that existed at `merge-base(base, head)` fails (exit 1).
- An unrebased pre-gate PR whose `merge-base` predates a baseline file passes cleanly.
- Any brand-new `.github/baselines/*.json` added by a PR is schema/total validated.
"""

from __future__ import annotations

import argparse
import json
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
    parser.add_argument("--base", required=True, help="Base branch ref or SHA (e.g. origin/main).")
    parser.add_argument("--head", default="HEAD", help="Head revision or SHA (default: HEAD).")
    args = parser.parse_args()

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
        ["git", "rev-parse", "--verify", f"{args.head}^{{commit}}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if head_sha_proc.returncode != 0:
        print(
            f"Baseline ratchets FAIL: cannot resolve head revision {args.head!r}: {head_sha_proc.stderr.strip()}",
            file=sys.stderr,
        )
        return 2
    head_sha = head_sha_proc.stdout.strip()
    checked_out_sha = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    ).stdout.strip()
    head_is_checked_out = bool(checked_out_sha and checked_out_sha == head_sha)

    main_baselines = list_git_baselines(root, args.base)
    pr_baselines = (
        list_worktree_baselines(root) if head_is_checked_out else list_git_baselines(root, head_sha)
    )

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
        pr_has_file = pr_path.is_file() if head_is_checked_out else git_blob_exists(root, head_sha, rel)

        if not pr_has_file:
            if mb_has_file:
                errors.append(
                    f"{rel}: PR deleted committed baseline file (baselines may only shrink, never be removed)."
                )
            else:
                checked += 1
            continue

        # If the PR did not edit this baseline relative to merge-base, main's validated copy stands
        # so shrinking a baseline on main never breaks unrelated open PRs.
        if mb_has_file and not pr_edited_file(root, mb_sha, head_sha, rel, head_is_checked_out):
            checked += 1
            continue

        # Any edited baseline (or colliding new file) is compared directly against main, never merge-base.
        try:
            cur_text = (
                pr_path.read_text(encoding="utf-8")
                if head_is_checked_out
                else git_read_blob_text(root, head_sha, rel)
            )
            cur_doc = json.loads(cur_text)
            cur_files, _ = validate_baseline_doc(cur_doc, f"pr:{rel}")
        except (OSError, RuntimeError, json.JSONDecodeError, ValueError) as exc:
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

    # Validate any newly introduced baseline JSON files in the PR tree.
    for rel in sorted(pr_baselines - main_baselines):
        try:
            cur_text = (
                (root / rel).read_text(encoding="utf-8")
                if head_is_checked_out
                else git_read_blob_text(root, head_sha, rel)
            )
            cur_doc = json.loads(cur_text)
            validate_baseline_doc(cur_doc, f"pr:{rel}")
        except (OSError, RuntimeError, json.JSONDecodeError, ValueError) as exc:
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
