#!/usr/bin/env python3
"""G1 CI gate: verify an exact-head cross-maker review record on pull requests.

What G1 proves (and its trust boundary):
- G1 checks that a review record names the exact 40-char head SHA (and matching GitHub review
  `commit_id` on PR reviews) and a declared reviewer maker that differs from EVERY declared author
  maker (`Lead-model:` and `Model:` trailers across all commits on a non-exempt PR).
- It cannot prove who wrote the record. The maintainer's merge is the trust boundary.
- Dismissed and pending GitHub reviews are ignored completely.
- Rejections are head-scoped: a rejection counts only for the exact head SHA it names, so a
  rejection on an older head does not block a newer head.
- Approvals without an exact 40-char `Review-head` fail (including on drafts, distinguishing
  "no review yet" from an invalid headless/malformed review).
- Reviews and comments are ordered chronologically by timestamp so the latest exact-head verdict
  per reviewer model wins across both surfaces.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_exemption import (
    REVIEW_HEAD_RE,
    REVIEW_VERDICT_RE,
    REVIEWED_BY_RE,
    evaluate_pr_scope,
    extract_lead_models_from_body,
    github_api_paginate,
    model_maker,
    normalize_model_name,
    parse_iso_utc,
    strip_html_comments,
)

APPROVE_VERDICTS = {"approve", "approved", "pass", "passed", "lgtm", "accept", "accepted"}
REJECT_VERDICTS = {"reject", "rejected", "fail", "failed", "changes_requested", "request_changes", "block"}
EPOCH_ZERO = datetime(1970, 1, 1, tzinfo=timezone.utc)


@dataclass
class ReviewEntry:
    source: str
    model: str
    maker: str | None
    approved: bool
    rejected: bool
    timestamp: datetime
    head_status: str  # "exact", "missing_head", "invalid_head", "stale_head", "stale_commit_id", "missing_commit_id"


def parse_timestamp(raw: str | None) -> datetime:
    if not raw:
        return EPOCH_ZERO
    try:
        return parse_iso_utc(raw)
    except ValueError:
        return EPOCH_ZERO


def parse_review_text(
    text: str,
    source: str,
    head_sha: str,
    *,
    timestamp_raw: str | None = None,
    github_review_state: str | None = None,
    review_commit_id: str | None = None,
    is_github_review: bool = False,
) -> list[ReviewEntry]:
    gh_state = (github_review_state or "").upper()
    if is_github_review and gh_state in ("DISMISSED", "PENDING"):
        return []

    cleaned = strip_html_comments(text)
    models = [normalize_model_name(m.group(1)) for m in REVIEWED_BY_RE.finditer(cleaned)]
    if not models:
        return []

    verdict_match = REVIEW_VERDICT_RE.search(cleaned)
    verdict = verdict_match.group(1).strip().lower() if verdict_match else ""

    if verdict in REJECT_VERDICTS or gh_state == "CHANGES_REQUESTED":
        approved, rejected = False, True
    elif verdict in APPROVE_VERDICTS or (not verdict and gh_state == "APPROVED"):
        approved, rejected = True, False
    else:
        approved, rejected = False, False

    head_lower = head_sha.lower()
    head_match = REVIEW_HEAD_RE.search(cleaned)
    if not head_match:
        head_status = "missing_head"
    else:
        cited = head_match.group(1).lower()
        if len(cited) != 40:
            head_status = "invalid_head"
        elif cited != head_lower:
            head_status = "stale_head"
        elif is_github_review:
            if not review_commit_id:
                head_status = "missing_commit_id"
            elif review_commit_id.lower() != head_lower:
                head_status = "stale_commit_id"
            else:
                head_status = "exact"
        else:
            head_status = "exact"

    ts = parse_timestamp(timestamp_raw)
    return [
        ReviewEntry(
            source=source,
            model=model,
            maker=model_maker(model),
            approved=approved,
            rejected=rejected,
            timestamp=ts,
            head_status=head_status,
        )
        for model in models
    ]


def collect_reviews(
    scope,
    token: str | None,
    reviews_json_override: str | None = None,
) -> list[ReviewEntry]:
    entries: list[ReviewEntry] = []

    if reviews_json_override:
        raw_list = json.loads(Path(reviews_json_override).read_text(encoding="utf-8"))
        for idx, item in enumerate(raw_list):
            is_gh_rev = bool(item.get("is_review") or "commit_id" in item or "state" in item)
            ts_raw = item.get("submitted_at") or item.get("updated_at") or item.get("created_at")
            entries.extend(
                parse_review_text(
                    item.get("body") or "",
                    source=item.get("source") or f"review[{idx}]",
                    head_sha=scope.head_sha,
                    timestamp_raw=ts_raw,
                    github_review_state=item.get("state"),
                    review_commit_id=item.get("commit_id"),
                    is_github_review=is_gh_rev,
                )
            )
        entries.sort(key=lambda e: (e.timestamp, e.source))
        return entries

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
                        timestamp_raw=rev.get("submitted_at"),
                        github_review_state=rev.get("state"),
                        review_commit_id=rev.get("commit_id"),
                        is_github_review=True,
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
                        timestamp_raw=comment.get("updated_at") or comment.get("created_at"),
                        is_github_review=False,
                    )
                )
        except (urllib.error.URLError, OSError, ValueError) as exc:
            print(f"G1 warning: could not fetch PR comments ({exc})", file=sys.stderr)

    entries.sort(key=lambda e: (e.timestamp, e.source))
    return entries


def main() -> int:
    parser = argparse.ArgumentParser(description="G1: verify exact-head cross-maker review attestation.")
    parser.add_argument("--repo-dir", help="Target git repo checkout to inspect (default: script repo root).")
    parser.add_argument("--base", help="Base revision or SHA (e.g. HEAD^1 in a merge-commit checkout).")
    parser.add_argument("--head", default=None, help="Exact PR head SHA (defaults to pull_request.head.sha from event, never merge HEAD).")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"))
    parser.add_argument("--pr-created-at", help="Override PR created_at ISO timestamp.")
    parser.add_argument("--pr-author", help="Override PR author login.")
    parser.add_argument("--pr-draft", choices=["true", "false"], help="Override PR draft flag.")
    parser.add_argument("--pr-body-file", help="Override PR body from file.")
    parser.add_argument("--commits-json", help="Override PR commits API JSON.")
    parser.add_argument("--reviews-json", help="Override PR reviews/comments JSON (for tests).")
    parser.add_argument("--cutoff", help="Override cutoff ISO timestamp.")
    args = parser.parse_args()

    root = Path(args.repo_dir).resolve() if args.repo_dir else Path(__file__).resolve().parents[2]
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
        allow_commit_date_skip=False,
    )

    if scope.exempt_reason:
        print(f"G1 SKIP: {scope.exempt_reason}.")
        return 0
    if scope.all_commits_exempt:
        print(f"G1 PASS: all {len(scope.commits)} commit(s) are exempt (authenticated outside author or bot).")
        return 0

    lead_models = extract_lead_models_from_body(scope.pr_body)
    # Build author_makers from EVERY declared author on a non-exempt PR (including exempt/outside commits).
    commit_models = [
        m for c in scope.commits for m in c.trailers.get("model", [])
    ]

    lead_makers = {model_maker(m) for m in lead_models if model_maker(m)}
    commit_makers = {model_maker(m) for m in commit_models if model_maker(m)}
    author_makers = lead_makers | commit_makers

    if not author_makers:
        print(
            "G1 FAIL: cannot determine declared author maker. Add 'Lead-model: <model>' to the PR body "
            "and 'Model: <model>' trailers to commits.",
            file=sys.stderr,
        )
        return 1

    reviews = collect_reviews(scope, token, reviews_json_override=args.reviews_json)
    # Filter stale-head records before validating reviewer makers so a stale rejection on an older
    # head with an unrecognized model cannot block a newer head; keep validation for current and
    # malformed (missing/invalid head) records.
    unknown_reviews = [
        r for r in reviews if r.head_status not in ("stale_head", "stale_commit_id") and not r.maker
    ]
    if unknown_reviews:
        print(
            "G1 FAIL: unrecognized reviewer model(s): "
            + ", ".join(f"{r.model!r} in {r.source}" for r in unknown_reviews),
            file=sys.stderr,
        )
        return 1

    # Chronologically ordered across both PR reviews and comments; latest exact-head record per model wins.
    latest_exact_by_model: dict[str, ReviewEntry] = {}
    latest_any_by_model: dict[str, ReviewEntry] = {}
    for entry in reviews:
        key = entry.model.lower()
        latest_any_by_model[key] = entry
        if entry.head_status == "exact":
            latest_exact_by_model[key] = entry

    # Disallow EVERY declared author maker (including mixed-maker and outside-author commits).
    disallowed_makers = author_makers

    valid_cross_maker: list[ReviewEntry] = []
    same_maker_reviews: list[ReviewEntry] = []
    rejected_reviews: list[ReviewEntry] = []
    invalid_head_reviews: list[ReviewEntry] = []
    stale_head_reviews: list[ReviewEntry] = []

    for entry in latest_exact_by_model.values():
        if entry.rejected:
            rejected_reviews.append(entry)
        elif entry.approved:
            if entry.maker in disallowed_makers:
                same_maker_reviews.append(entry)
            else:
                valid_cross_maker.append(entry)

    for key, entry in latest_any_by_model.items():
        if key in latest_exact_by_model:
            continue
        if entry.approved:
            if entry.head_status in ("missing_head", "invalid_head", "missing_commit_id"):
                invalid_head_reviews.append(entry)
            elif entry.head_status in ("stale_head", "stale_commit_id"):
                stale_head_reviews.append(entry)

    if rejected_reviews:
        print(
            "G1 FAIL: latest exact-head review verdict rejects or requests changes: "
            + ", ".join(f"{r.model} ({r.source})" for r in rejected_reviews),
            file=sys.stderr,
        )
        return 1

    if valid_cross_maker:
        chosen = valid_cross_maker[-1]
        print(
            f"G1 PASS: review record names exact head {scope.head_sha} and different maker "
            f"({chosen.model}, maker={chosen.maker}, {chosen.source}) for declared author maker(s) "
            f"{', '.join(sorted(author_makers))}. "
            "Note: G1 cannot prove who wrote the record; the maintainer's merge is the trust boundary."
        )
        return 0

    if same_maker_reviews:
        print(
            "G1 FAIL: review is from a declared author maker "
            f"(author maker(s)={sorted(author_makers)}, reviewer={[(r.model, r.maker) for r in same_maker_reviews]}). "
            "A review record from a maker not in author_makers is required.",
            file=sys.stderr,
        )
        return 1

    if invalid_head_reviews:
        details = ", ".join(f"{r.model} ({r.source}: {r.head_status})" for r in invalid_head_reviews)
        print(
            f"G1 FAIL: invalid review record without an exact 40-char Review-head ({details}). "
            f"Every approval must name:\n"
            f"  Reviewed-by-model: <model-from-different-maker>\n"
            f"  Review-verdict: approve\n"
            f"  Review-head: {scope.head_sha}",
            file=sys.stderr,
        )
        return 1

    if scope.pr_draft:
        stale_note = ""
        if stale_head_reviews:
            details = ", ".join(f"{r.model} ({r.source}: {r.head_status})" for r in stale_head_reviews)
            stale_note = f" (older-head review(s) superseded by current draft head: {details})"
        print(
            f"G1 PASS (draft): no review recorded yet for head {scope.head_sha}; "
            f"declared author maker(s)={', '.join(sorted(author_makers))} validated{stale_note}. "
            f"Before marking ready for review, record an exact-head review (maker not in "
            f"{sorted(disallowed_makers)}) containing:\n"
            f"  Reviewed-by-model: <model-from-different-maker>\n"
            f"  Review-verdict: approve\n"
            f"  Review-head: {scope.head_sha}\n"
            "Note: G1 checks that a review record names the exact head and a different maker. "
            "It cannot prove who wrote the record. The maintainer's merge is the trust boundary."
        )
        return 0

    bad_head_note = ""
    if stale_head_reviews:
        details = ", ".join(f"{r.model} ({r.source}: {r.head_status})" for r in stale_head_reviews)
        bad_head_note = f" (rejected stale-head approval(s): {details})"

    print(
        f"G1 FAIL: no approving exact-head cross-maker review record found for declared author maker(s) "
        f"{sorted(author_makers)} at head {scope.head_sha}{bad_head_note}. Post a review or comment with:\n"
        f"  Reviewed-by-model: <model-from-different-maker>\n"
        f"  Review-verdict: approve\n"
        f"  Review-head: {scope.head_sha}",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
