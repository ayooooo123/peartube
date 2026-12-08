#!/usr/bin/env python3
"""G1 CI gate: enforce cross-maker review before a PR is ready to merge.

How cross-maker review is recorded (works with single-account multi-model workflows):
1. Author models/makers come from the PR description (`Lead-model: <name>`) and `Model:` trailers
   on in-scope commits.
2. Reviewer approval comes from either:
   - A GitHub PR review or PR comment containing:
       Reviewed-by-model: <model-name>
       Review-verdict: approve
     (Optional: `Review-head: <sha>` must match the current PR head prefix when provided.)
   - A `Reviewed-by-model: <model-name>` trailer on the PR head commit.
3. On Draft PRs, author metadata and any already-posted review are validated, while a missing
   review is allowed until the PR is marked Ready for review (GitHub blocks merging drafts).
4. PRs created before the gate merged into base (pr.created_at < cutoff), bot PRs, and PRs with
   only outside-author/pre-cutoff commits are exempt so open PRs stay green after rebases.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_exemption import (
    REVIEW_HEAD_RE,
    REVIEW_VERDICT_RE,
    REVIEWED_BY_RE,
    evaluate_pr_scope,
    extract_lead_models_from_body,
    github_api_paginate,
    is_flash_model,
    model_maker,
    normalize_model_name,
    strip_html_comments,
)

APPROVE_VERDICTS = {"approve", "approved", "pass", "passed", "lgtm", "accept", "accepted"}
REJECT_VERDICTS = {"reject", "rejected", "fail", "failed", "changes_requested", "request_changes", "block"}


@dataclass
class ReviewEntry:
    source: str
    model: str
    maker: str | None
    approved: bool
    rejected: bool
    stale_head: bool = False


def parse_review_text(
    text: str,
    source: str,
    head_sha: str,
    github_review_state: str | None = None,
) -> list[ReviewEntry]:
    cleaned = strip_html_comments(text)
    models = [normalize_model_name(m.group(1)) for m in REVIEWED_BY_RE.finditer(cleaned)]
    if not models:
        return []

    verdict_match = REVIEW_VERDICT_RE.search(cleaned)
    verdict = verdict_match.group(1).strip().lower() if verdict_match else ""
    head_match = REVIEW_HEAD_RE.search(cleaned)
    stale_head = False
    if head_match and head_sha:
        cited = head_match.group(1).lower()
        if not head_sha.lower().startswith(cited):
            stale_head = True

    gh_state = (github_review_state or "").upper()
    if verdict in REJECT_VERDICTS or gh_state == "CHANGES_REQUESTED":
        approved, rejected = False, True
    elif verdict in APPROVE_VERDICTS or (not verdict and gh_state == "APPROVED"):
        approved, rejected = True, False
    else:
        approved, rejected = False, False

    return [
        ReviewEntry(
            source=source,
            model=model,
            maker=model_maker(model),
            approved=approved,
            rejected=rejected,
            stale_head=stale_head,
        )
        for model in models
    ]


def collect_reviews(
    scope,
    token: str | None,
    reviews_json_override: str | None = None,
) -> list[ReviewEntry]:
    entries: list[ReviewEntry] = []

    # 1. Head commit trailer (matches gates.md G12/G1 example).
    if scope.in_scope_commits:
        head_commit = scope.in_scope_commits[-1]
        for raw_model in head_commit.trailers.get("reviewed-by-model", []):
            norm = normalize_model_name(raw_model)
            entries.append(
                ReviewEntry(
                    source=f"commit trailer ({head_commit.sha[:10]})",
                    model=norm,
                    maker=model_maker(norm),
                    approved=True,
                    rejected=False,
                )
            )

    # 2. Offline test/dry-run reviews JSON.
    if reviews_json_override:
        raw_list = json.loads(Path(reviews_json_override).read_text(encoding="utf-8"))
        for idx, item in enumerate(raw_list):
            entries.extend(
                parse_review_text(
                    item.get("body") or "",
                    source=item.get("source") or f"review[{idx}]",
                    head_sha=scope.head_sha,
                    github_review_state=item.get("state"),
                )
            )
        return entries

    # 3. Live GitHub PR reviews and PR issue comments.
    if scope.pr_number and scope.repo_full_name and token and scope.api_url:
        try:
            reviews = github_api_paginate(
                f"{scope.api_url}/repos/{scope.repo_full_name}/pulls/{scope.pr_number}/reviews",
                token,
            )
            for rev in reviews:
                entries.extend(
                    parse_review_text(
                        rev.get("body") or "",
                        source=f"PR review #{rev.get('id')}",
                        head_sha=scope.head_sha,
                        github_review_state=rev.get("state"),
                    )
                )
        except (urllib.error.URLError, OSError, ValueError) as exc:
            print(f"G1 warning: could not fetch PR reviews ({exc})", file=sys.stderr)

        try:
            comments = github_api_paginate(
                f"{scope.api_url}/repos/{scope.repo_full_name}/issues/{scope.pr_number}/comments",
                token,
            )
            for comment in comments:
                entries.extend(
                    parse_review_text(
                        comment.get("body") or "",
                        source=f"PR comment #{comment.get('id')}",
                        head_sha=scope.head_sha,
                    )
                )
        except (urllib.error.URLError, OSError, ValueError) as exc:
            print(f"G1 warning: could not fetch PR comments ({exc})", file=sys.stderr)

    return entries


def main() -> int:
    parser = argparse.ArgumentParser(description="G1: require cross-maker review on pull requests.")
    parser.add_argument("--base", help="Base revision or SHA.")
    parser.add_argument("--head", default="HEAD", help="Head revision or SHA.")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"))
    parser.add_argument("--pr-created-at", help="Override PR created_at ISO timestamp.")
    parser.add_argument("--pr-author", help="Override PR author login.")
    parser.add_argument("--pr-draft", choices=["true", "false"], help="Override PR draft flag.")
    parser.add_argument("--pr-body-file", help="Override PR body from file.")
    parser.add_argument("--commits-json", help="Override PR commits API JSON.")
    parser.add_argument("--reviews-json", help="Override PR reviews/comments JSON (for dry runs).")
    parser.add_argument("--cutoff", help="Override cutoff ISO timestamp.")
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[2]
    pr_body_override = Path(args.pr_body_file).read_text(encoding="utf-8") if args.pr_body_file else None
    pr_draft_override = None if args.pr_draft is None else (args.pr_draft == "true")
    token = os.environ.get("GITHUB_TOKEN")

    scope = evaluate_pr_scope(
        root,
        base=args.base,
        head=args.head,
        event_path=args.event_path,
        token=token,
        pr_created_at_override=args.pr_created_at,
        pr_author_override=args.pr_author,
        pr_draft_override=pr_draft_override,
        pr_body_override=pr_body_override,
        commits_json_override=args.commits_json,
        cutoff_override=args.cutoff,
    )

    if scope.exempt_reason:
        print(f"G1 SKIP: {scope.exempt_reason}.")
        return 0
    if scope.all_commits_exempt:
        print(f"G1 PASS: all {len(scope.commits)} commit(s) are exempt (outside author, bot, or pre-cutoff).")
        return 0

    lead_models = extract_lead_models_from_body(scope.pr_body)
    commit_models = [
        m for c in scope.in_scope_commits for m in c.trailers.get("model", [])
    ]

    lead_makers = {model_maker(m) for m in lead_models if model_maker(m)}
    commit_makers = {model_maker(m) for m in commit_models if model_maker(m)}
    author_makers = lead_makers | commit_makers
    flash_makers = {
        model_maker(m)
        for m in (*lead_models, *commit_models)
        if is_flash_model(m) and model_maker(m)
    }

    if not author_makers:
        print(
            "G1 FAIL: cannot determine author maker. Add 'Lead-model: <model>' to the PR body "
            "and 'Model: <model>' trailers to commits.",
            file=sys.stderr,
        )
        return 1

    reviews = collect_reviews(scope, token, reviews_json_override=args.reviews_json)
    unknown_reviews = [r for r in reviews if not r.maker]
    if unknown_reviews:
        print(
            "G1 FAIL: unrecognized reviewer model(s): "
            + ", ".join(f"{r.model!r} in {r.source}" for r in unknown_reviews),
            file=sys.stderr,
        )
        return 1

    # Latest verdict per reviewer model wins so a reviewer can withdraw or update a verdict.
    latest_by_model: dict[str, ReviewEntry] = {}
    for entry in reviews:
        latest_by_model[entry.model.lower()] = entry

    active_reviews = list(latest_by_model.values())
    disallowed_makers = author_makers if len(author_makers) == 1 else (lead_makers or author_makers) | flash_makers

    valid_cross_maker: list[ReviewEntry] = []
    same_maker_reviews: list[ReviewEntry] = []
    stale_reviews: list[ReviewEntry] = []
    rejected_reviews: list[ReviewEntry] = []

    for entry in active_reviews:
        if entry.stale_head:
            stale_reviews.append(entry)
        elif entry.rejected:
            rejected_reviews.append(entry)
        elif entry.approved:
            if entry.maker in disallowed_makers:
                same_maker_reviews.append(entry)
            else:
                valid_cross_maker.append(entry)

    if rejected_reviews:
        print(
            "G1 FAIL: latest review verdict rejects or requests changes: "
            + ", ".join(f"{r.model} ({r.source})" for r in rejected_reviews),
            file=sys.stderr,
        )
        return 1

    if valid_cross_maker:
        chosen = valid_cross_maker[-1]
        print(
            f"G1 PASS: cross-maker review recorded by {chosen.model} (maker={chosen.maker}, "
            f"{chosen.source}) for author maker(s) {', '.join(sorted(author_makers))}."
        )
        return 0

    if same_maker_reviews:
        print(
            "G1 FAIL: review is from the same maker as the author "
            f"(author maker(s)={sorted(author_makers)}, reviewer={[(r.model, r.maker) for r in same_maker_reviews]}). "
            "A review by a model from a different maker is required.",
            file=sys.stderr,
        )
        return 1

    if scope.pr_draft:
        print(
            f"G1 PASS (draft): author maker(s)={', '.join(sorted(author_makers))} validated. "
            f"Before marking ready for review, record a cross-maker review (maker not in "
            f"{sorted(disallowed_makers)}) via a PR comment/review containing:\n"
            "  Reviewed-by-model: <model-from-different-maker>\n"
            "  Review-verdict: approve"
        )
        return 0

    stale_note = (
        f" (ignored stale review(s) for older head: {[r.model for r in stale_reviews]})"
        if stale_reviews
        else ""
    )
    print(
        f"G1 FAIL: no approving cross-maker review found for author maker(s) "
        f"{sorted(author_makers)}{stale_note}. Post a PR review or comment with:\n"
        "  Reviewed-by-model: <model-from-different-maker>\n"
        "  Review-verdict: approve",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
