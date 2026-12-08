#!/usr/bin/env python3
"""G12 CI gate: verify Model: commit trailers and PR template Lead-model declaration.

Scope and limits:
- Checks that every in-scope commit carries at least one recognized `Model: <name>` trailer and
  that the PR description declares `Lead-model: <name>`. This checks attribution format and
  completeness; it does not cryptographically verify which model ran locally.
- Exemptions (rebase-proof):
  - PRs created before the gate landed on base (`pr.created_at < cutoff`, using first-parent merge
    history) skip G12.
  - Authenticated bot PRs/commits (`[bot]` GitHub login) and authenticated outside-author commits
    (`commit.author.login != pr.user.login`) skip G12.
  - Pre-cutoff commits by author date (`%aI < cutoff`) skip G12 (never committer date).
  - Clean merges skip G12, while merge commits with conflict resolutions or local edits stay in scope.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_exemption import (
    evaluate_pr_scope,
    extract_lead_models_from_body,
    is_flash_model,
    model_maker,
)

FLASH_LINE_THRESHOLD = 400


def main() -> int:
    parser = argparse.ArgumentParser(description="G12: verify Model: commit trailers and Lead-model PR field.")
    parser.add_argument("--repo-dir", help="Target git repo checkout to inspect (default: script repo root).")
    parser.add_argument("--base", help="Base revision or SHA (e.g. HEAD^1 in a merge-commit checkout).")
    parser.add_argument("--head", default=None, help="PR head revision or SHA (defaults to pull_request.head.sha from event).")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"), help="GitHub event JSON path.")
    parser.add_argument("--pr-created-at", help="Override PR created_at ISO timestamp (for tests).")
    parser.add_argument("--pr-author", help="Override PR author login (for tests).")
    parser.add_argument("--pr-body-file", help="Override PR body from file (for tests).")
    parser.add_argument("--commits-json", help="Override GitHub PR commits API JSON (for tests).")
    parser.add_argument("--cutoff", help="Override cutoff ISO timestamp (for tests).")
    parser.add_argument("--skip-pr-body", action="store_true", help="Skip checking PR body Lead-model field.")
    args = parser.parse_args()

    root = Path(args.repo_dir).resolve() if args.repo_dir else Path(__file__).resolve().parents[2]
    pr_body_override = Path(args.pr_body_file).read_text(encoding="utf-8") if args.pr_body_file else None
    token = os.environ.get("GITHUB_TOKEN")

    scope = evaluate_pr_scope(
        root,
        base=args.base,
        head=args.head,
        event_path=args.event_path,
        token=token,
        pr_created_at_override=args.pr_created_at,
        pr_author_override=args.pr_author,
        pr_body_override=pr_body_override,
        commits_json_override=args.commits_json,
        cutoff_override=args.cutoff,
        allow_commit_date_skip=True,
    )

    if scope.exempt_reason:
        print(f"G12 SKIP: {scope.exempt_reason}.")
        return 0

    for skipped in scope.skipped_commits:
        print(f"G12 skip commit {skipped.sha[:10]} ({skipped.subject}): {skipped.skip_reason}")

    if scope.all_commits_exempt:
        print(f"G12 PASS: all {len(scope.commits)} commit(s) are exempt (outside author, bot, or pre-cutoff).")
        return 0

    if not scope.in_scope_commits:
        print("G12 PASS: no locally authored commits in range.")
        return 0

    errors: list[str] = []
    flash_models: set[str] = set()
    checked_models: set[str] = set()

    for commit in scope.in_scope_commits:
        raw_models = commit.trailers.get("model", [])
        kind = "merge commit with local edits" if commit.is_merge else "commit"
        if not raw_models:
            errors.append(
                f"{kind} {commit.sha[:10]} ({commit.subject!r}) is missing a 'Model: <name>' trailer."
            )
            continue
        for raw_model in raw_models:
            maker = model_maker(raw_model)
            if not maker:
                errors.append(
                    f"{kind} {commit.sha[:10]} has unrecognized Model trailer value {raw_model!r}. "
                    "Use a recognized model name (for example, gemini-4-neon, gpt-6.2-sol, "
                    "claude-opus-5-5, deepseek-v4-flash, or human)."
                )
                continue
            checked_models.add(f"{raw_model} ({maker})")
            if is_flash_model(raw_model):
                flash_models.add(raw_model)

    if scope.is_pr and not args.skip_pr_body:
        lead_models = extract_lead_models_from_body(scope.pr_body)
        valid_leads = [m for m in lead_models if model_maker(m)]
        if not valid_leads:
            errors.append(
                "PR description must declare 'Lead-model: <model-name>' with a recognized model "
                "(fill out the PR template)."
            )
        else:
            for lead in valid_leads:
                if is_flash_model(lead):
                    flash_models.add(lead)

    if errors:
        print("G12 FAIL: model attribution check failed:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"G12 PASS: {len(scope.in_scope_commits)} in-scope commit(s) carry recognized Model trailers "
        f"({', '.join(sorted(checked_models))}); {len(scope.skipped_commits)} skipped."
    )
    if flash_models and scope.pr_additions > FLASH_LINE_THRESHOLD:
        print(
            f"G12 NOTE: Flash-tier model ({', '.join(sorted(flash_models))}) with "
            f"{scope.pr_additions} added lines (> {FLASH_LINE_THRESHOLD}): cross-maker review "
            "attestation required by G1."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
