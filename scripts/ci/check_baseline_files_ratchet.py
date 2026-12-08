#!/usr/bin/env python3
"""Main-loaded, data-only shrink-only ratchet for EVERY committed baseline file (.github/baselines/*.json).

Runs inside `pull_request_target` using `policy/` (main) against passive `pr/` without ever running
Cargo, npm, oxlint, or ast-grep. Protects Clippy, Oxlint, and AST baseline files unconditionally
before any PR, bot, or outside-author exemption:
- Every `.github/baselines/*.json` on `policy/` must remain valid JSON with `total == sum(files)`,
  same `gate`/`tool`, no removed rules, and no count growth on any `(file, rule)`.
- Deleting a committed baseline file that existed at `merge-base(base, head)` fails (exit 1).
- An unrebased pre-gate PR whose `merge-base` predates the baseline file passes cleanly.
- Any brand-new `.github/baselines/*.json` added by a PR is also schema/total validated.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from check_audit_baseline import git_blob_exists, validate_baseline_doc


def list_baselines(directory: Path) -> set[str]:
    base_dir = directory / ".github" / "baselines"
    if not base_dir.is_dir():
        return set()
    return {
        f".github/baselines/{p.name}"
        for p in sorted(base_dir.iterdir())
        if p.is_file() and p.suffix == ".json"
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Main-loaded data-only ratchet for all .github/baselines/*.json.")
    parser.add_argument("--policy-dir", required=True, help="Trusted base/main checkout directory.")
    parser.add_argument("--repo-dir", required=True, help="Passive PR checkout directory.")
    parser.add_argument("--base", required=True, help="Base revision or SHA.")
    parser.add_argument("--head", default="HEAD", help="Head revision or SHA (default: HEAD).")
    args = parser.parse_args()

    policy_root = Path(args.policy_dir).resolve()
    pr_root = Path(args.repo_dir).resolve()

    policy_baselines = list_baselines(policy_root)
    pr_baselines = list_baselines(pr_root)

    if not policy_baselines and not pr_baselines:
        print("Baseline ratchets PASS: no baseline files present.")
        return 0

    mb = subprocess.run(
        ["git", "merge-base", args.base, args.head],
        cwd=pr_root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    mb_sha = mb.stdout.strip() if mb.returncode == 0 else ""

    errors: list[str] = []
    fatal_errors: list[str] = []
    checked = 0

    for rel in sorted(policy_baselines):
        policy_path = policy_root / rel
        pr_path = pr_root / rel
        try:
            policy_doc = json.loads(policy_path.read_text(encoding="utf-8"))
            policy_files, _ = validate_baseline_doc(policy_doc, f"policy:{rel}")
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            fatal_errors.append(f"trusted policy baseline {rel} failed to parse: {exc}")
            continue

        mb_has_file = bool(mb_sha and git_blob_exists(pr_root, mb_sha, rel))
        if not pr_path.is_file():
            if mb_has_file:
                errors.append(
                    f"{rel}: PR deleted committed baseline file (baselines may only shrink, never be removed)."
                )
            else:
                checked += 1
            continue

        # If the PR branched from an older main commit where this baseline already existed and
        # did not touch the file, compare against merge-base so shrinking main never breaks
        # unrelated open PRs; if the PR added the file on an unrebased branch, compare against policy.
        prev_doc = policy_doc
        prev_files = policy_files
        if mb_has_file:
            diff_rc = subprocess.run(
                ["git", "diff", "--quiet", mb_sha, args.head, "--", rel],
                cwd=pr_root,
                capture_output=True,
            ).returncode
            if diff_rc == 0:
                checked += 1
                continue
            mb_blob = subprocess.run(
                ["git", "show", f"{mb_sha}:{rel}"],
                cwd=pr_root,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
            )
            if mb_blob.returncode == 0:
                try:
                    prev_doc = json.loads(mb_blob.stdout)
                    prev_files, _ = validate_baseline_doc(prev_doc, f"merge-base:{rel}")
                except (json.JSONDecodeError, ValueError) as exc:
                    fatal_errors.append(f"merge-base baseline {rel} failed to parse: {exc}")
                    continue

        try:
            cur_doc = json.loads(pr_path.read_text(encoding="utf-8"))
            cur_files, _ = validate_baseline_doc(cur_doc, f"pr:{rel}")
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            fatal_errors.append(f"PR baseline {rel} is invalid: {exc}")
            continue

        if cur_doc.get("gate") != prev_doc.get("gate") or cur_doc.get("tool") != prev_doc.get("tool"):
            errors.append(
                f"{rel}: metadata changed (gate/tool {prev_doc.get('gate')}/{prev_doc.get('tool')} -> "
                f"{cur_doc.get('gate')}/{cur_doc.get('tool')})."
            )

        prev_rules = set(prev_doc.get("rules") or [])
        cur_rules = set(cur_doc.get("rules") or [])
        dropped_rules = sorted(prev_rules - cur_rules)
        if dropped_rules:
            errors.append(f"{rel}: dropped rule(s) from baseline metadata: {', '.join(dropped_rules)}.")

        for path, rule_map in cur_files.items():
            for rule, new_n in rule_map.items():
                old_n = prev_files.get(path, {}).get(rule, 0)
                if new_n > old_n:
                    errors.append(f"{rel}: {path} [{rule}] grew {old_n} -> {new_n}.")

        checked += 1

    # Validate any newly introduced baseline JSON files in the PR tree.
    for rel in sorted(pr_baselines - policy_baselines):
        pr_path = pr_root / rel
        try:
            cur_doc = json.loads(pr_path.read_text(encoding="utf-8"))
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
            "Baseline ratchets FAIL (baselines may only shrink, even on exempt PRs):",
            file=sys.stderr,
        )
        for msg in errors:
            print(f"  - {msg}", file=sys.stderr)
        return 1

    print(f"Baseline ratchets PASS: verified {checked} baseline file(s) data-only against main.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
