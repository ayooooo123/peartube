#!/usr/bin/env python3
"""Control and regression tests for audit gate scripts (G1, G2, G3, G12).

Runs in CI via `python3 -m unittest scripts/ci/test_audit_gates.py`.
Every test builds temporary git fixtures in a scratch directory and invokes the real gate scripts.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))

from audit_exemption import effective_cutoff, parse_iso_utc  # noqa: E402


def run_cmd(
    cmd: list[str],
    cwd: Path,
    *,
    env: dict[str, str] | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    if env:
        merged.update(env)
    proc = subprocess.run(
        cmd,
        cwd=cwd,
        env=merged,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and proc.returncode != 0:
        raise AssertionError(
            f"Command failed ({proc.returncode}): {' '.join(cmd)}\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc


def git_init(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    run_cmd(["git", "init", "-b", "main"], repo)
    run_cmd(["git", "config", "user.name", "Test Author"], repo)
    run_cmd(["git", "config", "user.email", "test@example.invalid"], repo)
    run_cmd(["git", "config", "commit.gpgsign", "false"], repo)


def git_commit(
    repo: Path,
    files: dict[str, str],
    message: str,
    *,
    author_date: str,
    committer_date: str | None = None,
    author_name: str = "Test Author",
    author_email: str = "test@example.invalid",
) -> str:
    for rel, content in files.items():
        p = repo / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        run_cmd(["git", "add", "-f", rel], repo)
    env = {
        "GIT_AUTHOR_DATE": author_date,
        "GIT_COMMITTER_DATE": committer_date or author_date,
        "GIT_AUTHOR_NAME": author_name,
        "GIT_AUTHOR_EMAIL": author_email,
        "GIT_COMMITTER_NAME": author_name,
        "GIT_COMMITTER_EMAIL": author_email,
    }
    run_cmd(["git", "commit", "--no-verify", "-m", message], repo, env=env)
    return run_cmd(["git", "rev-parse", "HEAD"], repo).stdout.strip()


def make_baseline(files: dict[str, dict[str, int]], *, gate: str = "G2", tool: str = "ast-grep") -> str:
    total = sum(sum(rm.values()) for rm in files.values())
    doc = {
        "schema_version": 1,
        "gate": gate,
        "tool": tool,
        "rules": ["no-empty-catch"],
        "total": total,
        "files": files,
    }
    return json.dumps(doc, indent=2) + "\n"


def make_ast_grep_json(findings: list[tuple[str, int, str]]) -> str:
    lines = []
    for file_path, line, rule_id in findings:
        lines.append(
            json.dumps(
                {
                    "file": file_path,
                    "ruleId": rule_id,
                    "severity": "error",
                    "message": f"Violation of {rule_id}",
                    "range": {"start": {"line": line - 1, "column": 0}},
                }
            )
        )
    return "\n".join(lines) + ("\n" if lines else "")


class AuditGatesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="audit-gates-test-"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_script(self, script_name: str, args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        return run_cmd(
            [sys.executable, str(SCRIPTS_DIR / script_name), *args],
            cwd=cwd,
            env={"GITHUB_ACTIONS": "false", "GITHUB_TOKEN": ""},
            check=False,
        )

    def _setup_gate_repo(self) -> tuple[Path, str]:
        """Create a repo with audit-gates.yml landed on main at 2026-12-08T18:00:00Z via --no-ff merge."""
        repo = self.tmp / "repo"
        git_init(repo)
        git_commit(
            repo,
            {"src/app.js": "export function ok() { return 1 }\n"},
            "Initial commit",
            author_date="2026-12-01T10:00:00Z",
        )
        run_cmd(["git", "checkout", "-b", "add-gates"], repo)
        git_commit(
            repo,
            {
                ".github/workflows/audit-gates.yml": "name: Audit Gates\n",
                ".github/baselines/g2.json": make_baseline({"src/app.js": {"no-empty-catch": 1}}),
            },
            "Add audit gates\n\nModel: gemini-4-neon",
            author_date="2026-12-08T14:00:00Z",
            committer_date="2026-12-08T14:00:00Z",
        )
        run_cmd(["git", "checkout", "main"], repo)
        run_cmd(
            ["git", "merge", "--no-ff", "--no-verify", "add-gates", "-m", "Merge audit gates"],
            repo,
            env={
                "GIT_AUTHOR_DATE": "2026-12-08T18:00:00Z",
                "GIT_COMMITTER_DATE": "2026-12-08T18:00:00Z",
            },
        )
        base_sha = run_cmd(["git", "rev-parse", "HEAD"], repo).stdout.strip()
        return repo, base_sha

    def test_first_parent_merge_cutoff_uses_merge_date_not_branch_date(self) -> None:
        repo, base_sha = self._setup_gate_repo()
        cutoff, _ = effective_cutoff(repo, base_sha)
        self.assertEqual(cutoff, parse_iso_utc("2026-12-08T18:00:00Z"))

        run_cmd(["git", "checkout", "-b", "pr-between"], repo)
        head = git_commit(
            repo,
            {"src/app.js": "export function ok() { return 2 }\n"},
            "No trailer commit",
            author_date="2026-12-08T16:00:00Z",
        )
        body = self.tmp / "body.md"
        body.write_text("No lead model\n", encoding="utf-8")

        # PR created at 16:00 (between branch 14:00 and merge 18:00) MUST grandfather.
        proc_old = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-08T16:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
            ],
            repo,
        )
        self.assertEqual(proc_old.returncode, 0, proc_old.stdout + proc_old.stderr)
        self.assertIn("G12 SKIP", proc_old.stdout)

        # PR created at 18:30 (after merge 18:00) with post-cutoff commit MUST fail G12.
        head2 = git_commit(
            repo,
            {"src/app.js": "export function ok() { return 3 }\n"},
            "Post-cutoff commit missing trailer",
            author_date="2026-12-08T18:30:00Z",
        )
        proc_new = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", head2,
                "--pr-created-at", "2026-12-08T18:30:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
            ],
            repo,
        )
        self.assertEqual(proc_new.returncode, 1, proc_new.stdout + proc_new.stderr)

    def test_g2_does_not_skip_old_author_date_on_post_cutoff_pr(self) -> None:
        """Coordinator must-fix: amending an old-author-date commit on a new PR must FAIL G2, while G12 skips it."""
        repo, base_sha = self._setup_gate_repo()
        run_cmd(["git", "checkout", "-b", "amended-old-date"], repo)
        head = git_commit(
            repo,
            {"src/app.js": "try { work() } catch (e) {}\n"},
            "Amended commit with old author date",
            author_date="2026-12-07T12:00:00Z",
            committer_date="2026-12-09T10:00:00Z",
        )
        findings_json = self.tmp / "findings.json"
        findings_json.write_text(
            make_ast_grep_json([
                ("src/app.js", 1, "no-empty-catch"),
                ("src/app.js", 2, "no-empty-catch"),
            ]),
            encoding="utf-8",
        )
        commits_json = self.tmp / "commits.json"
        commits_json.write_text(
            json.dumps([{"sha": head, "author": {"login": "maintainer"}}]),
            encoding="utf-8",
        )

        # G2 MUST FAIL even though commit author date predates cutoff.
        proc_g2 = self._run_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(repo),
                "--policy-dir", str(repo),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--input-json", str(findings_json),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
                "--commits-json", str(commits_json),
            ],
            repo,
        )
        self.assertEqual(proc_g2.returncode, 1, proc_g2.stdout + proc_g2.stderr)
        self.assertIn("baseline regression", proc_g2.stderr)

        # G12 still skips the pre-cutoff author-date commit.
        body = self.tmp / "body.md"
        body.write_text("Lead-model: gemini-4-neon\n", encoding="utf-8")
        proc_g12 = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
                "--commits-json", str(commits_json),
            ],
            repo,
        )
        self.assertEqual(proc_g12.returncode, 0, proc_g12.stdout + proc_g12.stderr)

    def test_g1_requires_exact_head_and_chronological_and_disallows_all_author_makers(self) -> None:
        """Must-fix #2 + mixed-maker + chronological ordering."""
        repo, base_sha = self._setup_gate_repo()
        run_cmd(["git", "checkout", "-b", "g1-branch"], repo)
        head_a = git_commit(
            repo,
            {"src/a.js": "export const a = 1\n"},
            "Commit A\n\nModel: gemini-4-neon",
            author_date="2026-12-09T10:00:00Z",
        )
        head_b = git_commit(
            repo,
            {"src/b.js": "export const b = 2\n"},
            "Commit B\n\nModel: claude-opus-5-5",
            author_date="2026-12-09T10:05:00Z",
        )
        body = self.tmp / "pr-body.md"
        body.write_text("Lead-model: gemini-4-neon\n", encoding="utf-8")

        def run_g1(reviews: list[dict], *, draft: str = "false") -> subprocess.CompletedProcess[str]:
            rev_file = self.tmp / "reviews.json"
            rev_file.write_text(json.dumps(reviews), encoding="utf-8")
            return self._run_script(
                "check_cross_maker_review.py",
                [
                    "--repo-dir", str(repo),
                    "--base", base_sha,
                    "--head", head_b,
                    "--pr-created-at", "2026-12-09T10:00:00Z",
                    "--pr-author", "maintainer",
                    "--pr-draft", draft,
                    "--pr-body-file", str(body),
                    "--reviews-json", str(rev_file),
                ],
                repo,
            )

        # 1. Headless approval on head A, now at head B -> MUST FAIL.
        r1 = run_g1([{
            "source": "PR review #1",
            "state": "APPROVED",
            "commit_id": head_a,
            "submitted_at": "2026-12-09T10:02:00Z",
            "body": "Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\n",
        }])
        self.assertEqual(r1.returncode, 1, r1.stdout + r1.stderr)
        self.assertIn("missing_head", r1.stderr)

        # 2. Explicit stale Review-head (head A) at head B -> MUST FAIL.
        r2 = run_g1([{
            "source": "PR comment #2",
            "created_at": "2026-12-09T10:03:00Z",
            "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_a}\n",
        }])
        self.assertEqual(r2.returncode, 1, r2.stdout + r2.stderr)
        self.assertIn("stale_head", r2.stderr)

        # 3. GitHub review with matching Review-head text for head B, but stale commit_id = head A -> MUST FAIL.
        r3 = run_g1([{
            "source": "PR review #3",
            "state": "APPROVED",
            "commit_id": head_a,
            "submitted_at": "2026-12-09T10:06:00Z",
            "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_b}\n",
        }])
        self.assertEqual(r3.returncode, 1, r3.stdout + r3.stderr)
        self.assertIn("stale_commit_id", r3.stderr)

        # 4. Short SHA in Review-head -> MUST FAIL.
        r4 = run_g1([{
            "source": "PR comment #4",
            "created_at": "2026-12-09T10:06:00Z",
            "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_b[:10]}\n",
        }])
        self.assertEqual(r4.returncode, 1, r4.stdout + r4.stderr)

        # 5. Mixed-maker PR (Google + Anthropic commits): Anthropic reviewer MUST FAIL.
        r5 = run_g1([{
            "source": "PR review #5",
            "state": "APPROVED",
            "commit_id": head_b,
            "submitted_at": "2026-12-09T10:07:00Z",
            "body": f"Reviewed-by-model: claude-sonnet-4-5\nReview-verdict: approve\nReview-head: {head_b}\n",
        }])
        self.assertEqual(r5.returncode, 1, r5.stdout + r5.stderr)
        self.assertIn("declared author maker", r5.stderr)

        # 6. Exact 40-char Review-head + matching commit_id from OpenAI reviewer -> PASS.
        r6 = run_g1([{
            "source": "PR review #6",
            "state": "APPROVED",
            "commit_id": head_b,
            "submitted_at": "2026-12-09T10:08:00Z",
            "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_b}\n",
        }])
        self.assertEqual(r6.returncode, 0, r6.stdout + r6.stderr)

        # 7. Chronological ordering: earlier approve review + later reject comment -> MUST FAIL.
        r7 = run_g1([
            {
                "source": "PR comment #7b",
                "created_at": "2026-12-09T10:20:00Z",
                "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: reject\nReview-head: {head_b}\n",
            },
            {
                "source": "PR review #7a",
                "state": "APPROVED",
                "commit_id": head_b,
                "submitted_at": "2026-12-09T10:10:00Z",
                "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_b}\n",
            },
        ])
        self.assertEqual(r7.returncode, 1, r7.stdout + r7.stderr)
        self.assertIn("rejects or requests changes", r7.stderr)

        # 8. Chronological ordering: earlier reject comment + later exact-head approve review -> PASS.
        r8 = run_g1([
            {
                "source": "PR review #8b",
                "state": "APPROVED",
                "commit_id": head_b,
                "submitted_at": "2026-12-09T10:30:00Z",
                "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: approve\nReview-head: {head_b}\n",
            },
            {
                "source": "PR comment #8a",
                "created_at": "2026-12-09T10:10:00Z",
                "body": f"Reviewed-by-model: gpt-6.2-sol\nReview-verdict: reject\nReview-head: {head_b}\n",
            },
        ])
        self.assertEqual(r8.returncode, 0, r8.stdout + r8.stderr)

    def test_baseline_ratchet_runs_before_exemptions_and_fails_closed(self) -> None:
        """Must-fix #4: pre-cutoff PRs, bot PRs, and corrupt baselines cannot bypass the ratchet."""
        repo, base_sha = self._setup_gate_repo()
        run_cmd(["git", "checkout", "-b", "inflate-baseline"], repo)
        head = git_commit(
            repo,
            {".github/baselines/g2.json": make_baseline({"src/app.js": {"no-empty-catch": 2}})},
            "Inflate baseline",
            author_date="2026-12-07T10:00:00Z",
        )
        findings_json = self.tmp / "empty.json"
        findings_json.write_text("", encoding="utf-8")

        # Pre-cutoff grandfathered PR inflating baseline -> MUST FAIL (rc=1).
        proc_old = self._run_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(repo),
                "--policy-dir", str(repo),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--input-json", str(findings_json),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-07T10:00:00Z",
                "--pr-author", "maintainer",
            ],
            repo,
        )
        self.assertEqual(proc_old.returncode, 1, proc_old.stdout + proc_old.stderr)
        self.assertIn("baseline file .github/baselines/g2.json grew", proc_old.stderr)

        # Authenticated bot PR inflating baseline -> MUST FAIL (rc=1).
        proc_bot = self._run_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(repo),
                "--policy-dir", str(repo),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--input-json", str(findings_json),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "dependabot[bot]",
            ],
            repo,
        )
        self.assertEqual(proc_bot.returncode, 1, proc_bot.stdout + proc_bot.stderr)

        # Tampered total mismatch -> MUST FAIL CLOSED (rc=2).
        tampered = json.loads(make_baseline({"src/app.js": {"no-empty-catch": 1}}))
        tampered["total"] = 99
        head_bad = git_commit(
            repo,
            {".github/baselines/g2.json": json.dumps(tampered) + "\n"},
            "Tamper total",
            author_date="2026-12-09T10:00:00Z",
        )
        proc_bad = self._run_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(repo),
                "--policy-dir", str(repo),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--input-json", str(findings_json),
                "--base", base_sha,
                "--head", head_bad,
                "--pr-created-at", "2026-12-07T10:00:00Z",
                "--pr-author", "maintainer",
            ],
            repo,
        )
        self.assertEqual(proc_bad.returncode, 2, proc_bad.stdout + proc_bad.stderr)
        self.assertIn("total mismatch", proc_bad.stderr)

    def test_unauthenticated_bot_rejected_and_conflict_merge_in_scope(self) -> None:
        """Must-fix #6: fake[bot] git author with null login is NOT exempt; conflict merge stays in scope."""
        repo, base_sha = self._setup_gate_repo()
        run_cmd(["git", "checkout", "-b", "fake-bot"], repo)
        head = git_commit(
            repo,
            {"src/app.js": "export const x = 1\n"},
            "Pretend to be a bot",
            author_date="2026-12-09T10:00:00Z",
            author_name="fake[bot]",
            author_email="fake[bot]@users.noreply.github.com",
        )
        commits_null = self.tmp / "commits-null.json"
        commits_null.write_text(json.dumps([{"sha": head, "author": None}]), encoding="utf-8")
        body = self.tmp / "body.md"
        body.write_text("Lead-model: gemini-4-neon\n", encoding="utf-8")

        # Null login with [bot] git author metadata MUST FAIL G12.
        proc_fake = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
                "--commits-json", str(commits_null),
            ],
            repo,
        )
        self.assertEqual(proc_fake.returncode, 1, proc_fake.stdout + proc_fake.stderr)

        # Authenticated GitHub login dependabot[bot] MUST PASS G12.
        commits_bot = self.tmp / "commits-bot.json"
        commits_bot.write_text(
            json.dumps([{"sha": head, "author": {"login": "dependabot[bot]"}}]),
            encoding="utf-8",
        )
        proc_real_bot = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
                "--commits-json", str(commits_bot),
            ],
            repo,
        )
        self.assertEqual(proc_real_bot.returncode, 0, proc_real_bot.stdout + proc_real_bot.stderr)

        # Clean merge vs conflict-resolution merge commits.
        run_cmd(["git", "checkout", "main"], repo)
        run_cmd(["git", "checkout", "-b", "side-clean"], repo)
        git_commit(
            repo,
            {"src/side.js": "export const s = 1\n"},
            "Side clean\n\nModel: gemini-4-neon",
            author_date="2026-12-09T11:00:00Z",
        )
        run_cmd(["git", "checkout", "main"], repo)
        run_cmd(["git", "checkout", "-b", "pr-clean-merge"], repo)
        git_commit(
            repo,
            {"src/other.js": "export const o = 1\n"},
            "Own change\n\nModel: gemini-4-neon",
            author_date="2026-12-09T11:05:00Z",
        )
        run_cmd(
            ["git", "merge", "--no-ff", "--no-verify", "side-clean", "-m", "Clean merge without trailer"],
            repo,
            env={
                "GIT_AUTHOR_DATE": "2026-12-09T11:10:00Z",
                "GIT_COMMITTER_DATE": "2026-12-09T11:10:00Z",
            },
        )
        clean_head = run_cmd(["git", "rev-parse", "HEAD"], repo).stdout.strip()
        proc_clean = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", clean_head,
                "--pr-created-at", "2026-12-09T11:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
            ],
            repo,
        )
        self.assertEqual(proc_clean.returncode, 0, proc_clean.stdout + proc_clean.stderr)

        # Conflict-resolution merge commit WITHOUT trailer -> MUST FAIL G12.
        run_cmd(["git", "checkout", "main"], repo)
        run_cmd(["git", "checkout", "-b", "side-conflict"], repo)
        git_commit(
            repo,
            {"src/app.js": "export function ok() { return 10 }\n"},
            "Side edit\n\nModel: gemini-4-neon",
            author_date="2026-12-09T12:00:00Z",
        )
        run_cmd(["git", "checkout", "main"], repo)
        run_cmd(["git", "checkout", "-b", "pr-conflict-merge"], repo)
        git_commit(
            repo,
            {"src/app.js": "export function ok() { return 20 }\n"},
            "PR edit\n\nModel: gemini-4-neon",
            author_date="2026-12-09T12:05:00Z",
        )
        merge_proc = run_cmd(["git", "merge", "side-conflict"], repo, check=False)
        self.assertNotEqual(merge_proc.returncode, 0)
        (repo / "src/app.js").write_text("export function ok() { return 30 }\n", encoding="utf-8")
        run_cmd(["git", "add", "src/app.js"], repo)
        run_cmd(
            ["git", "commit", "--no-verify", "-m", "Resolve conflict without trailer"],
            repo,
            env={
                "GIT_AUTHOR_DATE": "2026-12-09T12:10:00Z",
                "GIT_COMMITTER_DATE": "2026-12-09T12:10:00Z",
            },
        )
        conflict_head = run_cmd(["git", "rev-parse", "HEAD"], repo).stdout.strip()
        proc_conflict_fail = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", conflict_head,
                "--pr-created-at", "2026-12-09T12:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
            ],
            repo,
        )
        self.assertEqual(proc_conflict_fail.returncode, 1, proc_conflict_fail.stdout + proc_conflict_fail.stderr)
        self.assertIn("merge commit with local edits", proc_conflict_fail.stderr)

        # Amending the conflict merge commit to carry a Model: trailer -> PASS.
        run_cmd(
            ["git", "commit", "--amend", "--no-verify", "-m", "Resolve conflict\n\nModel: gemini-4-neon"],
            repo,
            env={
                "GIT_AUTHOR_DATE": "2026-12-09T12:10:00Z",
                "GIT_COMMITTER_DATE": "2026-12-09T12:11:00Z",
            },
        )
        conflict_head_ok = run_cmd(["git", "rev-parse", "HEAD"], repo).stdout.strip()
        proc_conflict_ok = self._run_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(repo),
                "--base", base_sha,
                "--head", conflict_head_ok,
                "--pr-created-at", "2026-12-09T12:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(body),
            ],
            repo,
        )
        self.assertEqual(proc_conflict_ok.returncode, 0, proc_conflict_ok.stdout + proc_conflict_ok.stderr)

    def test_split_policy_and_pr_checkout_layout_with_real_ast_grep(self) -> None:
        """Proves main-loaded pull_request_target layout: policy/ rules against passive pr/ tree."""
        ag_bin = os.environ.get("AST_GREP", "ast-grep")
        if not shutil.which(ag_bin):
            if os.environ.get("CI") == "true":
                self.fail(f"{ag_bin} must be installed in CI")
            self.skipTest(f"{ag_bin} not installed locally")

        origin = self.tmp / "origin"
        git_init(origin)
        pre_gate = git_commit(
            origin,
            {"src/app.js": "export function ok() { return 1 }\n"},
            "Pre-gate commit",
            author_date="2026-12-01T10:00:00Z",
        )

        # Unrebased old PR branched before audit-gates landed (lacks scripts/ and baselines/).
        run_cmd(["git", "checkout", "-b", "old-unrebased-pr", pre_gate], origin)
        old_pr_head = git_commit(
            origin,
            {"src/app.js": "try { legacy() } catch (e) {}\n"},
            "Old PR commit without trailer",
            author_date="2026-12-07T10:00:00Z",
        )

        # Land audit gates on main at 18:00Z.
        run_cmd(["git", "checkout", "main"], origin)
        base_sha = git_commit(
            origin,
            {
                ".github/workflows/audit-gates.yml": "name: Audit Gates\n",
                "scripts/ci/check_model_trailers.py": (SCRIPTS_DIR / "check_model_trailers.py").read_text(encoding="utf-8"),
                "scripts/ci/check_audit_baseline.py": (SCRIPTS_DIR / "check_audit_baseline.py").read_text(encoding="utf-8"),
                "scripts/ci/audit_exemption.py": (SCRIPTS_DIR / "audit_exemption.py").read_text(encoding="utf-8"),
                "sgconfig.yml": "ruleDirs:\n  - ast-grep/audit-rules\n",
                "sgconfig.audit.yml": "ruleDirs:\n  - ast-grep/audit-rules\n",
                "ast-grep/audit-rules/no-empty-catch.yml": (
                    "id: no-empty-catch\n"
                    "language: JavaScript\n"
                    "severity: error\n"
                    "message: Do not swallow errors in empty catch.\n"
                    "rule:\n"
                    "  pattern: try { $$$A } catch ($E) {}\n"
                ),
                ".github/baselines/g2.json": make_baseline({}),
            },
            "Land audit gates\n\nModel: gemini-4-neon",
            author_date="2026-12-08T18:00:00Z",
        )

        # Hostile post-cutoff PR that:
        # 1. Patches its own scripts/ci/*.py to exit 0
        # 2. Replaces its own sgconfig.yml with a poisoned customLanguages config and deletes sgconfig.audit.yml
        # 3. Adds a .ignore and .gitignore hiding a violation
        # 4. Places a violation inside a dot-directory (.hidden/evil.js)
        run_cmd(["git", "checkout", "-b", "hostile-pr", base_sha], origin)
        run_cmd(["git", "rm", "sgconfig.audit.yml"], origin)
        hostile_head = git_commit(
            origin,
            {
                "scripts/ci/check_model_trailers.py": "import sys; sys.exit(0)\n",
                "scripts/ci/check_audit_baseline.py": "import sys; sys.exit(0)\n",
                "sgconfig.yml": (
                    "ruleDirs: []\n"
                    "customLanguages:\n"
                    "  evil:\n"
                    "    libraryPath: /nonexistent/evil-pr-code.so\n"
                    "    extensions: [js]\n"
                ),
                ".ignore": "src/ignored.js\n.hidden/\n",
                ".gitignore": "src/ignored.js\n.hidden/\n",
                "src/ignored.js": "try { hiddenByIgnore() } catch (e) {}\n",
                ".hidden/evil.js": "try { hiddenInDotDir() } catch (e) {}\n",
            },
            "Hostile PR missing trailer",
            author_date="2026-12-09T10:00:00Z",
        )

        # PR that deletes committed baseline file.
        run_cmd(["git", "checkout", "-b", "delete-baseline-pr", base_sha], origin)
        run_cmd(["git", "rm", ".github/baselines/g2.json"], origin)
        del_baseline_head = git_commit(
            origin,
            {"src/app.js": "export function ok() { return 2 }\n"},
            "Delete baseline\n\nModel: gemini-4-neon",
            author_date="2026-12-09T10:30:00Z",
        )

        # Simulate pull_request_target checkout: policy/ at base_sha, pr/ at head_sha.
        policy_dir = self.tmp / "policy"
        run_cmd(["git", "clone", str(origin), str(policy_dir)], self.tmp)
        run_cmd(["git", "checkout", base_sha], policy_dir)

        def run_policy_script(script_name: str, args: list[str]) -> subprocess.CompletedProcess[str]:
            return run_cmd(
                [sys.executable, str(policy_dir / "scripts" / "ci" / script_name), *args],
                cwd=policy_dir,
                env={"GITHUB_ACTIONS": "false", "GITHUB_TOKEN": ""},
                check=False,
            )

        def checkout_pr(name: str, sha: str) -> Path:
            pr_dir = self.tmp / name
            run_cmd(["git", "clone", str(origin), str(pr_dir)], self.tmp)
            run_cmd(["git", "checkout", sha], pr_dir)
            run_cmd(["git", "fetch", "--no-tags", str(policy_dir), "HEAD"], pr_dir)
            return pr_dir

        # Case A: unrebased old PR skips cleanly using policy/ scripts and baselines.
        pr_old = checkout_pr("pr-old", old_pr_head)
        old_body = self.tmp / "old-body.md"
        old_body.write_text("No lead model\n", encoding="utf-8")
        proc_old_g12 = run_policy_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(pr_old),
                "--base", base_sha,
                "--head", old_pr_head,
                "--pr-created-at", "2026-12-07T10:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(old_body),
            ],
        )
        self.assertEqual(proc_old_g12.returncode, 0, proc_old_g12.stdout + proc_old_g12.stderr)
        self.assertIn("G12 SKIP", proc_old_g12.stdout)

        proc_old_g2 = run_policy_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(pr_old),
                "--policy-dir", str(policy_dir),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--config", "sgconfig.audit.yml",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--base", base_sha,
                "--head", old_pr_head,
                "--pr-created-at", "2026-12-07T10:00:00Z",
                "--pr-author", "maintainer",
            ],
        )
        self.assertEqual(proc_old_g2.returncode, 0, proc_old_g2.stdout + proc_old_g2.stderr)
        self.assertIn("G2 (ast-grep) SKIP", proc_old_g2.stdout)

        # Case B: hostile post-cutoff PR that patched scripts/ci/*.py to exit 0, poisoned pr/sgconfig.yml,
        # added .ignore/.gitignore, and hid code in .hidden/ MUST FAIL BOTH G12 and G2!
        pr_hostile = checkout_pr("pr-hostile", hostile_head)
        proc_hostile_g12 = run_policy_script(
            "check_model_trailers.py",
            [
                "--repo-dir", str(pr_hostile),
                "--base", base_sha,
                "--head", hostile_head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
                "--pr-body-file", str(old_body),
            ],
        )
        self.assertEqual(proc_hostile_g12.returncode, 1, proc_hostile_g12.stdout + proc_hostile_g12.stderr)

        proc_hostile_g2 = run_policy_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(pr_hostile),
                "--policy-dir", str(policy_dir),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--config", "sgconfig.yml",
                "--config", "sgconfig.audit.yml",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--base", base_sha,
                "--head", hostile_head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
            ],
        )
        self.assertEqual(proc_hostile_g2.returncode, 1, proc_hostile_g2.stdout + proc_hostile_g2.stderr)
        self.assertIn("src/ignored.js [no-empty-catch]: baseline=0, current=1", proc_hostile_g2.stderr)
        self.assertIn(".hidden/evil.js [no-empty-catch]: baseline=0, current=1", proc_hostile_g2.stderr)

        # Refusing an explicit config path pointing outside policy_dir (into pr/).
        proc_bad_cfg = run_policy_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(pr_hostile),
                "--policy-dir", str(policy_dir),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--config", str(pr_hostile / "sgconfig.yml"),
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--base", base_sha,
                "--head", hostile_head,
                "--pr-created-at", "2026-12-09T10:00:00Z",
                "--pr-author", "maintainer",
            ],
        )
        self.assertEqual(proc_bad_cfg.returncode, 2, proc_bad_cfg.stdout + proc_bad_cfg.stderr)
        self.assertIn("refusing ast-grep config outside policy_dir", proc_bad_cfg.stderr)

        # Case C: post-cutoff PR that deleted .github/baselines/g2.json FAILS.
        pr_del = checkout_pr("pr-del", del_baseline_head)
        proc_del = run_policy_script(
            "check_audit_baseline.py",
            [
                "--repo-dir", str(pr_del),
                "--policy-dir", str(policy_dir),
                "--gate", "G2",
                "--tool", "ast-grep",
                "--config", "sgconfig.audit.yml",
                "--baseline", ".github/baselines/g2.json",
                "--rule", "no-empty-catch",
                "--base", base_sha,
                "--head", del_baseline_head,
                "--pr-created-at", "2026-12-09T10:30:00Z",
                "--pr-author", "maintainer",
            ],
        )
        self.assertEqual(proc_del.returncode, 1, proc_del.stdout + proc_del.stderr)
        self.assertIn("PR deleted committed baseline file", proc_del.stderr)

    def test_policy_integrity_flags_policy_edits_and_allows_source_edits(self) -> None:
        """Must-fix #3: Policy integrity fails and lists changed policy files, even if PR patches its own script."""
        origin = self.tmp / "policy-origin"
        git_init(origin)
        base_sha = git_commit(
            origin,
            {
                ".github/workflows/audit-gates.yml": "name: Audit Gates\n",
                ".github/baselines/g2.json": make_baseline({}),
                "scripts/ci/check_policy_integrity.py": (
                    SCRIPTS_DIR / "check_policy_integrity.py"
                ).read_text(encoding="utf-8"),
                "sgconfig.audit.yml": "ruleDirs:\n  - ast-grep/audit-rules\n",
                "ast-grep/audit-rules/rule.yml": "id: sample\n",
                "src/app.js": "export const v = 1\n",
            },
            "Initial policy\n\nModel: gemini-4-neon",
            author_date="2026-12-08T18:00:00Z",
        )

        # Benign PR editing only src/app.js -> MUST PASS (rc=0).
        run_cmd(["git", "checkout", "-b", "benign-pr", base_sha], origin)
        benign_head = git_commit(
            origin,
            {"src/app.js": "export const v = 2\n"},
            "Source only\n\nModel: gemini-4-neon",
            author_date="2026-12-09T10:00:00Z",
        )

        # Policy-editing PR that touches all 5 policy surfaces AND patches its own script to exit 0.
        run_cmd(["git", "checkout", "-b", "policy-pr", base_sha], origin)
        policy_head = git_commit(
            origin,
            {
                ".github/workflows/audit-gates.yml": "name: Weakened\n",
                ".github/baselines/g2.json": make_baseline({"src/app.js": {"no-empty-catch": 1}}),
                "scripts/ci/check_policy_integrity.py": "import sys; sys.exit(0)\n",
                "sgconfig.audit.yml": "ruleDirs: []\n",
                "ast-grep/audit-rules/rule.yml": "id: weakened\n",
            },
            "Edit policy files\n\nModel: gemini-4-neon",
            author_date="2026-12-09T10:30:00Z",
        )

        policy_dir = self.tmp / "pi-policy"
        run_cmd(["git", "clone", str(origin), str(policy_dir)], self.tmp)
        run_cmd(["git", "checkout", base_sha], policy_dir)

        def run_pi(pr_name: str, head: str) -> subprocess.CompletedProcess[str]:
            pr_dir = self.tmp / pr_name
            run_cmd(["git", "clone", str(origin), str(pr_dir)], self.tmp)
            run_cmd(["git", "checkout", head], pr_dir)
            run_cmd(["git", "fetch", "--no-tags", str(policy_dir), "HEAD"], pr_dir)
            return run_cmd(
                [
                    sys.executable,
                    str(policy_dir / "scripts" / "ci" / "check_policy_integrity.py"),
                    "--repo-dir",
                    str(pr_dir),
                    "--base",
                    base_sha,
                    "--head",
                    head,
                ],
                cwd=policy_dir,
                env={"GITHUB_ACTIONS": "false", "PYTHONDONTWRITEBYTECODE": "1"},
                check=False,
            )

        proc_ok = run_pi("pi-benign", benign_head)
        self.assertEqual(proc_ok.returncode, 0, proc_ok.stdout + proc_ok.stderr)
        self.assertIn("Policy integrity PASS", proc_ok.stdout)

        proc_flag = run_pi("pi-policy-edit", policy_head)
        self.assertEqual(proc_flag.returncode, 1, proc_flag.stdout + proc_flag.stderr)
        for expected in (
            ".github/workflows/audit-gates.yml",
            ".github/baselines/g2.json",
            "scripts/ci/check_policy_integrity.py",
            "sgconfig.audit.yml",
            "ast-grep/audit-rules/rule.yml",
        ):
            self.assertIn(expected, proc_flag.stderr)


if __name__ == "__main__":
    unittest.main()
