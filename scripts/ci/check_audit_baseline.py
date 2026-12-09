#!/usr/bin/env python3
"""Shrink-only per-file-and-rule count ratchet for audit gates (G2 swallowed errors, G3 state-file reads).

Contract and limits:
- Counts findings per (repo-relative POSIX file path, rule ID). Moving or replacing one violation
  with another of the same rule in the same file keeps that file's count unchanged; any net count
  increase in any file or any hit in a new file fails.
- The committed baseline file itself is ALWAYS checked for integrity and shrink-only monotonicity
  BEFORE any PR, bot, or outside-author exemption runs, and fails closed if the base baseline
  cannot be read or parsed (except at explicit first adoption when audit-gates.yml is not on base).
- New-code grandfathering uses ONLY `pull_request.created_at < cutoff` (plus authenticated bot and
  authenticated outside-author commits). Per-commit author dates are NEVER used to exempt G2/G3.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import subprocess
import sys
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_exemption import WORKFLOW_RELPATH, evaluate_pr_scope


@dataclass(frozen=True)
class Finding:
    file: str
    line: int
    col: int
    rule: str
    message: str


def norm_rel_path(root: Path, raw_path: str, manifest_dir: Path | None = None) -> str | None:
    """Normalize a tool-reported file path to a repo-relative POSIX path, or None if outside root."""
    if not raw_path:
        return None
    p = Path(raw_path)
    if p.is_absolute():
        try:
            rel = p.resolve().relative_to(root.resolve())
        except ValueError:
            return None
    else:
        base = manifest_dir if manifest_dir is not None else root
        candidate = (base / p).resolve()
        try:
            rel = candidate.relative_to(root.resolve())
        except ValueError:
            candidate2 = (root / p).resolve()
            try:
                rel = candidate2.relative_to(root.resolve())
            except ValueError:
                return None
    posix = rel.as_posix()
    if posix.startswith("../") or posix == "..":
        return None
    return posix


def run_cmd(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            cmd,
            cwd=cwd,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as err:
        print(f"check_audit_baseline: cannot run {cmd[0]}: {err}", file=sys.stderr)
        sys.exit(2)


def git_blob_exists(root: Path, rev: str, rel_path: str) -> bool:
    proc = subprocess.run(
        ["git", "cat-file", "-e", f"{rev}:{rel_path}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    return proc.returncode == 0


def git_read_blob_text(root: Path, rev: str, rel_path: str) -> str:
    proc = subprocess.run(
        ["git", "show", f"{rev}:{rel_path}"],
        cwd=root,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git show {rev}:{rel_path} failed: {proc.stderr.strip()}")
    return proc.stdout


def pr_edited_file(root: Path, mb_sha: str, head_sha: str, rel_path: str) -> bool:
    committed = subprocess.run(
        ["git", "diff", "--quiet", mb_sha, head_sha, "--", rel_path],
        cwd=root,
        capture_output=True,
    )
    if committed.returncode != 0:
        return True
    worktree = subprocess.run(
        ["git", "diff", "--quiet", "HEAD", "--", rel_path],
        cwd=root,
        capture_output=True,
    )
    return worktree.returncode != 0


def validate_baseline_doc(doc: Any, label: str) -> tuple[dict[str, dict[str, int]], int]:
    if not isinstance(doc, dict) or not isinstance(doc.get("files"), dict):
        raise ValueError(f"{label} is malformed: missing 'files' object")
    files = doc["files"]
    computed = 0
    normalized: dict[str, dict[str, int]] = {}
    for path, rule_map in files.items():
        if not isinstance(path, str) or not isinstance(rule_map, dict):
            raise ValueError(f"{label} has malformed entry for {path!r}")
        normalized[path] = {}
        for rule, count in rule_map.items():
            if not isinstance(rule, str) or not isinstance(count, int) or isinstance(count, bool) or count < 0:
                raise ValueError(f"{label} has invalid count for {path} [{rule}]: {count!r}")
            normalized[path][rule] = count
            computed += count
    declared_total = doc.get("total")
    if not isinstance(declared_total, int) or isinstance(declared_total, bool) or declared_total != computed:
        raise ValueError(
            f"{label} total mismatch: declared total={declared_total!r}, sum(files)={computed}"
        )
    return normalized, computed


def verify_baseline_file_ratchet(
    root: Path,
    baseline_rel_or_abs: str,
    base_ref: str | None,
    gate: str,
    tool: str,
    head_ref: str = "HEAD",
) -> tuple[dict[str, dict[str, int]], int]:
    """Validate committed baseline integrity and reject any growth relative to main (unconditional).

    In a GitHub merge-commit checkout (`HEAD = refs/pull/N/merge`, `base_ref = HEAD^1`,
    `head_ref = pull_request.head.sha`), an unedited baseline on disk is already main's copy
    (`HEAD^1`). In both merge-commit and direct-branch checkouts:
    - When the PR did not edit the baseline relative to `merge-base(base, head)` (or predates it),
      validates and returns `git show <base_ref>:<file>` (main's copy).
    - When the PR DID edit the baseline (or deleted it), compares the checked-out merge/PR tree
      file directly against `git show <base_ref>:<file>` before any exemption.
    """
    raw_p = Path(baseline_rel_or_abs)
    if raw_p.is_absolute():
        pr_baseline_path = raw_p
        rel_baseline = raw_p.resolve().relative_to(root.resolve()).as_posix()
    else:
        pr_baseline_path = root / raw_p
        rel_baseline = raw_p.as_posix()

    if base_ref:
        rev_check = subprocess.run(
            ["git", "rev-parse", "--verify", f"{base_ref}^{{commit}}"],
            cwd=root,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
        )
        if rev_check.returncode != 0:
            print(
                f"{gate} ({tool}) FAIL: cannot resolve base revision {base_ref!r}: {rev_check.stderr.strip()}",
                file=sys.stderr,
            )
            sys.exit(2)

        head_check = subprocess.run(
            ["git", "rev-parse", "--verify", f"{head_ref}^{{commit}}"],
            cwd=root,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
        )
        if head_check.returncode != 0:
            print(
                f"{gate} ({tool}) FAIL: cannot resolve head revision {head_ref!r}: {head_check.stderr.strip()}",
                file=sys.stderr,
            )
            sys.exit(2)
        head_sha = head_check.stdout.strip()

        if not git_blob_exists(root, base_ref, rel_baseline):
            if git_blob_exists(root, base_ref, WORKFLOW_RELPATH):
                print(
                    f"{gate} ({tool}) FAIL: base revision {base_ref} has {WORKFLOW_RELPATH} "
                    f"but is missing {rel_baseline}; failing closed.",
                    file=sys.stderr,
                )
                sys.exit(2)
        else:
            try:
                main_text = git_read_blob_text(root, base_ref, rel_baseline)
                main_doc = json.loads(main_text)
                main_files, main_total = validate_baseline_doc(main_doc, f"{base_ref}:{rel_baseline}")
            except (RuntimeError, json.JSONDecodeError, ValueError) as exc:
                print(
                    f"{gate} ({tool}) FAIL: base baseline {base_ref}:{rel_baseline} failed to parse: {exc}",
                    file=sys.stderr,
                )
                sys.exit(2)

            mb = subprocess.run(
                ["git", "merge-base", base_ref, head_sha],
                cwd=root,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
            )
            mb_sha = mb.stdout.strip() if mb.returncode == 0 else ""
            mb_has_file = bool(mb_sha and git_blob_exists(root, mb_sha, rel_baseline))

            if not pr_baseline_path.is_file():
                if mb_has_file:
                    print(
                        f"{gate} ({tool}) FAIL: PR deleted committed baseline file {rel_baseline} "
                        "(baselines may only shrink, never be removed).",
                        file=sys.stderr,
                    )
                    sys.exit(1)
                return main_files, main_total

            if mb_has_file and not pr_edited_file(root, mb_sha, head_sha, rel_baseline):
                return main_files, main_total

            try:
                baseline_doc = json.loads(pr_baseline_path.read_text(encoding="utf-8"))
                baseline_files, baseline_total = validate_baseline_doc(baseline_doc, str(pr_baseline_path))
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                print(f"{gate} ({tool}) FAIL: invalid baseline file {pr_baseline_path}: {exc}", file=sys.stderr)
                sys.exit(2)

            ratchet_errors: list[str] = []
            if baseline_doc.get("gate") != main_doc.get("gate") or baseline_doc.get("tool") != main_doc.get("tool"):
                ratchet_errors.append(
                    f"metadata changed vs {base_ref} (gate/tool "
                    f"{main_doc.get('gate')}/{main_doc.get('tool')} -> "
                    f"{baseline_doc.get('gate')}/{baseline_doc.get('tool')})"
                )
            dropped_rules = sorted(set(main_doc.get("rules") or []) - set(baseline_doc.get("rules") or []))
            if dropped_rules:
                ratchet_errors.append(f"dropped rule(s) vs {base_ref}: {', '.join(dropped_rules)}")
            for path, rule_map in baseline_files.items():
                for rule, new_n in rule_map.items():
                    old_n = main_files.get(path, {}).get(rule, 0)
                    if new_n > old_n:
                        ratchet_errors.append(f"{path} [{rule}]: {old_n} -> {new_n}")
            if ratchet_errors:
                print(
                    f"{gate} ({tool}) FAIL: baseline file {rel_baseline} grew relative to {base_ref} "
                    "(baselines may only shrink, even on exempt PRs):",
                    file=sys.stderr,
                )
                for item in ratchet_errors:
                    print(f"  - {item}", file=sys.stderr)
                sys.exit(1)

            return baseline_files, baseline_total

    if not pr_baseline_path.is_file():
        print(f"{gate} ({tool}) FAIL: baseline file not found: {pr_baseline_path}", file=sys.stderr)
        sys.exit(2)

    try:
        baseline_doc = json.loads(pr_baseline_path.read_text(encoding="utf-8"))
        baseline_files, baseline_total = validate_baseline_doc(baseline_doc, str(pr_baseline_path))
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"{gate} ({tool}) FAIL: invalid baseline file {pr_baseline_path}: {exc}", file=sys.stderr)
        sys.exit(2)

    return baseline_files, baseline_total


def parse_ast_grep(
    stdout: str,
    root: Path,
    allowed_rules: set[str] | None,
) -> list[Finding]:
    findings: list[Finding] = []
    seen: set[tuple[str, int, int, str]] = set()
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        hit = json.loads(line)
        rule_id = hit.get("ruleId", "")
        if allowed_rules and rule_id not in allowed_rules:
            continue
        if hit.get("severity") != "error":
            continue
        rel = norm_rel_path(root, hit.get("file", ""))
        if not rel:
            continue
        start = (hit.get("range") or {}).get("start") or {}
        ln = int(start.get("line", 0)) + 1
        col = int(start.get("column", 0)) + 1
        key = (rel, ln, col, rule_id)
        if key in seen:
            continue
        seen.add(key)
        findings.append(Finding(rel, ln, col, rule_id, hit.get("message", "")))
    return findings


def parse_oxlint(
    stdout: str,
    root: Path,
    allowed_rules: set[str] | None,
) -> list[Finding]:
    data = json.loads(stdout)
    findings: list[Finding] = []
    seen: set[tuple[str, int, int, str]] = set()
    for diag in data.get("diagnostics", []):
        code = diag.get("code", "")
        if allowed_rules and code not in allowed_rules:
            continue
        rel = norm_rel_path(root, diag.get("filename", ""))
        if not rel:
            continue
        labels = diag.get("labels") or []
        span = (labels[0].get("span") or {}) if labels else {}
        ln = int(span.get("line", 1))
        col = int(span.get("column", 1))
        key = (rel, ln, col, code)
        if key in seen:
            continue
        seen.add(key)
        findings.append(Finding(rel, ln, col, code, diag.get("message", "")))
    return findings


def parse_clippy(
    stdout: str,
    root: Path,
    allowed_rules: set[str] | None,
    manifest_dir: Path | None,
    exclude_prefixes: tuple[str, ...],
) -> list[Finding]:
    findings: list[Finding] = []
    seen: set[tuple[str, int, int, str]] = set()
    for line in stdout.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("reason") != "compiler-message":
            continue
        msg = obj.get("message") or {}
        code_obj = msg.get("code") or {}
        code = code_obj.get("code", "")
        if allowed_rules and code not in allowed_rules:
            continue
        spans = msg.get("spans") or []
        primary = next((s for s in spans if s.get("is_primary")), spans[0] if spans else None)
        if not primary:
            continue
        rel = norm_rel_path(root, primary.get("file_name", ""), manifest_dir=manifest_dir)
        if not rel:
            continue
        if any(rel.startswith(prefix) for prefix in exclude_prefixes):
            continue
        ln = int(primary.get("line_start", 1))
        col = int(primary.get("column_start", 1))
        key = (rel, ln, col, code)
        if key in seen:
            continue
        seen.add(key)
        findings.append(Finding(rel, ln, col, code, msg.get("message", "")))
    return findings


def count_findings(findings: list[Finding]) -> dict[str, dict[str, int]]:
    counts: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
    for f in findings:
        counts[f.file][f.rule] += 1
    return {
        path: {rule: counts[path][rule] for rule in sorted(counts[path])}
        for path in sorted(counts)
    }


def make_baseline_doc(
    gate: str,
    tool: str,
    rules: list[str],
    counts: dict[str, dict[str, int]],
) -> dict[str, Any]:
    total = sum(sum(rule_map.values()) for rule_map in counts.values())
    return {
        "schema_version": 1,
        "gate": gate,
        "tool": tool,
        "rules": sorted(rules),
        "total": total,
        "files": counts,
    }


def collect_findings(args: argparse.Namespace, root: Path) -> list[Finding]:
    allowed_rules = set(args.rule) if args.rule else None
    manifest_dir = (root / args.manifest_dir).resolve() if args.manifest_dir else None
    exclude_prefixes = tuple(args.exclude_prefix or [])

    if args.input_json:
        raw = Path(args.input_json).read_text(encoding="utf-8")
        if args.tool == "ast-grep":
            return parse_ast_grep(raw, root, allowed_rules)
        if args.tool == "oxlint":
            return parse_oxlint(raw, root, allowed_rules)
        return parse_clippy(raw, root, allowed_rules, manifest_dir, exclude_prefixes)

    if args.tool == "ast-grep":
        ag_bin = os.environ.get("AST_GREP", "ast-grep")
        configs = args.config or ["sgconfig.yml"]
        all_findings: list[Finding] = []
        for cfg in configs:
            cfg_path = Path(cfg)
            if not cfg_path.is_absolute():
                cfg_path = (root / cfg_path).resolve()
            else:
                cfg_path = cfg_path.resolve()
            targets = args.target or ["."]
            cmd = [
                ag_bin,
                "scan",
                "-c",
                str(cfg_path),
                "--no-ignore",
                "hidden",
                "--no-ignore",
                "dot",
                "--no-ignore",
                "vcs",
                "--no-ignore",
                "parent",
                "--no-ignore",
                "exclude",
                "--globs",
                "!.git/**",
                "--globs",
                "!node_modules/**",
                "--globs",
                "!**/target/**",
                "--json=stream",
                *targets,
            ]
            proc = run_cmd(cmd, root)
            if proc.returncode not in (0, 1):
                print(f"ast-grep failed ({proc.returncode}): {proc.stderr.strip()}", file=sys.stderr)
                sys.exit(2)
            all_findings.extend(parse_ast_grep(proc.stdout, root, allowed_rules))
        dedup: list[Finding] = []
        seen: set[tuple[str, int, int, str]] = set()
        for f in all_findings:
            k = (f.file, f.line, f.col, f.rule)
            if k not in seen:
                seen.add(k)
                dedup.append(f)
        return dedup

    if args.tool == "oxlint":
        cmd = shlex.split(args.cmd) if args.cmd else [
            "npx", "--no-install", "oxlint", "-D", "no-empty", "--format", "json", *(args.target or ["src", "bin", "worklet"])
        ]
        proc = run_cmd(cmd, root)
        if proc.returncode not in (0, 1) or not proc.stdout.strip().startswith("{"):
            print(f"oxlint failed ({proc.returncode}): {proc.stderr.strip()}", file=sys.stderr)
            sys.exit(2)
        return parse_oxlint(proc.stdout, root, allowed_rules)

    if args.tool == "clippy":
        cmd = shlex.split(args.cmd) if args.cmd else [
            "cargo", "clippy", "--workspace", "--all-targets", "--no-deps", "--message-format=json",
            "--", "--cap-lints=warn", "-W", "clippy::let_underscore_must_use", "-W", "clippy::let_underscore_future",
        ]
        cwd = manifest_dir if manifest_dir is not None else root
        proc = run_cmd(cmd, cwd)
        if proc.returncode != 0:
            rendered = []
            for raw_line in proc.stdout.splitlines():
                raw_line = raw_line.strip()
                if not raw_line.startswith("{"):
                    continue
                try:
                    item = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue
                if item.get("reason") == "compiler-message":
                    msg = item.get("message") or {}
                    if msg.get("level") == "error" and msg.get("rendered"):
                        rendered.append(msg["rendered"].rstrip())
            detail = "\n".join(rendered[:10])
            print(
                f"cargo clippy failed ({proc.returncode}):\n{detail}\n{proc.stderr.strip()}",
                file=sys.stderr,
            )
            sys.exit(2)
        return parse_clippy(proc.stdout, root, allowed_rules, manifest_dir, exclude_prefixes)

    raise ValueError(f"Unsupported tool: {args.tool}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Shrink-only per-file-and-rule audit baseline gate.")
    parser.add_argument("--gate", required=True, help="Gate label, e.g. G2 or G3.")
    parser.add_argument("--tool", required=True, choices=["ast-grep", "oxlint", "clippy"])
    parser.add_argument("--baseline", required=True, help="Path to baseline JSON (repo-relative or absolute).")
    parser.add_argument("--rule", action="append", default=[], help="Rule/lint code to include (repeatable).")
    parser.add_argument("--config", action="append", default=[], help="ast-grep config path (repeatable).")
    parser.add_argument("--target", action="append", default=[], help="Target path(s) to scan.")
    parser.add_argument("--cmd", help="Override command string for oxlint/clippy.")
    parser.add_argument("--manifest-dir", help="Subdirectory where cargo runs (for nested Cargo.toml).")
    parser.add_argument("--exclude-prefix", action="append", default=[], help="Repo-relative path prefix to ignore.")
    parser.add_argument("--input-json", help="Read pre-captured tool JSON instead of running the tool.")
    parser.add_argument("--write-baseline", action="store_true", help="Write/update baseline file and exit 0.")
    parser.add_argument("--print-baseline", action="store_true", help="Print current baseline JSON to stdout.")
    parser.add_argument("--repo-dir", help="Target repo checkout to scan (default: script repo root).")
    parser.add_argument("--base", help="Base revision or SHA (e.g. HEAD^1 in a merge-commit checkout).")
    parser.add_argument("--head", default=None, help="PR head revision or SHA (defaults to pull_request.head.sha from event).")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"))
    parser.add_argument("--pr-created-at", help="Override PR created_at ISO timestamp.")
    parser.add_argument("--pr-author", help="Override PR author login.")
    parser.add_argument("--commits-json", help="Override PR commits API JSON.")
    parser.add_argument("--cutoff", help="Override cutoff ISO timestamp.")
    parser.add_argument("--no-exemption", action="store_true", help="Ignore PR cutoff exemptions (always enforce).")
    args = parser.parse_args()

    default_root = Path(__file__).resolve().parents[2]
    root = Path(args.repo_dir).resolve() if args.repo_dir else default_root
    baseline_path = Path(args.baseline)
    if not baseline_path.is_absolute():
        baseline_path = root / baseline_path

    if args.write_baseline:
        findings = collect_findings(args, root)
        counts = count_findings(findings)
        rule_list = sorted(args.rule or sorted({f.rule for f in findings}))
        current_doc = make_baseline_doc(args.gate, args.tool, rule_list, counts)
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        baseline_path.write_text(json.dumps(current_doc, indent=2) + "\n", encoding="utf-8")
        print(
            f"{args.gate} ({args.tool}): wrote baseline {baseline_path.relative_to(root)} "
            f"(total={current_doc['total']} across {len(counts)} file(s))."
        )
        return 0

    # Resolve base_ref and head_ref and enforce the baseline-file shrink-only ratchet BEFORE ANY EXEMPTION.
    base_ref = args.base
    head_ref = args.head
    if args.event_path and Path(args.event_path).is_file():
        ev = json.loads(Path(args.event_path).read_text(encoding="utf-8"))
        if not base_ref:
            base_ref = ((ev.get("pull_request") or {}).get("base") or {}).get("sha") or ev.get("before")
        if not head_ref:
            head_ref = ((ev.get("pull_request") or {}).get("head") or {}).get("sha")
    head_ref = head_ref or "HEAD"

    baseline_files, baseline_total = verify_baseline_file_ratchet(
        root, args.baseline, base_ref, args.gate, args.tool, head_ref=head_ref
    )

    in_scope_files: set[str] | None = None
    if not args.no_exemption:
        scope = evaluate_pr_scope(
            root,
            base=base_ref,
            head=head_ref,
            event_path=args.event_path,
            token=os.environ.get("GITHUB_TOKEN"),
            pr_created_at_override=args.pr_created_at,
            pr_author_override=args.pr_author,
            commits_json_override=args.commits_json,
            cutoff_override=args.cutoff,
            # Never skip G2/G3 by commit author date (authors control --date and --amend).
            allow_commit_date_skip=False,
        )
        if scope.exempt_reason:
            print(f"{args.gate} ({args.tool}) SKIP (baseline ratchet verified): {scope.exempt_reason}.")
            return 0
        if scope.all_commits_exempt:
            print(
                f"{args.gate} ({args.tool}) PASS (baseline ratchet verified): all {len(scope.commits)} "
                "commit(s) are exempt (authenticated outside author or bot)."
            )
            return 0
        in_scope_files = scope.in_scope_files

    findings = collect_findings(args, root)
    counts = count_findings(findings)
    rule_list = sorted(args.rule or sorted({f.rule for f in findings}))
    current_doc = make_baseline_doc(args.gate, args.tool, rule_list, counts)

    annotate = os.environ.get("GITHUB_ACTIONS") == "true"
    # The Actions runner reads stdout and stderr separately and can interleave them in the log, so in Actions every
    # report line below goes to stdout, after the printed document and in order.
    report = sys.stdout if annotate else sys.stderr
    if args.print_baseline:
        # Exact counts for the scanned tree, ready to copy into the baseline file; Actions folds them into a group.
        if annotate:
            print(f"::group::{args.gate} ({args.tool}) current counts for {args.baseline}")
        print(json.dumps(current_doc, indent=2))
        if annotate:
            print("::endgroup::")

    findings_by_file_rule: dict[tuple[str, str], list[Finding]] = defaultdict(list)
    for f in findings:
        findings_by_file_rule[(f.file, f.rule)].append(f)

    regressions: list[tuple[str, str, int, int]] = []
    exempt_regressions: list[tuple[str, str, int, int]] = []
    shrunk = 0

    all_paths = sorted(set(counts) | set(baseline_files))
    for path in all_paths:
        cur_rules = counts.get(path, {})
        base_rules = baseline_files.get(path, {})
        for rule in sorted(set(cur_rules) | set(base_rules)):
            cur_n = cur_rules.get(rule, 0)
            base_n = base_rules.get(rule, 0)
            if cur_n > base_n:
                if in_scope_files is not None and path not in in_scope_files:
                    exempt_regressions.append((path, rule, base_n, cur_n))
                else:
                    regressions.append((path, rule, base_n, cur_n))
            elif cur_n < base_n:
                shrunk += base_n - cur_n

    if exempt_regressions:
        print(
            f"{args.gate} ({args.tool}) NOTE: ignored {len(exempt_regressions)} count increase(s) "
            "in files touched only by authenticated outside-author/bot commits."
        )

    if regressions:
        print(
            f"{args.gate} ({args.tool}) FAIL: {len(regressions)} baseline regression(s) "
            f"(baseline total={baseline_total}, current total={current_doc['total']}):",
            file=report,
        )
        for path, rule, base_n, cur_n in regressions:
            print(f"  - {path} [{rule}]: baseline={base_n}, current={cur_n} (+{cur_n - base_n})", file=report)
            for item in findings_by_file_rule[(path, rule)]:
                if annotate:
                    print(f"::error file={item.file},line={item.line}::[{item.rule}] {item.message}")
                else:
                    print(f"      {item.file}:{item.line}: [{item.rule}] {item.message}", file=report)
        return 1

    shrink_note = f" ({shrunk} baseline hit(s) resolved; you may tighten {args.baseline})" if shrunk else ""
    print(
        f"{args.gate} ({args.tool}) PASS: current={current_doc['total']} <= baseline={baseline_total} "
        f"across {len(counts)} file(s){shrink_note}."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
