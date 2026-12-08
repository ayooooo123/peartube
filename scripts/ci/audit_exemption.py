"""Shared rebase-proof cutoff, outside-author detection, and model/maker mapping for audit gates.

All four audit gates (G1, G2, G3, G12) use this module to decide whether a pull request or commit
is exempt from new-code enforcement:

1. PRs created before the gate merged into the base branch are exempt (pr.created_at < cutoff).
   A rebase changes commit SHAs and committer dates, but never changes pr.created_at.
2. PRs opened by dependency bots (login ending in "[bot]") are exempt.
3. Per-commit checks skip commits from bots, commits from outside authors (whose GitHub login
   differs from the PR author's login at runtime), and commits whose author date predates the
   cutoff. Committer dates are never used.
4. Mixed PRs (for example, an upstream sync plus a local commit) limit G2/G3 regression checks to
   files touched by the in-scope commits.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# Fallback cutoff used only while the gate workflow itself is not yet on the base branch.
# Once merged, effective_cutoff() reads the commit date that added audit-gates.yml to base.
DEFAULT_CUTOFF_ISO = "2026-12-08T14:00:00Z"
WORKFLOW_RELPATH = ".github/workflows/audit-gates.yml"

HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
TRAILER_LINE_RE = re.compile(r"^([A-Za-z][A-Za-z0-9-]*):\s*(.+?)\s*$")
LEAD_MODEL_RE = re.compile(r"^\s*(?:[-*]\s*)?Lead[- ]model\s*:\s*`?([^`\r\n]+?)`?\s*$", re.IGNORECASE | re.MULTILINE)
REVIEWED_BY_RE = re.compile(r"^\s*(?:[-*]\s*)?Reviewed-by-model\s*:\s*`?([^`\r\n]+?)`?\s*$", re.IGNORECASE | re.MULTILINE)
REVIEW_VERDICT_RE = re.compile(r"^\s*(?:[-*]\s*)?Review-verdict\s*:\s*`?([^`\r\n]+?)`?\s*$", re.IGNORECASE | re.MULTILINE)
REVIEW_HEAD_RE = re.compile(r"^\s*(?:[-*]\s*)?Review-head\s*:\s*`?([0-9a-fA-F]{7,40})`?\s*$", re.IGNORECASE | re.MULTILINE)

# Maps lowercase model name prefixes/tokens to canonical maker names.
MAKER_PREFIXES: tuple[tuple[str, str], ...] = (
    ("anthropic/", "anthropic"),
    ("claude", "anthropic"),
    ("opus", "anthropic"),
    ("sonnet", "anthropic"),
    ("haiku", "anthropic"),
    ("fable", "anthropic"),
    ("google/", "google"),
    ("gemini", "google"),
    ("neon", "google"),
    ("gemma", "google"),
    ("openai/", "openai"),
    ("gpt", "openai"),
    ("codex", "openai"),
    ("o1", "openai"),
    ("o3", "openai"),
    ("o4", "openai"),
    ("sol", "openai"),
    ("terra", "openai"),
    ("astra", "openai"),
    ("deepseek", "deepseek"),
    ("e2ee-deepseek", "deepseek"),
    ("z-ai/", "zhipu"),
    ("zhipu/", "zhipu"),
    ("glm", "zhipu"),
    ("xai/", "xai"),
    ("x-ai/", "xai"),
    ("grok", "xai"),
    ("meta/", "meta"),
    ("llama", "meta"),
    ("mistral", "mistral"),
    ("codestral", "mistral"),
    ("devstral", "mistral"),
    ("alibaba/", "alibaba"),
    ("qwen", "alibaba"),
)

PLACEHOLDER_VALUES = {
    "",
    "none",
    "n/a",
    "na",
    "tbd",
    "todo",
    "unknown",
    "<model>",
    "<model-name>",
    "<name>",
}


def strip_html_comments(text: str) -> str:
    return HTML_COMMENT_RE.sub("", text or "")


def normalize_model_name(raw: str) -> str:
    value = raw.strip().strip("`\"'")
    # Drop trailing parenthetical notes like "gemini-4-neon (high effort)".
    if " (" in value and value.endswith(")"):
        value = value.split(" (", 1)[0].strip()
    return value


def model_maker(raw: str) -> str | None:
    """Return canonical maker name for a model string, or None if unrecognized."""
    name = normalize_model_name(raw).lower()
    if not name or name in PLACEHOLDER_VALUES or name.startswith("<") or name.endswith(">"):
        return None
    if name == "human" or name.startswith("human/") or name.startswith("human-"):
        return "human"
    for prefix, maker in MAKER_PREFIXES:
        if name == prefix or name.startswith(prefix):
            # Guard short prefixes like "o1"/"o3"/"o4"/"sol" against unrelated words.
            if prefix in ("o1", "o3", "o4", "sol"):
                rest = name[len(prefix):]
                if rest and rest[0] not in ("-", ".", "_", "/", " "):
                    continue
            return maker
    return None


def is_flash_model(raw: str) -> bool:
    name = normalize_model_name(raw).lower()
    return "flash" in name


def parse_iso_utc(value: str) -> datetime:
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def run_git(root: Path, args: list[str], check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        ["git", *args],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc


def effective_cutoff(
    root: Path,
    base: str | None,
    workflow_relpath: str = WORKFLOW_RELPATH,
    cutoff_override: str | None = None,
) -> tuple[datetime, str]:
    """Return (cutoff_datetime, source_description).

    After audit-gates.yml merges to base, uses the commit timestamp that added it to base.
    Before merge (on the gate's own PR), falls back to DEFAULT_CUTOFF_ISO so the gate is active
    on its own PR while grandfathering PRs opened earlier.
    """
    if cutoff_override:
        return parse_iso_utc(cutoff_override), f"explicit override ({cutoff_override})"
    if base:
        proc = run_git(
            root,
            ["log", "--diff-filter=A", "--format=%cI", "-1", base, "--", workflow_relpath],
            check=False,
        )
        added_iso = proc.stdout.strip().splitlines()[0].strip() if proc.stdout.strip() else ""
        if proc.returncode == 0 and added_iso:
            return parse_iso_utc(added_iso), f"{workflow_relpath} added on base ({added_iso})"
    return parse_iso_utc(DEFAULT_CUTOFF_ISO), f"default cutoff ({DEFAULT_CUTOFF_ISO})"


def github_api_get(url: str, token: str | None) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "peartube-audit-gates",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def github_api_paginate(url: str, token: str | None) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    page = 1
    sep = "&" if "?" in url else "?"
    while True:
        page_url = f"{url}{sep}per_page=100&page={page}"
        batch = github_api_get(page_url, token)
        if not isinstance(batch, list) or not batch:
            break
        items.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return items


def parse_trailers(commit_message: str) -> dict[str, list[str]]:
    """Extract git trailers from the final paragraph of a commit message."""
    lines = commit_message.rstrip().splitlines()
    trailers: dict[str, list[str]] = {}
    if not lines:
        return trailers

    # Walk backwards over the final trailer block (skipping trailing blank lines and git comments).
    block: list[str] = []
    for line in reversed(lines):
        stripped = line.strip()
        if not stripped:
            if block:
                break
            continue
        if stripped.startswith("#"):
            continue
        if TRAILER_LINE_RE.match(stripped):
            block.append(stripped)
        elif block:
            # Stop once we hit non-trailer body text above the trailer block.
            break
        else:
            # Final line is not a trailer -> no trailer block.
            break

    for line in reversed(block):
        match = TRAILER_LINE_RE.match(line)
        if match:
            key = match.group(1).lower()
            val = match.group(2).strip()
            trailers.setdefault(key, []).append(val)
    return trailers


def extract_lead_models_from_body(body: str) -> list[str]:
    cleaned = strip_html_comments(body)
    found: list[str] = []
    for match in LEAD_MODEL_RE.finditer(cleaned):
        raw = match.group(1).strip()
        for part in re.split(r"[,;]", raw):
            norm = normalize_model_name(part)
            if norm:
                found.append(norm)
    return found


def is_bot_identity(login: str | None, name: str | None = None, email: str | None = None) -> bool:
    for value in (login, name):
        if value and value.strip().lower().endswith("[bot]"):
            return True
    if email and "[bot]@" in email.strip().lower():
        return True
    return False


@dataclass
class CommitInfo:
    sha: str
    subject: str
    message: str
    author_date: datetime
    author_name: str
    author_email: str
    author_login: str | None
    trailers: dict[str, list[str]] = field(default_factory=dict)
    skip_reason: str | None = None


@dataclass
class PrScope:
    is_pr: bool
    pr_number: int | None
    pr_created_at: datetime | None
    pr_author_login: str | None
    pr_draft: bool
    pr_body: str
    pr_additions: int
    base_sha: str
    head_sha: str
    cutoff: datetime
    cutoff_source: str
    exempt_reason: str | None
    commits: list[CommitInfo]
    in_scope_commits: list[CommitInfo]
    skipped_commits: list[CommitInfo]
    in_scope_files: set[str] | None  # None means all files are in scope (non-PR or no outside skips)
    repo_full_name: str | None = None
    api_url: str | None = None

    @property
    def all_commits_exempt(self) -> bool:
        return bool(self.commits) and not self.in_scope_commits


def load_git_commits(root: Path, base: str, head: str) -> list[CommitInfo]:
    """Read non-merge commits in base..head using commit author dates (never committer dates)."""
    fmt = "%H%x1f%aI%x1f%an%x1f%ae%x1f%s%x1f%B%x1e"
    proc = run_git(root, ["rev-list", "--no-merges", "--reverse", f"--format={fmt}", f"{base}..{head}"])
    commits: list[CommitInfo] = []
    for record in proc.stdout.split("\x1e"):
        record = record.strip("\r\n")
        if not record:
            continue
        # rev-list prepends "commit <sha>\n" before the format string.
        if record.startswith("commit "):
            _, _, record = record.partition("\n")
        parts = record.split("\x1f")
        if len(parts) < 6:
            continue
        sha, author_iso, author_name, author_email, subject, body = parts[:6]
        commits.append(
            CommitInfo(
                sha=sha.strip(),
                subject=subject.strip(),
                message=body,
                author_date=parse_iso_utc(author_iso.strip()),
                author_name=author_name.strip(),
                author_email=author_email.strip(),
                author_login=None,
                trailers=parse_trailers(body),
            )
        )
    return commits


def compute_diff_additions(root: Path, base: str, head: str) -> int:
    proc = run_git(root, ["diff", "--numstat", f"{base}...{head}"], check=False)
    total = 0
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 3 and parts[0].isdigit():
            total += int(parts[0])
    return total


def files_touched_by_commits(root: Path, shas: list[str]) -> set[str]:
    touched: set[str] = set()
    for sha in shas:
        proc = run_git(root, ["show", "--name-only", "--pretty=format:", sha], check=False)
        for line in proc.stdout.splitlines():
            path = line.strip()
            if path:
                touched.add(os.path.normpath(path).replace("\\", "/"))
    return touched


def evaluate_pr_scope(
    root: Path,
    base: str | None = None,
    head: str = "HEAD",
    *,
    event_path: str | None = None,
    token: str | None = None,
    pr_created_at_override: str | None = None,
    pr_author_override: str | None = None,
    pr_draft_override: bool | None = None,
    pr_body_override: str | None = None,
    commits_json_override: str | None = None,
    cutoff_override: str | None = None,
    workflow_relpath: str = WORKFLOW_RELPATH,
) -> PrScope:
    event: dict[str, Any] = {}
    if event_path and Path(event_path).is_file():
        event = json.loads(Path(event_path).read_text(encoding="utf-8"))

    pr = event.get("pull_request")
    repo_full_name = os.environ.get("GITHUB_REPOSITORY") or (event.get("repository") or {}).get("full_name")
    api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")

    # Refresh live PR object from GitHub API when possible so re-runs see updated body/draft state.
    if pr and token and repo_full_name and pr.get("number"):
        try:
            pr = github_api_get(f"{api_url}/repos/{repo_full_name}/pulls/{pr['number']}", token)
        except (urllib.error.URLError, OSError, ValueError) as exc:
            print(f"audit_exemption: warning: could not refresh PR via API ({exc}); using event payload", file=sys.stderr)

    is_pr = bool(pr) or any(
        x is not None for x in (pr_created_at_override, pr_author_override, pr_draft_override, pr_body_override)
    )
    pr_number = int(pr["number"]) if pr and pr.get("number") is not None else None
    pr_created_raw = pr_created_at_override or (pr.get("created_at") if pr else None)
    pr_created_at = parse_iso_utc(pr_created_raw) if pr_created_raw else None
    pr_author_login = pr_author_override or ((pr.get("user") or {}).get("login") if pr else None)
    pr_draft = pr_draft_override if pr_draft_override is not None else bool(pr.get("draft")) if pr else False
    pr_body = pr_body_override if pr_body_override is not None else (pr.get("body") or "" if pr else "")

    base_ref = base or ((pr.get("base") or {}).get("sha") if pr else None) or event.get("before") or ""
    head_ref = head or ((pr.get("head") or {}).get("sha") if pr else None) or "HEAD"
    head_sha = run_git(root, ["rev-parse", head_ref]).stdout.strip()
    base_sha = run_git(root, ["rev-parse", base_ref]).stdout.strip() if base_ref else ""

    cutoff, cutoff_source = effective_cutoff(root, base_sha or None, workflow_relpath, cutoff_override)

    exempt_reason: str | None = None
    if pr_author_login and is_bot_identity(pr_author_login):
        exempt_reason = f"PR author '{pr_author_login}' is a bot"
    elif pr_created_at is not None and pr_created_at < cutoff:
        exempt_reason = (
            f"PR created at {pr_created_at.isoformat()} before gate cutoff "
            f"{cutoff.isoformat()} ({cutoff_source})"
        )

    commits = load_git_commits(root, base_sha, head_sha) if base_sha else []

    # Attach GitHub author logins from commits_json_override or GitHub API.
    api_commits: list[dict[str, Any]] = []
    if commits_json_override:
        api_commits = json.loads(Path(commits_json_override).read_text(encoding="utf-8"))
    elif pr_number and repo_full_name and token:
        try:
            api_commits = github_api_paginate(
                f"{api_url}/repos/{repo_full_name}/pulls/{pr_number}/commits",
                token,
            )
        except (urllib.error.URLError, OSError, ValueError) as exc:
            print(f"audit_exemption: warning: could not fetch PR commits via API ({exc})", file=sys.stderr)

    login_by_sha: dict[str, str | None] = {}
    for entry in api_commits:
        sha = entry.get("sha")
        if sha:
            author_obj = entry.get("author") or {}
            login_by_sha[sha] = author_obj.get("login")

    in_scope: list[CommitInfo] = []
    skipped: list[CommitInfo] = []
    for commit in commits:
        commit.author_login = login_by_sha.get(commit.sha)
        if is_bot_identity(commit.author_login, commit.author_name, commit.author_email):
            commit.skip_reason = f"bot commit ({commit.author_login or commit.author_name})"
            skipped.append(commit)
        elif (
            pr_author_login
            and commit.author_login
            and commit.author_login.lower() != pr_author_login.lower()
        ):
            commit.skip_reason = f"outside author '{commit.author_login}' != PR author '{pr_author_login}'"
            skipped.append(commit)
        elif commit.author_date < cutoff:
            commit.skip_reason = (
                f"author date {commit.author_date.isoformat()} predates cutoff {cutoff.isoformat()}"
            )
            skipped.append(commit)
        else:
            in_scope.append(commit)

    in_scope_files: set[str] | None = None
    if is_pr and skipped and in_scope:
        # Mixed PR (for example, upstream commits + local commits): only gate files touched by in-scope commits.
        in_scope_files = files_touched_by_commits(root, [c.sha for c in in_scope])

    pr_additions = (
        int(pr["additions"])
        if pr and isinstance(pr.get("additions"), int)
        else (compute_diff_additions(root, base_sha, head_sha) if base_sha else 0)
    )

    return PrScope(
        is_pr=is_pr,
        pr_number=pr_number,
        pr_created_at=pr_created_at,
        pr_author_login=pr_author_login,
        pr_draft=pr_draft,
        pr_body=pr_body,
        pr_additions=pr_additions,
        base_sha=base_sha,
        head_sha=head_sha,
        cutoff=cutoff,
        cutoff_source=cutoff_source,
        exempt_reason=exempt_reason,
        commits=commits,
        in_scope_commits=in_scope,
        skipped_commits=skipped,
        in_scope_files=in_scope_files,
        repo_full_name=repo_full_name,
        api_url=api_url,
    )
