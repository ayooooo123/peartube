#!/usr/bin/env python3
"""Shrink-only baseline ratchet for audit gates (G2 swallowed errors, G3 state-file reads).

Supports standard linter outputs and ast-grep:
- `clippy`: `cargo clippy ... --message-format=json -- -W clippy::let_underscore_must_use -W clippy::let_underscore_future`
- `oxlint`: `oxlint -D no-empty --format json ...`
- `ast-grep`: `ast-grep scan ... --json=stream`

Baseline format (relative POSIX paths only, sorted keys):
{
  "schema_version": 1,
  "gate": "G2",
  "tool": "clippy",
  "rules": ["clippy::let_underscore_must_use", "clippy::let_underscore_future"],
  "total": 12,
  "files": {
    "src/example.rs": {
      "clippy::let_underscore_must_use": 2
    }
  }
}

Rebase-proof and outside-author exemptions:
- Uses scripts/ci/audit_exemption.py so PRs created before the gate merged, bot PRs, and
  outside-author commits (such as upstream syncs) are not blocked.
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
from audit_exemption import evaluate_pr_scope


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
            # Fallback: try relative to repo root directly.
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
            cmd = [ag_bin, "scan", "-c", cfg, "--json=stream", *(args.target or [])]
            proc = run_cmd(cmd, root)
            if proc.returncode not in (0, 1):
                print(f"ast-grep failed ({proc.returncode}): {proc.stderr.strip()}", file=sys.stderr)
                sys.exit(2)
            all_findings.extend(parse_ast_grep(proc.stdout, root, allowed_rules))
        # Deduplicate across configs.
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
            "--", "-W", "clippy::let_underscore_must_use", "-W", "clippy::let_underscore_future",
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
    parser = argparse.ArgumentParser(description="Shrink-only audit baseline gate.")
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
    # PR/cutoff exemption flags
    parser.add_argument("--base", help="Base revision or SHA.")
    parser.add_argument("--head", default="HEAD", help="Head revision or SHA.")
    parser.add_argument("--event-path", default=os.environ.get("GITHUB_EVENT_PATH"))
    parser.add_argument("--pr-created-at", help="Override PR created_at ISO timestamp.")
    parser.add_argument("--pr-author", help="Override PR author login.")
    parser.add_argument("--commits-json", help="Override PR commits API JSON.")
    parser.add_argument("--cutoff", help="Override cutoff ISO timestamp.")
    parser.add_argument("--no-exemption", action="store_true", help="Ignore PR cutoff exemptions (always enforce).")
    args = parser.parse_args()

    root = Path(__file__).resolve().parents[2]
    baseline_path = Path(args.baseline)
    if not baseline_path.is_absolute():
        baseline_path = root / baseline_path

    in_scope_files: set[str] | None = None
    if not args.write_baseline and not args.no_exemption:
        scope = evaluate_pr_scope(
            root,
            base=args.base,
            head=args.head,
            event_path=args.event_path,
            token=os.environ.get("GITHUB_TOKEN"),
            pr_created_at_override=args.pr_created_at,
            pr_author_override=args.pr_author,
            commits_json_override=args.commits_json,
            cutoff_override=args.cutoff,
        )
        if scope.exempt_reason:
            print(f"{args.gate} ({args.tool}) SKIP: {scope.exempt_reason}.")
            return 0
        if scope.all_commits_exempt:
            print(
                f"{args.gate} ({args.tool}) PASS: all {len(scope.commits)} commit(s) are exempt "
                "(outside author, bot, or pre-cutoff)."
            )
            return 0
        in_scope_files = scope.in_scope_files

    findings = collect_findings(args, root)
    counts = count_findings(findings)
    rule_list = sorted(args.rule or sorted({f.rule for f in findings}))
    current_doc = make_baseline_doc(args.gate, args.tool, rule_list, counts)

    if args.write_baseline:
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        baseline_path.write_text(json.dumps(current_doc, indent=2) + "\n", encoding="utf-8")
        print(
            f"{args.gate} ({args.tool}): wrote baseline {baseline_path.relative_to(root)} "
            f"(total={current_doc['total']} across {len(counts)} file(s))."
        )
        return 0

    if args.print_baseline:
        print(json.dumps(current_doc, indent=2))

    if not baseline_path.is_file():
        print(
            f"{args.gate} ({args.tool}) FAIL: baseline file not found: {baseline_path}. "
            f"Current scan found {current_doc['total']} hit(s).",
            file=sys.stderr,
        )
        return 2

    baseline_doc = json.loads(baseline_path.read_text(encoding="utf-8"))
    baseline_files: dict[str, dict[str, int]] = baseline_doc.get("files", {})
    baseline_total = int(baseline_doc.get("total", 0))

    # Enforce that the committed baseline file itself can only shrink, never grow, compared to base.
    base_ref = args.base
    if not base_ref and args.event_path and Path(args.event_path).is_file():
        ev = json.loads(Path(args.event_path).read_text(encoding="utf-8"))
        base_ref = ((ev.get("pull_request") or {}).get("base") or {}).get("sha") or ev.get("before")
    if base_ref:
        try:
            rel_baseline = baseline_path.resolve().relative_to(root.resolve()).as_posix()
            prev = subprocess.run(
                ["git", "show", f"{base_ref}:{rel_baseline}"],
                cwd=root,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
            )
            if prev.returncode == 0 and prev.stdout.strip():
                prev_doc = json.loads(prev.stdout)
                prev_files: dict[str, dict[str, int]] = prev_doc.get("files", {})
                grew: list[str] = []
                for path, rule_map in baseline_files.items():
                    for rule, new_n in rule_map.items():
                        old_n = prev_files.get(path, {}).get(rule, 0)
                        if new_n > old_n:
                            grew.append(f"{path} [{rule}]: {old_n} -> {new_n}")
                if grew:
                    print(
                        f"{args.gate} ({args.tool}) FAIL: baseline file {rel_baseline} grew "
                        "(baselines may only shrink):",
                        file=sys.stderr,
                    )
                    for item in grew:
                        print(f"  - {item}", file=sys.stderr)
                    return 1
        except (ValueError, json.JSONDecodeError, OSError):
            pass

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

    annotate = os.environ.get("GITHUB_ACTIONS") == "true"

    if exempt_regressions:
        print(
            f"{args.gate} ({args.tool}) NOTE: ignored {len(exempt_regressions)} count increase(s) "
            "in files touched only by outside-author/pre-cutoff commits."
        )

    if regressions:
        print(
            f"{args.gate} ({args.tool}) FAIL: {len(regressions)} baseline regression(s) "
            f"(baseline total={baseline_total}, current total={current_doc['total']}):",
            file=sys.stderr,
        )
        for path, rule, base_n, cur_n in regressions:
            print(f"  - {path} [{rule}]: baseline={base_n}, current={cur_n} (+{cur_n - base_n})", file=sys.stderr)
            for item in findings_by_file_rule[(path, rule)]:
                if annotate:
                    print(f"::error file={item.file},line={item.line}::[{item.rule}] {item.message}")
                else:
                    print(f"      {item.file}:{item.line}: [{item.rule}] {item.message}", file=sys.stderr)
        return 1

    shrink_note = f" ({shrunk} baseline hit(s) resolved; you may tighten {args.baseline})" if shrunk else ""
    print(
        f"{args.gate} ({args.tool}) PASS: current={current_doc['total']} <= baseline={baseline_total} "
        f"across {len(counts)} file(s){shrink_note}."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
