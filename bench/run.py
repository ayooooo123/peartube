#!/usr/bin/env python3
"""Unified CLI for the PearTube Rust vs Bare/JS benchmark & differential eval harness.

Subcommands:
  prepare  Generate deterministic fixture, capture build/target fingerprints, and
           write a seeded counterbalanced AB/BA `plan.json` with SHA-256.
  run      Execute negative controls, warmups, and planned trials, writing
           `BENCH.v1.json`, Apache-Otava `runs.jsonl`, and `telemetry.jsonl`.
  verify   Audit `BENCH.v1.json`: validate schema, recompute all statistics,
           verify external verifier proofs, check differential parity, and
           enforce all 7 `benchmark-vet` gates.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from bench.cases import p2p_range_16m
from bench.lib import hostguard
from bench.lib.schema_check import compute_summary, verify_bench_record
from bench.lib.stats import (
    DEFAULT_BOOTSTRAP_RESAMPLES,
    generate_abba_plan,
    plan_sha256,
    to_otava_record,
)


def _file_sha256(path: Path) -> str | None:
    if not path.is_file():
        return None
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(65_536), b""):
            h.update(chunk)
    return h.hexdigest()


def _git_info(repo: Path) -> tuple[str | None, bool | None]:
    try:
        sha = subprocess.check_output(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            text=True,
            stderr=subprocess.DEVNULL,
        ).strip()
        dirty = bool(
            subprocess.check_output(
                ["git", "-C", str(repo), "status", "--porcelain"],
                text=True,
                stderr=subprocess.DEVNULL,
            ).strip()
        )
        return sha, dirty
    except (OSError, subprocess.CalledProcessError):
        return None, None


def _cmd_version(argv: list[str]) -> str | None:
    try:
        out = subprocess.check_output(argv, text=True, stderr=subprocess.STDOUT, timeout=10)
        return out.strip().splitlines()[0] if out.strip() else None
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return None


def _collect_builds(
    *,
    arms: tuple[str, ...],
    bare_bin: str | None,
    rust_serve_bin: str | None,
    rust_repo: str | None,
) -> dict[str, Any]:
    repo_sha, repo_dirty = _git_info(REPO_ROOT)
    pkg_lock_sha = _file_sha256(REPO_ROOT / "package-lock.json")
    native_lock_sha = _file_sha256(REPO_ROOT / "native.lock")

    js_present = "js" in arms
    js_runtime = None
    js_artifact_sha = None
    if js_present:
        resolved_bare = p2p_range_16m.resolve_bare_binary(explicit=bare_bin)
        bare_ver = _cmd_version([str(resolved_bare), "--version"]) or "unknown"
        js_runtime = f"bare {bare_ver}"
        js_artifact_sha = _file_sha256(resolved_bare)

    rust_present = "rust" in arms
    rust_shas: dict[str, str] = {}
    rust_dirty: bool | None = None
    rust_lock_sha = native_lock_sha
    rust_toolchain = None
    rust_artifact_sha = None
    rust_argv: list[str] = []
    if rust_present:
        if rust_repo:
            r_sha, rust_dirty = _git_info(Path(rust_repo))
            if r_sha:
                rust_shas["peartube_native"] = r_sha
            cargo_lock = _file_sha256(Path(rust_repo) / "Cargo.lock")
            if cargo_lock:
                rust_lock_sha = cargo_lock
        else:
            try:
                lock_data = json.loads((REPO_ROOT / "native.lock").read_text(encoding="utf-8"))
                if lock_data.get("commit"):
                    rust_shas["peartube_native"] = str(lock_data["commit"])
            except OSError:
                pass
        rust_toolchain = _cmd_version(["rustc", "--version"])
        if rust_serve_bin:
            rust_artifact_sha = _file_sha256(Path(rust_serve_bin))
            rust_argv = ["cargo", "build", "--release"]

    return {
        "js": {
            "present": js_present,
            "shas": {"peartube": repo_sha or "unknown"} if js_present else {},
            "dirty": repo_dirty if js_present else None,
            "lock_sha256": pkg_lock_sha if js_present else None,
            "runtime": js_runtime,
            "toolchain": _cmd_version(["npm", "--version"]) if js_present else None,
            "build_argv": ["bare", "bench/adapters/bare_receiver.mjs"] if js_present else [],
            "features": ["worklet"],
            "artifact_sha256": js_artifact_sha,
        },
        "rust": {
            "present": rust_present,
            "shas": rust_shas,
            "dirty": rust_dirty,
            "lock_sha256": rust_lock_sha if rust_present else None,
            "runtime": "native-rust-release" if rust_present else None,
            "toolchain": rust_toolchain,
            "build_argv": rust_argv,
            "features": ["release"] if rust_present else [],
            "artifact_sha256": rust_artifact_sha,
        },
    }


def _parse_cpus(raw: str | None) -> list[int] | None:
    if not raw:
        return None
    cpus: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if "-" in part:
            lo, hi = part.split("-", 1)
            cpus.extend(range(int(lo), int(hi) + 1))
        elif part:
            cpus.append(int(part))
    return cpus


def cmd_prepare(args: argparse.Namespace) -> int:
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    arms = tuple(a.strip() for a in args.arms.split(",") if a.strip())
    if not arms or any(a not in ("js", "rust") for a in arms):
        raise SystemExit("--arms must be a comma list of 'js' and/or 'rust'")

    pairs = args.pairs
    if pairs is None:
        pairs = 6 if args.profile == "nuc-full" else 1

    fixture_path = out_dir / "fixtures" / f"{p2p_range_16m.CASE_ID}.bin"
    fixture = p2p_range_16m.generate_deterministic_fixture(
        fixture_path,
        size_bytes=args.fixture_bytes,
        seed=args.seed,
    )

    order = generate_abba_plan(pairs=pairs, seed=args.seed, arms=arms)
    plan_body: dict[str, Any] = {
        "seed": args.seed,
        "pairs": pairs,
        "order": order,
        "warmups": args.warmups,
        "cases": [p2p_range_16m.CASE_ID],
        "exclusion_rules": {
            "drop_silently": False,
            "max_busy": args.max_busy,
            "max_load_per_core": args.max_load_per_core,
            "max_start_temp_c": args.max_start_temp,
            "max_pair_temp_delta_c": args.max_pair_temp_delta,
            "max_throttle_delta": 0,
            "max_fd_leak": args.max_fd_leak,
        },
    }
    plan_body["sha256"] = plan_sha256(plan_body)

    builds = _collect_builds(
        arms=arms,
        bare_bin=args.bare_bin,
        rust_serve_bin=args.rust_serve_bin,
        rust_repo=args.rust_repo,
    )
    affinity_cpus = _parse_cpus(args.cpus)
    target = hostguard.collect_target_info(
        str(out_dir),
        affinity_cpus=affinity_cpus,
        network_mode=args.network_mode,
        network_profile=args.network_profile,
        max_start_temp_c=args.max_start_temp,
        max_pair_temp_delta_c=args.max_pair_temp_delta,
        telemetry_artifact=str(out_dir / "telemetry.jsonl"),
    )

    preflight = hostguard.state(
        window_s=args.preflight_window,
        max_busy=args.max_busy,
        max_load_per_core=args.max_load_per_core,
        max_start_temp_c=args.max_start_temp,
    )

    run_id = args.run_id or f"bench-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-s{args.seed}"
    prepared = {
        "schema_version": 1,
        "run_id": run_id,
        "created_utc": datetime.now(timezone.utc).isoformat(),
        "profile": args.profile,
        "arms": list(arms),
        "plan": plan_body,
        "builds": builds,
        "target": target,
        "fixtures": [fixture],
        "preflight": preflight,
        "config": {
            "bare_bin": args.bare_bin,
            "rust_serve_bin": args.rust_serve_bin,
            "rust_seed_bin": args.rust_seed_bin,
        },
    }
    plan_path = out_dir / "plan.json"
    plan_path.write_text(json.dumps(prepared, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "event": "prepared",
        "run_id": run_id,
        "plan_path": str(plan_path),
        "plan_sha256": plan_body["sha256"],
        "fixture_sha256": fixture["sha256"],
        "preflight_quiet": preflight["quiet"],
        "preflight_failures": preflight["gate_failures"],
    }))
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    out_dir = Path(args.out).resolve()
    plan_path = out_dir / "plan.json"
    if not plan_path.is_file():
        raise SystemExit(f"plan.json not found in {out_dir}; run `prepare` first")
    prepared = json.loads(plan_path.read_text(encoding="utf-8"))
    plan = prepared["plan"]
    fixture = prepared["fixtures"][0]
    ex_rules = plan["exclusion_rules"]
    cfg = prepared.get("config") or {}
    bare_bin = Path(args.bare_bin or cfg["bare_bin"]) if (args.bare_bin or cfg.get("bare_bin")) else None
    rust_serve_bin = (
        Path(args.rust_serve_bin or cfg["rust_serve_bin"])
        if (args.rust_serve_bin or cfg.get("rust_serve_bin"))
        else None
    )
    rust_seed_bin = (
        Path(args.rust_seed_bin or cfg["rust_seed_bin"])
        if (args.rust_seed_bin or cfg.get("rust_seed_bin"))
        else None
    )
    affinity_prefix = (prepared.get("target") or {}).get("affinity", {}).get("command_prefix") or []
    telemetry_path = out_dir / "telemetry.jsonl"
    if telemetry_path.exists():
        telemetry_path.unlink()

    # Mandatory negative controls run once per benchmark batch before timed trials.
    neg_result = p2p_range_16m.run_negative_controls(
        fixture=fixture,
        bare_bin=bare_bin,
        rust_seed_bin=rust_seed_bin,
        timeout_s=args.timeout,
    )
    neg_summary = {
        "wrong_hash_rejected": bool(neg_result["wrong_hash_rejected"]),
        "seeder_offline_rejected": bool(neg_result["seeder_offline_rejected"]),
    }

    # Start fixed seeder for all paired trials.
    seeder_proc, seed_info = p2p_range_16m.start_seeder(
        Path(fixture["path"]),
        bare_bin=bare_bin,
        rust_seed_bin=rust_seed_bin,
        timeout_s=args.timeout,
    )

    trials: list[dict[str, Any]] = []
    otava_records: list[dict[str, Any]] = []
    try:
        arms = list(prepared.get("arms") or ["js"])
        # Warmups (recorded with warmup=True, never included in summary stats).
        for w_idx in range(int(plan.get("warmups", 0))):
            for arm_idx, arm in enumerate(arms):
                trial = p2p_range_16m.run_trial(
                    trial_id=f"warmup-{w_idx}-{arm}",
                    pair_index=w_idx,
                    order_in_pair=arm_idx,
                    arm=arm,
                    warmup=True,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg_summary,
                    bare_bin=bare_bin,
                    rust_serve_bin=rust_serve_bin,
                    affinity_prefix=affinity_prefix,
                    host_gate_kwargs={
                        "wait_s": args.quiet_wait,
                        "window_s": args.host_window,
                        "max_busy": ex_rules["max_busy"],
                        "max_load_per_core": ex_rules["max_load_per_core"],
                        "max_start_temp_c": ex_rules["max_start_temp_c"],
                    },
                    max_fd_leak=ex_rules["max_fd_leak"],
                    timeout_s=args.timeout,
                    rate_bytes_per_s=args.rate,
                    telemetry_out=telemetry_path,
                )
                trials.append(trial)

        # Timed counterbalanced AB/BA pairs.
        for block in plan["order"]:
            p_idx = int(block["pair_index"])
            pair_ref_temp: float | None = None
            for order_pos, arm in enumerate(block["arms"]):
                trial = p2p_range_16m.run_trial(
                    trial_id=f"p{p_idx:02d}-{order_pos}-{arm}",
                    pair_index=p_idx,
                    order_in_pair=order_pos,
                    arm=arm,
                    warmup=False,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg_summary,
                    bare_bin=bare_bin,
                    rust_serve_bin=rust_serve_bin,
                    affinity_prefix=affinity_prefix,
                    host_gate_kwargs={
                        "wait_s": args.quiet_wait,
                        "window_s": args.host_window,
                        "max_busy": ex_rules["max_busy"],
                        "max_load_per_core": ex_rules["max_load_per_core"],
                        "max_start_temp_c": ex_rules["max_start_temp_c"],
                        "pair_ref_temp_c": pair_ref_temp,
                        "max_pair_temp_delta_c": ex_rules["max_pair_temp_delta_c"],
                    },
                    max_fd_leak=ex_rules["max_fd_leak"],
                    timeout_s=args.timeout,
                    rate_bytes_per_s=args.rate,
                    telemetry_out=telemetry_path,
                )
                if pair_ref_temp is None and trial.get("thermal_c_start") is not None:
                    pair_ref_temp = float(trial["thermal_c_start"])
                trials.append(trial)
                otava_records.append(
                    to_otava_record(
                        trial,
                        run_id=prepared["run_id"],
                        profile=prepared["profile"],
                        builds=prepared["builds"],
                        timestamp_s=int(time.time()),
                    )
                )
    finally:
        p2p_range_16m.stop_process(seeder_proc)

    runs_jsonl_path = out_dir / "runs.jsonl"
    with open(runs_jsonl_path, "w", encoding="utf-8") as handle:
        for rec in otava_records:
            handle.write(json.dumps(rec) + "\n")

    artifacts: list[dict[str, Any]] = []
    for kind, path in (
        ("plan", plan_path),
        ("otava_runs_jsonl", runs_jsonl_path),
        ("telemetry_jsonl", telemetry_path),
    ):
        if path.is_file():
            artifacts.append(
                {
                    "kind": kind,
                    "path": str(path),
                    "sha256": _file_sha256(path),
                    "bytes": path.stat().st_size,
                }
            )

    record: dict[str, Any] = {
        "schema_version": 1,
        "run_id": prepared["run_id"],
        "created_utc": prepared["created_utc"],
        "profile": prepared["profile"],
        "outcome": "passed",
        "plan": plan,
        "builds": prepared["builds"],
        "target": prepared["target"],
        "fixtures": prepared["fixtures"],
        "trials": trials,
        "summary": [],
        "artifacts": artifacts,
    }
    require_full = prepared["profile"] != "nuc-smoke"
    record["summary"] = compute_summary(
        record,
        bootstrap_resamples=args.resamples,
        require_full_pairs=require_full,
    )
    audit = verify_bench_record(
        record,
        allow_smoke=not require_full,
        bootstrap_resamples=args.resamples,
    )
    record["outcome"] = "passed" if audit["ok"] else "failed"

    bench_path = out_dir / "BENCH.v1.json"
    bench_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "event": "run_complete",
        "run_id": record["run_id"],
        "outcome": record["outcome"],
        "bench_path": str(bench_path),
        "runs_jsonl": str(runs_jsonl_path),
        "negative_controls": neg_summary,
        "gates": audit["gates"],
        "errors": audit["errors"],
    }))
    return 0 if audit["ok"] else 1


def cmd_verify(args: argparse.Namespace) -> int:
    bench_path = Path(args.bench_json).resolve()
    record = json.loads(bench_path.read_text(encoding="utf-8"))
    audit = verify_bench_record(
        record,
        allow_smoke=args.allow_smoke,
        check_current_verifier_sha=not args.skip_verifier_sha_match,
        bootstrap_resamples=args.resamples,
    )
    print(json.dumps(audit, indent=2))
    return 0 if audit["ok"] else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="PearTube Rust vs Bare/JS benchmark & differential evaluation CLI."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_prep = sub.add_parser("prepare", help="Generate fixture and seeded AB/BA plan.json.")
    p_prep.add_argument("--out", required=True, help="Output directory for run artifacts.")
    p_prep.add_argument("--profile", choices=("nuc-smoke", "nuc-full", "pixel5a"), default="nuc-smoke")
    p_prep.add_argument("--arms", default="js,rust", help="Comma-separated arms: js, rust, or js,rust.")
    p_prep.add_argument("--pairs", type=int, default=None, help="Number of AB/BA pairs (default: 6 for nuc-full, 1 for smoke).")
    p_prep.add_argument("--warmups", type=int, default=1, help="Warmup rounds per arm.")
    p_prep.add_argument("--seed", type=int, default=20261211, help="Deterministic RNG seed.")
    p_prep.add_argument("--fixture-bytes", type=int, default=p2p_range_16m.DEFAULT_FIXTURE_BYTES)
    p_prep.add_argument("--bare-bin", default=None, help="Path to pinned Bare binary.")
    p_prep.add_argument("--rust-serve-bin", default=None, help="Path to Rust serve adapter binary.")
    p_prep.add_argument("--rust-seed-bin", default=None, help="Path to Rust seed_ab binary.")
    p_prep.add_argument("--rust-repo", default=None, help="Optional path to Rust repo for git/Cargo.lock SHA.")
    p_prep.add_argument("--cpus", default=None, help="Optional CPU list for taskset pinning (e.g. 0,2,4,6).")
    p_prep.add_argument("--network-mode", default="loopback")
    p_prep.add_argument("--network-profile", default=None)
    p_prep.add_argument("--max-busy", type=float, default=hostguard.DEFAULT_MAX_BUSY)
    p_prep.add_argument("--max-load-per-core", type=float, default=hostguard.DEFAULT_MAX_LOAD_PER_CORE)
    p_prep.add_argument("--max-start-temp", type=float, default=hostguard.DEFAULT_MAX_START_TEMP_C)
    p_prep.add_argument("--max-pair-temp-delta", type=float, default=hostguard.DEFAULT_MAX_PAIR_TEMP_DELTA_C)
    p_prep.add_argument("--max-fd-leak", type=int, default=2)
    p_prep.add_argument("--preflight-window", type=float, default=0.5)
    p_prep.add_argument("--run-id", default=None)
    p_prep.set_defaults(func=cmd_prepare)

    p_run = sub.add_parser("run", help="Execute planned benchmark trials and emit BENCH.v1.json + runs.jsonl.")
    p_run.add_argument("--out", required=True, help="Prepared run directory containing plan.json.")
    p_run.add_argument("--bare-bin", default=None)
    p_run.add_argument("--rust-serve-bin", default=None)
    p_run.add_argument("--rust-seed-bin", default=None)
    p_run.add_argument("--timeout", type=float, default=120.0)
    p_run.add_argument("--quiet-wait", type=float, default=60.0)
    p_run.add_argument("--host-window", type=float, default=0.5)
    p_run.add_argument("--rate", type=float, default=None)
    p_run.add_argument("--resamples", type=int, default=DEFAULT_BOOTSTRAP_RESAMPLES)
    p_run.set_defaults(func=cmd_run)

    p_ver = sub.add_parser("verify", help="Verify BENCH.v1.json proofs, summary stats, and 7 benchmark-vet gates.")
    p_ver.add_argument("bench_json", help="Path to BENCH.v1.json.")
    p_ver.add_argument("--allow-smoke", action="store_true", help="Allow nuc-smoke single-arm/pair thresholds.")
    p_ver.add_argument("--skip-verifier-sha-match", action="store_true", help="Do not require verifier_sha256 to match current working tree.")
    p_ver.add_argument("--resamples", type=int, default=DEFAULT_BOOTSTRAP_RESAMPLES)
    p_ver.set_defaults(func=cmd_verify)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
