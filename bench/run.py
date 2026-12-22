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
from bench.cases.playback_cases import DEFAULT_NETWORK_PROFILE, DEFAULT_SEED, PLAYBACK_PROFILES
from bench.lib import hostguard
from bench.lib.playback_runner import run_playback_controls, run_playback_suite
from bench.lib.schema_check import compute_summary, verify_bench_record
from bench.lib.stats import (
    DEFAULT_BOOTSTRAP_RESAMPLES,
    generate_abba_plan,
    plan_sha256,
    to_otava_record,
)


class DigestMismatchError(RuntimeError):
    """Raised when runtime binaries, adapter, plan, or fixtures drift from prepared digests."""


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _require_executable(path_str: str, label: str, *, forbid_debug_dir: bool = False) -> Path:
    path = Path(path_str).expanduser().resolve()
    if not path.is_file() or not os.access(path, os.X_OK):
        raise SystemExit(f"{label} must be an existing executable file: {path}")
    if forbid_debug_dir and any(part.lower() == "debug" for part in path.parts):
        raise SystemExit(f"{label} must be a release binary, refusing debug path: {path}")
    return path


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
    rust_seed_bin: str | None,
    rust_repo: str | None,
) -> tuple[dict[str, Any], dict[str, Path | None], dict[str, str | None]]:
    repo_sha, repo_dirty = _git_info(REPO_ROOT)
    pkg_lock_sha = _file_sha256(REPO_ROOT / "package-lock.json")
    native_lock_sha = _file_sha256(REPO_ROOT / "native.lock")

    js_present = "js" in arms
    js_runtime = None
    js_artifact_sha = None
    # Mandatory Phase-1 controls execute via Bare + bare_receiver.mjs even when preparing Rust alone.
    try:
        resolved_bare = p2p_range_16m.resolve_bare_binary(explicit=bare_bin)
    except FileNotFoundError as exc:
        raise SystemExit(
            f"pinned Bare binary is required for mandatory controls (even for Rust-only runs): {exc}"
        ) from exc
    bare_ver = _cmd_version([str(resolved_bare), "--version"]) or "unknown"
    if resolved_bare.name.lower() in ("node", "nodejs") or "node" in bare_ver.lower():
        raise SystemExit(f"refusing Node.js binary as Bare runtime: {resolved_bare}")
    bare_bin_sha = _file_sha256(resolved_bare)
    if not _is_hex64(bare_bin_sha):
        raise SystemExit(f"failed to hash Bare binary: {resolved_bare}")
    if js_present:
        js_runtime = f"bare {bare_ver}"
        js_artifact_sha = bare_bin_sha

    rust_present = "rust" in arms
    rust_shas: dict[str, str] = {}
    rust_dirty: bool | None = None
    rust_lock_sha = native_lock_sha
    rust_toolchain = None
    rust_artifact_sha = None
    rust_argv: list[str] = []
    resolved_rust_serve: Path | None = None
    if rust_present:
        if not rust_serve_bin:
            raise SystemExit("--rust-serve-bin is required when preparing the 'rust' arm")
        resolved_rust_serve = _require_executable(
            rust_serve_bin, "--rust-serve-bin", forbid_debug_dir=True
        )
        rust_artifact_sha = _file_sha256(resolved_rust_serve)
        if not _is_hex64(rust_artifact_sha):
            raise SystemExit(f"failed to hash Rust serve binary: {resolved_rust_serve}")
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
        rust_argv = ["cargo", "build", "--release"]
    elif rust_serve_bin:
        raise SystemExit("--rust-serve-bin was provided but 'rust' is not in --arms")

    resolved_rust_seed: Path | None = None
    rust_seed_sha: str | None = None
    if rust_seed_bin:
        resolved_rust_seed = _require_executable(
            rust_seed_bin, "--rust-seed-bin", forbid_debug_dir=True
        )
        rust_seed_sha = _file_sha256(resolved_rust_seed)
        if not _is_hex64(rust_seed_sha):
            raise SystemExit(f"failed to hash Rust seed binary: {resolved_rust_seed}")

    bare_adapter_sha = _file_sha256(p2p_range_16m.BARE_ADAPTER)
    if not _is_hex64(bare_adapter_sha):
        raise SystemExit(f"failed to hash Bare adapter: {p2p_range_16m.BARE_ADAPTER}")

    builds = {
        "js": {
            "present": js_present,
            "shas": {"peartube": repo_sha or "unknown"} if js_present else {},
            "dirty": repo_dirty if js_present else None,
            "lock_sha256": pkg_lock_sha if js_present else None,
            "runtime": js_runtime,
            "toolchain": _cmd_version(["npm", "--version"]) if js_present else None,
            "build_argv": ["bare", "bench/adapters/bare_receiver.mjs"] if js_present else [],
            "features": ["worklet"] if js_present else [],
            "artifact_sha256": js_artifact_sha if js_present else None,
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
    resolved_paths: dict[str, Path | None] = {
        "bare_bin": resolved_bare,
        "rust_serve_bin": resolved_rust_serve,
        "rust_seed_bin": resolved_rust_seed,
    }
    binary_digests: dict[str, str | None] = {
        "bare_bin_sha256": bare_bin_sha,
        "bare_adapter_sha256": bare_adapter_sha,
        "rust_serve_bin_sha256": rust_artifact_sha,
        "rust_seed_bin_sha256": rust_seed_sha,
    }
    return builds, resolved_paths, binary_digests


def verify_prepared_digests(
    prepared: dict[str, Any],
    *,
    bare_bin: str | None = None,
    rust_serve_bin: str | None = None,
    rust_seed_bin: str | None = None,
) -> dict[str, Path | None]:
    """Verify plan, fixture payloads, adapter, and runtime binaries against prepared digests."""
    plan = prepared.get("plan")
    if not isinstance(plan, dict) or plan.get("sha256") != plan_sha256(plan):
        raise DigestMismatchError("plan.json plan.sha256 mismatch; refusing to run tampered plan")

    digests = prepared.get("digests")
    if not isinstance(digests, dict):
        raise DigestMismatchError("plan.json missing prepared digests manifest; re-run prepare")

    builds = prepared.get("builds") or {}
    cfg = prepared.get("config") or {}

    # 1. Verify every prepared fixture payload on disk.
    fixtures = prepared.get("fixtures") or []
    fixture_digests = digests.get("fixtures")
    if not fixtures or not isinstance(fixture_digests, dict):
        raise DigestMismatchError("plan.json missing prepared fixture digests")
    for fx in fixtures:
        fx_id = fx.get("id")
        fx_path = Path(str(fx.get("path", "")))
        expected_fx = fixture_digests.get(fx_id)
        if not isinstance(expected_fx, dict):
            raise DigestMismatchError(f"fixture {fx_id!r} missing from prepared digests manifest")
        expected_sha = expected_fx.get("sha256")
        expected_bytes = expected_fx.get("bytes")
        if not _is_hex64(expected_sha) or expected_sha != fx.get("sha256"):
            raise DigestMismatchError(f"fixture {fx_id!r} digest entry disagrees with fixtures[]")
        if not fx_path.is_file():
            raise DigestMismatchError(f"prepared fixture missing on disk: {fx_path}")
        actual_bytes = fx_path.stat().st_size
        if actual_bytes != expected_bytes or actual_bytes != fx.get("bytes"):
            raise DigestMismatchError(
                f"fixture {fx_id!r} size mismatch: on disk {actual_bytes} != prepared {expected_bytes}"
            )
        actual_sha = _file_sha256(fx_path)
        if actual_sha != expected_sha:
            raise DigestMismatchError(
                f"fixture {fx_id!r} SHA-256 mismatch: on disk {actual_sha} != prepared {expected_sha}"
            )

    # 2. Verify Bare adapter script digest.
    expected_adapter_sha = digests.get("bare_adapter_sha256")
    if not _is_hex64(expected_adapter_sha):
        raise DigestMismatchError("prepared manifest missing bare_adapter_sha256")
    actual_adapter_sha = _file_sha256(p2p_range_16m.BARE_ADAPTER)
    if actual_adapter_sha != expected_adapter_sha:
        raise DigestMismatchError(
            f"bare_receiver.mjs SHA-256 mismatch: {actual_adapter_sha} != prepared {expected_adapter_sha}"
        )

    # 3. Always verify Bare binary digest (mandatory controls depend on pinned Bare even for Rust-only runs).
    js_present = bool((builds.get("js") or {}).get("present"))
    expected_bare_sha = digests.get("bare_bin_sha256")
    bare_candidate = bare_bin or cfg.get("bare_bin")
    if not _is_hex64(expected_bare_sha):
        raise DigestMismatchError("bare_bin was not hashed in prepared manifest")
    if js_present and (builds.get("js") or {}).get("artifact_sha256") != expected_bare_sha:
        raise DigestMismatchError("builds.js.artifact_sha256 disagrees with digests.bare_bin_sha256")
    if not bare_candidate:
        raise DigestMismatchError("bare_bin path missing from prepared manifest and CLI overrides")
    try:
        resolved_bare = p2p_range_16m.resolve_bare_binary(explicit=bare_candidate)
    except FileNotFoundError as exc:
        raise DigestMismatchError(f"prepared Bare binary unavailable: {exc}") from exc
    actual_bare_sha = _file_sha256(resolved_bare)
    if actual_bare_sha != expected_bare_sha:
        raise DigestMismatchError(
            f"Bare binary SHA-256 mismatch for {resolved_bare}: "
            f"{actual_bare_sha} != prepared {expected_bare_sha}"
        )

    # 4. Verify Rust serve binary digest.
    rust_present = bool((builds.get("rust") or {}).get("present"))
    expected_rust_sha = digests.get("rust_serve_bin_sha256")
    rust_serve_candidate = rust_serve_bin or cfg.get("rust_serve_bin")
    resolved_rust_serve: Path | None = None
    if rust_present:
        if not _is_hex64(expected_rust_sha):
            raise DigestMismatchError("prepared manifest missing rust_serve_bin_sha256 for rust arm")
        if (builds.get("rust") or {}).get("artifact_sha256") != expected_rust_sha:
            raise DigestMismatchError("builds.rust.artifact_sha256 disagrees with digests.rust_serve_bin_sha256")
        if not rust_serve_candidate:
            raise DigestMismatchError("rust_serve_bin missing for prepared rust arm")
        cand_path = Path(rust_serve_candidate).expanduser().resolve()
        if not cand_path.is_file() or not os.access(cand_path, os.X_OK):
            raise DigestMismatchError(f"rust_serve_bin is not an executable file: {cand_path}")
        if any(part.lower() == "debug" for part in cand_path.parts):
            raise DigestMismatchError(f"refusing debug rust_serve_bin path: {cand_path}")
        actual_rust_sha = _file_sha256(cand_path)
        if actual_rust_sha != expected_rust_sha:
            raise DigestMismatchError(
                f"rust_serve_bin SHA-256 mismatch for {cand_path}: "
                f"{actual_rust_sha} != prepared {expected_rust_sha}"
            )
        resolved_rust_serve = cand_path
    elif rust_serve_bin:
        raise DigestMismatchError("rust_serve_bin passed at run time, but rust arm was not prepared")

    # 5. Verify optional Rust seed binary digest.
    expected_seed_sha = digests.get("rust_seed_bin_sha256")
    rust_seed_candidate = rust_seed_bin or cfg.get("rust_seed_bin")
    resolved_rust_seed: Path | None = None
    if expected_seed_sha is not None:
        if not _is_hex64(expected_seed_sha):
            raise DigestMismatchError("prepared manifest has invalid rust_seed_bin_sha256")
        if not rust_seed_candidate:
            raise DigestMismatchError("rust_seed_bin was prepared but path is missing")
        seed_path = Path(rust_seed_candidate).expanduser().resolve()
        if not seed_path.is_file() or not os.access(seed_path, os.X_OK):
            raise DigestMismatchError(f"rust_seed_bin is not an executable file: {seed_path}")
        actual_seed_sha = _file_sha256(seed_path)
        if actual_seed_sha != expected_seed_sha:
            raise DigestMismatchError(
                f"rust_seed_bin SHA-256 mismatch for {seed_path}: "
                f"{actual_seed_sha} != prepared {expected_seed_sha}"
            )
        resolved_rust_seed = seed_path
    elif rust_seed_candidate:
        raise DigestMismatchError(
            f"rust_seed_bin {rust_seed_candidate} was not prepared and hashed at prepare time"
        )

    return {
        "bare_bin": resolved_bare,
        "rust_serve_bin": resolved_rust_serve,
        "rust_seed_bin": resolved_rust_seed,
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

    builds, resolved_paths, binary_digests = _collect_builds(
        arms=arms,
        bare_bin=args.bare_bin,
        rust_serve_bin=args.rust_serve_bin,
        rust_seed_bin=args.rust_seed_bin,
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
            "bare_bin": str(resolved_paths["bare_bin"]) if resolved_paths["bare_bin"] else None,
            "rust_serve_bin": (
                str(resolved_paths["rust_serve_bin"]) if resolved_paths["rust_serve_bin"] else None
            ),
            "rust_seed_bin": (
                str(resolved_paths["rust_seed_bin"]) if resolved_paths["rust_seed_bin"] else None
            ),
        },
        "digests": {
            **binary_digests,
            "fixtures": {
                fixture["id"]: {
                    "path": fixture["path"],
                    "bytes": fixture["bytes"],
                    "sha256": fixture["sha256"],
                }
            },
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
        "digests": prepared["digests"],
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
    try:
        verified_bins = verify_prepared_digests(
            prepared,
            bare_bin=args.bare_bin,
            rust_serve_bin=args.rust_serve_bin,
            rust_seed_bin=args.rust_seed_bin,
        )
    except DigestMismatchError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    plan = prepared["plan"]
    fixture = prepared["fixtures"][0]
    ex_rules = plan["exclusion_rules"]
    bare_bin = verified_bins["bare_bin"]
    rust_serve_bin = verified_bins["rust_serve_bin"]
    rust_seed_bin = verified_bins["rust_seed_bin"]
    affinity_prefix = (prepared.get("target") or {}).get("affinity", {}).get("command_prefix") or []
    telemetry_path = out_dir / "telemetry.jsonl"
    if telemetry_path.exists():
        telemetry_path.unlink()

    # Mandatory same-range positive + negative controls run once per batch before timed trials.
    neg_result = p2p_range_16m.run_negative_controls(
        fixture=fixture,
        bare_bin=bare_bin,
        rust_seed_bin=rust_seed_bin,
        timeout_s=args.timeout,
    )
    control_errors = list(neg_result.get("control_errors") or [])
    controls_teardown_ok = bool(neg_result.get("controls_teardown_ok", len(control_errors) == 0))
    neg_summary = {
        "positive_control_ok": bool(neg_result.get("positive_control_ok", True)) and controls_teardown_ok,
        "wrong_hash_rejected": bool(neg_result["wrong_hash_rejected"]) and controls_teardown_ok,
        "seeder_offline_rejected": bool(neg_result["seeder_offline_rejected"]) and controls_teardown_ok,
        "controls_teardown_ok": controls_teardown_ok,
        "control_errors": control_errors,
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
    aborted = False
    abort_reason: str | None = None
    abort_exit_code: int | None = None
    seeder_teardown: dict[str, Any] = {
        "returncode": None,
        "killed": False,
        "stray_processes_killed": False,
        "stderr": "",
    }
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
    except hostguard.BusyHost as exc:
        aborted = True
        abort_reason = str(exc)
        abort_exit_code = hostguard.EXIT_BUSY
    finally:
        seeder_teardown = p2p_range_16m.stop_process(seeder_proc)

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

    seeder_failed = (
        seeder_teardown["killed"]
        or seeder_teardown["stray_processes_killed"]
        or (seeder_teardown["returncode"] not in (0, None))
    )
    controls_failed = (not controls_teardown_ok) or bool(control_errors)
    initial_outcome = (
        "aborted"
        if aborted
        else ("failed" if (seeder_failed or controls_failed) else "passed")
    )

    record: dict[str, Any] = {
        "schema_version": 1,
        "run_id": prepared["run_id"],
        "created_utc": prepared["created_utc"],
        "profile": prepared["profile"],
        "outcome": initial_outcome,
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

    if aborted:
        record["outcome"] = "aborted"
        exit_code = abort_exit_code if abort_exit_code is not None else hostguard.EXIT_BUSY
    elif audit["ok"] and not seeder_failed and not controls_failed:
        record["outcome"] = "passed"
        exit_code = 0
    else:
        if record["outcome"] != "failed":
            record["outcome"] = "failed"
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
        exit_code = 1

    run_errors = list(audit["errors"])
    if aborted and abort_reason:
        run_errors.insert(0, abort_reason)
    if controls_failed:
        for err in control_errors:
            if err not in run_errors:
                run_errors.append(err)
    if seeder_failed:
        run_errors.append(
            f"seeder_teardown_failed: rc={seeder_teardown['returncode']}, "
            f"killed={seeder_teardown['killed']}, "
            f"stray={seeder_teardown['stray_processes_killed']}"
        )

    bench_path = out_dir / "BENCH.v1.json"
    bench_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "event": "run_complete",
        "run_id": record["run_id"],
        "outcome": record["outcome"],
        "aborted": aborted,
        "abort_reason": abort_reason,
        "completed_trials": len(trials),
        "bench_path": str(bench_path),
        "runs_jsonl": str(runs_jsonl_path),
        "negative_controls": neg_summary,
        "gates": audit["gates"],
        "errors": run_errors,
    }))
    return exit_code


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


def cmd_playback_run(args: argparse.Namespace) -> int:
    result = run_playback_suite(
        out_dir=Path(args.out),
        profile=args.profile,
        seed=args.seed,
        network_profile=args.network_profile,
        baseline_path=Path(args.baseline) if args.baseline else None,
        update_baseline_path=Path(args.update_baseline) if args.update_baseline else None,
        case_timeout_s=args.case_timeout,
    )
    record = result["record"]
    baseline = result.get("baseline_result")
    print(
        json.dumps(
            {
                "ok": result["ok"],
                "profile": record["profile"],
                "outcome": record["outcome"],
                "record_path": result["record_path"],
                "summary_path": result["summary_path"],
                "baseline_ok": None if baseline is None else baseline["ok"],
                "baseline_errors": [] if baseline is None else baseline["errors"],
                "baseline_written": result["baseline_written"],
                "failed_cases": {
                    t["case"]: t["errors"]
                    for t in record["trials"]
                    if not t["ok"] or t["errors"]
                },
            },
            indent=2,
        )
    )
    return 0 if result["ok"] else 1


def cmd_playback_controls(args: argparse.Namespace) -> int:
    result = run_playback_controls(
        out_dir=Path(args.out),
        seed=args.seed,
        network_profile=args.network_profile,
    )
    payload = result["payload"]
    print(
        json.dumps(
            {
                "ok": result["ok"],
                "passed": payload["passed"],
                "controls_json": result["controls_json"],
                "controls_md": result["controls_md"],
                "failed_controls": [
                    {"name": c["name"], "reason": c["reason"]}
                    for c in payload["controls"]
                    if not c["passed"]
                ],
            },
            indent=2,
        )
    )
    return 0 if result["ok"] else 1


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

    p_pb = sub.add_parser(
        "playback-run",
        help="Run the offline multi-source playback & chaos benchmark and emit BENCH.v1.json + summary.md.",
    )
    p_pb.add_argument("--out", required=True, help="Output directory for artifacts.")
    p_pb.add_argument("--profile", choices=PLAYBACK_PROFILES, default="playback-pr")
    p_pb.add_argument("--seed", type=int, default=DEFAULT_SEED)
    p_pb.add_argument("--network-profile", default=DEFAULT_NETWORK_PROFILE)
    p_pb.add_argument("--baseline", default=None, help="Committed baseline JSON for latency regression check.")
    p_pb.add_argument("--update-baseline", default=None, help="Write baseline JSON from this successful run.")
    p_pb.add_argument("--case-timeout", type=float, default=180.0)
    p_pb.set_defaults(func=cmd_playback_run)

    p_ctrl = sub.add_parser(
        "playback-controls",
        help="Run positive and fault-injected negative controls for the playback & chaos harness.",
    )
    p_ctrl.add_argument("--out", required=True, help="Output directory for control artifacts.")
    p_ctrl.add_argument("--seed", type=int, default=DEFAULT_SEED)
    p_ctrl.add_argument("--network-profile", default=DEFAULT_NETWORK_PROFILE)
    p_ctrl.set_defaults(func=cmd_playback_controls)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
