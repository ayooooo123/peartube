"""Offline subprocess orchestration for the Milestone 1 playback & chaos benchmark.

Spawns the Node/Wasm driver (`bench/adapters/playback_wasm_driver.mjs`) under
`bench.lib.telemetry.ProcessTreeSampler`, performs the ready -> go -> done
handshake with hard timeouts and process-group cleanup, evaluates each case with
`bench.lib.playback_eval`, and writes BENCH.v1 playback records, Markdown
summaries, baselines, and control evidence.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import select
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from bench.cases.playback_cases import (
    CONTROL_DEFS,
    DEFAULT_NETWORK_PROFILE,
    DEFAULT_SEED,
    PLAYBACK_CASES,
    PLAYBACK_PROFILES,
    SOURCE_CASE_DEFS,
    build_driver_config,
    build_plan,
    default_sla,
    default_tolerances,
    profile_config,
)
from bench.lib.playback_eval import (
    build_baseline,
    build_summary_rows,
    compact_telemetry,
    compare_to_baseline,
    evaluate_trial,
    judge_control,
    metric_spec,
)
from bench.lib.stats import plan_sha256
from bench.lib.telemetry import ProcessTreeSampler

REPO_ROOT = Path(__file__).resolve().parents[2]
DRIVER = REPO_ROOT / "bench" / "adapters" / "playback_wasm_driver.mjs"
SOURCE_MODEL = REPO_ROOT / "bench" / "adapters" / "playback_source_sim.mjs"
WASM_PATH = REPO_ROOT / "web" / "assets" / "peartube_web.wasm"
VIDEO_FIXTURE = REPO_ROOT / "bench" / "fixtures" / "synthetic_av.mp4"
AUDIO_FIXTURE = REPO_ROOT / "bench" / "fixtures" / "synthetic_audio.wav"
WASM_REL = "web/assets/peartube_web.wasm"
VIDEO_REL = "bench/fixtures/synthetic_av.mp4"
AUDIO_REL = "bench/fixtures/synthetic_audio.wav"
FIXTURE_GENERATOR = "deterministic synthetic fixture committed in repository (see bench/README.md)"
DEFAULT_CASE_TIMEOUT_S = 180.0
DEFAULT_REFERENCE_TIMEOUT_S = 120.0


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def fixture_metadata() -> dict[str, dict[str, Any]]:
    """Validate committed synthetic fixtures and return neutral metadata."""
    for path in (WASM_PATH, VIDEO_FIXTURE, AUDIO_FIXTURE, DRIVER, SOURCE_MODEL):
        if not path.is_file():
            raise FileNotFoundError(f"required playback asset missing: {path}")
    video = {
        "id": "synthetic_av_v1",
        "bytes": VIDEO_FIXTURE.stat().st_size,
        "sha256": _sha256_file(VIDEO_FIXTURE),
        "seed": DEFAULT_SEED,
        "generator": FIXTURE_GENERATOR,
        "path": VIDEO_REL,
    }
    audio = {
        "id": "synthetic_audio_v1",
        "bytes": AUDIO_FIXTURE.stat().st_size,
        "sha256": _sha256_file(AUDIO_FIXTURE),
        "seed": DEFAULT_SEED,
        "generator": FIXTURE_GENERATOR,
        "path": AUDIO_REL,
    }
    return {
        "video": video,
        "audio": audio,
        "wasm_sha256": _sha256_file(WASM_PATH),
        "wasm_bytes": WASM_PATH.stat().st_size,
    }


def _node_bin() -> str:
    node = os.environ.get("PEARTUBE_NODE_BIN") or shutil.which("node")
    if not node:
        raise RuntimeError("node binary not found (set PEARTUBE_NODE_BIN or PATH)")
    return node


def _write_json(path: Path, obj: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=2, sort_keys=False) + "\n", encoding="utf-8")


def _read_json_line(proc: subprocess.Popen[bytes], timeout_s: float, buf: bytearray) -> tuple[dict[str, Any], bytearray]:
    deadline = time.monotonic() + timeout_s
    while True:
        idx = buf.find(b"\n")
        if idx >= 0:
            line = bytes(buf[:idx]).decode("utf-8", errors="replace").strip()
            del buf[: idx + 1]
            if not line:
                continue
            return json.loads(line), buf
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"no driver handshake line within {timeout_s:.1f}s")
        ready, _, _ = select.select([proc.stdout], [], [], remaining)
        if not ready:
            raise TimeoutError(f"no driver handshake line within {timeout_s:.1f}s")
        chunk = os.read(proc.stdout.fileno(), 65536)
        if not chunk:
            raise EOFError("driver stdout closed before handshake line")
        buf.extend(chunk)


def _kill_process_group(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


def _read_stderr(proc: subprocess.Popen[bytes]) -> str:
    try:
        if proc.stderr is not None:
            return proc.stderr.read().decode("utf-8", errors="replace")[-800:]
    except OSError:
        pass
    return ""


def run_reference(
    out_dir: Path,
    *,
    profile: str,
    seed: int,
    network_profile: str,
    fixtures: dict[str, Any],
    config: dict[str, Any] | None = None,
    timeout_s: float = DEFAULT_REFERENCE_TIMEOUT_S,
) -> dict[str, Any]:
    """Run the driver's reference mode: decode real frames through the Wasm engine."""
    out_dir.mkdir(parents=True, exist_ok=True)
    ref_path = out_dir / "reference_frames.json"
    plan_path = out_dir / "reference_plan.json"
    plan = build_plan(
        mode="reference",
        case=None,
        profile_name=profile,
        seed=seed,
        network_profile=network_profile,
        wasm_path=WASM_REL,
        video_fixture=fixtures["video"],
        audio_fixture=fixtures["audio"],
        config=config or build_driver_config(profile),
    )
    _write_json(plan_path, plan)
    proc = subprocess.run(
        [_node_bin(), str(DRIVER), "--plan", str(plan_path), "--out", str(ref_path)],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout_s,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace")[-1200:]
        raise RuntimeError(f"reference decode failed (rc={proc.returncode}): {err}")
    ref = json.loads(ref_path.read_text(encoding="utf-8"))
    if ref.get("engine_sha256") != fixtures["wasm_sha256"]:
        raise RuntimeError("reference engine_sha256 mismatch with current wasm")
    if ref.get("fixture_sha256") != fixtures["video"]["sha256"]:
        raise RuntimeError("reference fixture_sha256 mismatch with synthetic_av_v1")
    if not ref.get("frames"):
        raise RuntimeError("reference decode produced zero frames")
    return ref


def run_case_process(
    case_id: str,
    *,
    profile: str,
    config: dict[str, Any],
    out_dir: Path,
    reference_path: Path,
    seed: int,
    network_profile: str,
    fixtures: dict[str, Any],
    timeout_s: float = DEFAULT_CASE_TIMEOUT_S,
    artifact_prefix: str = "cases",
) -> dict[str, Any]:
    """Run one driver case with ready/go handshake and process-tree telemetry."""
    case_dir = out_dir / artifact_prefix
    case_dir.mkdir(parents=True, exist_ok=True)
    safe = case_id if artifact_prefix == "cases" else f"{artifact_prefix}-{case_id}"
    plan_path = case_dir / f"{safe}.plan.json"
    result_path = case_dir / f"{safe}.result.json"
    if result_path.exists():
        result_path.unlink()
    plan = build_plan(
        mode="case",
        case=case_id,
        profile_name=profile,
        seed=seed,
        network_profile=network_profile,
        wasm_path=WASM_REL,
        video_fixture=fixtures["video"],
        audio_fixture=fixtures["audio"],
        reference_path=str(reference_path),
        config=config,
    )
    _write_json(plan_path, plan)
    started = time.monotonic()
    started_utc = datetime.now(timezone.utc).isoformat()
    proc = subprocess.Popen(
        [_node_bin(), str(DRIVER), "--plan", str(plan_path), "--out", str(result_path)],
        cwd=str(REPO_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
        bufsize=0,
    )
    sampler: ProcessTreeSampler | None = None
    telemetry_summary: dict[str, Any] | None = None
    timed_out = False
    timeout_ms = None
    driver_errors: list[str] = []
    stderr_tail = ""
    result: dict[str, Any] | None = None
    buf = bytearray()
    try:
        try:
            ready, buf = _read_json_line(proc, 90.0, buf)
        except (TimeoutError, EOFError, json.JSONDecodeError) as exc:
            timed_out = isinstance(exc, TimeoutError)
            driver_errors.append(f"driver_not_ready: {exc}")
            _kill_process_group(proc)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            stderr_tail = _read_stderr(proc)
            return {
                "case": case_id,
                "result": None,
                "telemetry": compact_telemetry(None),
                "telemetry_raw": None,
                "timed_out": timed_out,
                "timeout_ms": None,
                "wall_ms": round((time.monotonic() - started) * 1000, 3),
                "driver_errors": driver_errors,
                "stderr_tail": stderr_tail,
                "returncode": proc.returncode,
                "started_utc": started_utc,
                "plan_path": plan_path,
                "result_path": result_path,
            }
        if ready.get("event") != "ready":
            driver_errors.append(f"driver_bad_ready_event: {ready!r}")
        if ready.get("engine_sha256") != fixtures["wasm_sha256"]:
            driver_errors.append("driver_engine_sha_mismatch")
        sampler = ProcessTreeSampler(proc.pid, interval_s=0.05)
        sampler.start()
        try:
            if proc.stdin is None:
                raise RuntimeError("driver stdin unavailable")
            proc.stdin.write(b"go\n")
            proc.stdin.flush()
            done, buf = _read_json_line(proc, timeout_s, buf)
            if done.get("event") != "done":
                driver_errors.append(f"driver_bad_done_event: {done!r}")
        except TimeoutError as exc:
            timed_out = True
            timeout_ms = timeout_s * 1000.0
            driver_errors.append(f"driver_timeout: {exc}")
        except (EOFError, json.JSONDecodeError) as exc:
            driver_errors.append(f"driver_handshake_error: {exc}")
        # Stop telemetry while the driver is still alive waiting for stdin EOF.
        telemetry_summary = sampler.stop()
        if proc.stdin is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _kill_process_group(proc)
            proc.wait(timeout=5)
        stderr_tail = _read_stderr(proc)
        if proc.returncode not in (0, None) and not timed_out:
            driver_errors.append(f"driver_nonzero_exit: rc={proc.returncode}")
        if result_path.is_file():
            try:
                result = json.loads(result_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                driver_errors.append(f"driver_result_invalid_json: {exc}")
        elif not timed_out:
            driver_errors.append("driver_result_missing")
    finally:
        if sampler is not None and telemetry_summary is None:
            try:
                telemetry_summary = sampler.stop()
            except Exception:
                pass
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    pass
    tel_compact = compact_telemetry(telemetry_summary)
    if telemetry_summary is not None:
        _write_json(case_dir / f"{safe}.telemetry.json", telemetry_summary)
    if result_path.is_file():
        # Keep raw result artifact on disk regardless of evaluation outcome.
        pass
    return {
        "case": case_id,
        "result": result,
        "telemetry": tel_compact,
        "telemetry_raw": telemetry_summary,
        "timed_out": timed_out,
        "timeout_ms": timeout_ms,
        "wall_ms": round((time.monotonic() - started) * 1000, 3),
        "driver_errors": driver_errors,
        "stderr_tail": stderr_tail,
        "returncode": proc.returncode,
        "started_utc": started_utc,
        "plan_path": plan_path,
        "result_path": result_path,
    }


def _build_target(network_profile: str) -> dict[str, Any]:
    cpu_model = "unknown"
    physical = None
    try:
        cpuinfo = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="replace")
        for line in cpuinfo.splitlines():
            if line.lower().startswith("model name") and ":" in line:
                cpu_model = line.split(":", 1)[1].strip()
                break
        cores_line = next(
            (line for line in cpuinfo.splitlines() if line.lower().startswith("cpu cores")),
            None,
        )
        if cores_line and ":" in cores_line:
            physical = int(cores_line.split(":", 1)[1].strip())
    except OSError:
        pass
    logical = os.cpu_count() or 1
    physical = physical or max(1, logical // 2)
    ram_bytes = None
    try:
        meminfo = Path("/proc/meminfo").read_text(encoding="utf-8", errors="replace")
        for line in meminfo.splitlines():
            if line.startswith("MemTotal:"):
                parts = line.split()
                if len(parts) >= 2:
                    ram_bytes = int(parts[1]) * 1024
                break
    except (OSError, ValueError):
        pass
    return {
        "host": "offline-runner",
        "kernel": f"{platform.system().lower()} {platform.machine()}",
        "cpu": {
            "model": cpu_model or "unknown",
            "logical_cores": logical,
            "physical_cores": physical,
            "governors": [],
            "governor_match": True,
        },
        "ram_bytes": ram_bytes,
        "filesystem": "offline-local-replay",
        "affinity": {"enabled": False, "cpus": [], "command_prefix": []},
        "network": {"mode": "offline-local-replay", "profile": network_profile},
        "thermal_policy": {
            "max_start_temp_c": 90.0,
            "max_pair_temp_delta_c": 5.0,
            "require_zero_throttle": False,
        },
        "telemetry_artifact": "compact-in-trials.proof.telemetry",
    }


def _builds(engine_sha: str) -> dict[str, Any]:
    absent = {
        "present": False,
        "shas": {},
        "dirty": None,
        "lock_sha256": None,
        "runtime": None,
        "toolchain": None,
        "build_argv": [],
        "features": [],
        "artifact_sha256": None,
    }
    return {
        "js": dict(absent),
        "rust": dict(absent),
        "wasm": {
            "present": True,
            "shas": {"wasm_sha256": engine_sha},
            "dirty": False,
            "lock_sha256": None,
            "runtime": "wasm",
            "toolchain": "shipped-web-assets",
            "build_argv": [],
            "features": ["simd128"],
            "artifact_sha256": engine_sha,
        },
    }


def _artifact_entry(kind: str, path: Path, rel_path: str) -> dict[str, Any]:
    return {
        "kind": kind,
        "path": rel_path,
        "sha256": _sha256_file(path),
        "bytes": path.stat().st_size,
    }


def _write_summary_md(
    path: Path,
    record: dict[str, Any],
    *,
    baseline_result: dict[str, Any] | None = None,
) -> None:
    playback = record.get("playback") or {}
    fixtures = record.get("fixtures") or []
    lines: list[str] = []
    lines.append("# PearTube offline multi-source playback & chaos benchmark")
    lines.append("")
    lines.append(f"- Profile: `{record.get('profile')}`")
    lines.append(f"- Run ID: `{record.get('run_id')}`")
    lines.append(f"- Outcome: **{record.get('outcome')}** (gate_passed={playback.get('gate_passed')})")
    lines.append(f"- Seed: `{(record.get('plan') or {}).get('seed')}`")
    lines.append(f"- Network profile: `{playback.get('network_profile')}`")
    lines.append(
        f"- Engine: `{playback.get('driver')}` -> `web/assets/peartube_web.wasm` "
        f"sha256 `{(record.get('builds') or {}).get('wasm', {}).get('artifact_sha256')}`"
    )
    for fx in fixtures:
        lines.append(f"- Fixture `{fx.get('id')}`: {fx.get('bytes')} bytes, sha256 `{fx.get('sha256')}`")
    lines.append("")
    lines.append("## Case assertions")
    lines.append("")
    lines.append("| Case | OK | Errors |")
    lines.append("| --- | --- | --- |")
    for trial in record.get("trials") or []:
        errs = "; ".join(trial.get("errors") or [])
        lines.append(f"| `{trial.get('case')}` | {'PASS' if trial.get('ok') else 'FAIL'} | {errs} |")
    lines.append("")
    lines.append("## Latency and recovery stats (ms unless noted)")
    lines.append("")
    lines.append("| Case | Metric | n | p50 | p95 | max | Tolerance |")
    lines.append("| --- | --- | ---: | ---: | ---: | ---: | --- |")
    for row in record.get("summary") or []:
        stats = row.get("stats") or {}
        lines.append(
            f"| `{row.get('case')}` | `{row.get('metric')}` ({row.get('unit')}) | "
            f"{stats.get('n')} | {stats.get('p50')} | {stats.get('p95')} | "
            f"{stats.get('max')} | {row.get('tolerance')} |"
        )
    if baseline_result is not None:
        lines.append("")
        lines.append("## Baseline regression check")
        lines.append("")
        lines.append(f"- Baseline profile: `{baseline_result.get('baseline_profile')}`")
        lines.append(f"- Result: **{'PASS' if baseline_result.get('ok') else 'FAIL'}**")
        if baseline_result.get("errors"):
            for err in baseline_result.get("errors") or []:
                lines.append(f"- FAIL: {err}")
        lines.append("")
        lines.append("| Case | Metric | Tolerance | Stat | Baseline | Current | Limit | Pass |")
        lines.append("| --- | --- | --- | --- | ---: | ---: | ---: | --- |")
        for comp in baseline_result.get("comparisons") or []:
            for check in comp.get("checks") or []:
                lines.append(
                    f"| `{comp.get('case')}` | `{comp.get('metric')}` | "
                    f"{comp.get('tolerance_class')} | {check.get('stat')} | "
                    f"{check.get('baseline')} | {check.get('current')} | "
                    f"{check.get('limit')} | {'PASS' if check.get('passed') else 'FAIL'} |"
                )
    lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def _write_controls_md(path: Path, payload: dict[str, Any]) -> None:
    lines: list[str] = []
    lines.append("# PearTube offline playback & chaos positive/negative controls")
    lines.append("")
    lines.append(f"- Profile: `{payload.get('profile')}`")
    lines.append(f"- Seed: `{payload.get('seed')}`")
    lines.append(f"- Network profile: `{payload.get('network_profile')}`")
    lines.append(f"- Engine sha256: `{payload.get('engine_sha256')}`")
    lines.append(f"- All controls passed: **{payload.get('passed')}**")
    lines.append("")
    lines.append("| Control | Case | Faults | Expect fail | Expected error | Observed ok | Matched | Passed | Resource proof |")
    lines.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
    for ctrl in payload.get("controls") or []:
        tel = ctrl.get("telemetry") or {}
        proof = (
            f"fd_delta={tel.get('fd_delta')} rss_peak_growth={tel.get('rss_peak_growth_bytes')} "
            f"timeout={ctrl.get('timed_out')}"
        )
        lines.append(
            f"| `{ctrl.get('name')}` | `{ctrl.get('case')}` | "
            f"{','.join(ctrl.get('faults') or []) or '-'} | {ctrl.get('expect_fail')} | "
            f"`{ctrl.get('expected_error')}` | {ctrl.get('observed_ok')} | "
            f"{ctrl.get('matched_expected_error')} | {'PASS' if ctrl.get('passed') else 'FAIL'} | {proof} |"
        )
    lines.append("")
    lines.append("## Control details")
    lines.append("")
    for ctrl in payload.get("controls") or []:
        lines.append(f"### {ctrl.get('name')}")
        lines.append("")
        lines.append(f"- Reason: {ctrl.get('reason')}")
        lines.append(f"- Errors: {ctrl.get('errors')}")
        lines.append(f"- Duration ms: {ctrl.get('duration_ms')}")
        lines.append(f"- Artifacts: `{ctrl.get('result_artifact')}`, `{ctrl.get('telemetry_artifact')}`")
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def run_playback_suite(
    *,
    out_dir: Path,
    profile: str = "playback-pr",
    seed: int = DEFAULT_SEED,
    network_profile: str = DEFAULT_NETWORK_PROFILE,
    baseline_path: Path | None = None,
    update_baseline_path: Path | None = None,
    case_timeout_s: float = DEFAULT_CASE_TIMEOUT_S,
    overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if profile not in PLAYBACK_PROFILES:
        raise ValueError(f"unknown playback profile: {profile!r}")
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures = fixture_metadata()
    config = build_driver_config(profile, faults=(), overrides=overrides)
    sla = default_sla()
    tolerances = default_tolerances()
    reference = run_reference(
        out_dir,
        profile=profile,
        seed=seed,
        network_profile=network_profile,
        fixtures=fixtures,
        config=config,
    )
    ref_path = out_dir / "reference_frames.json"
    trials: list[dict[str, Any]] = []
    total_start = time.monotonic()
    cases = list(PLAYBACK_CASES)
    for idx, case_id in enumerate(cases):
        run = run_case_process(
            case_id,
            profile=profile,
            config=config,
            out_dir=out_dir,
            reference_path=ref_path,
            seed=seed,
            network_profile=network_profile,
            fixtures=fixtures,
            timeout_s=case_timeout_s,
        )
        evaluation = evaluate_trial(
            case_id,
            run["result"],
            run["telemetry"],
            config=config,
            sla=sla,
            engine_sha256=fixtures["wasm_sha256"],
            fixture_shas={
                "video": fixtures["video"]["sha256"],
                "audio": fixtures["audio"]["sha256"],
            },
            timed_out=run["timed_out"],
            timeout_ms=run["timeout_ms"],
            driver_errors=run["driver_errors"],
        )
        trial_id = case_id
        trials.append(
            {
                "kind": "playback",
                "trial_id": trial_id,
                "pair_index": idx,
                "order_in_pair": 0,
                "arm": "wasm",
                "case": case_id,
                "warmup": False,
                "started_utc": run["started_utc"],
                "ok": bool(evaluation["ok"]),
                "excluded": False,
                "errors": list(evaluation["errors"]),
                "metrics": evaluation["metrics"],
                "samples": evaluation["samples"],
                "proof": {
                    "engine_sha256": fixtures["wasm_sha256"],
                    "video_fixture_sha256": fixtures["video"]["sha256"],
                    "audio_fixture_sha256": fixtures["audio"]["sha256"],
                    "reference_engine_sha256": reference.get("engine_sha256"),
                    "telemetry": run["telemetry"],
                    "raw_result": run["result"],
                    "driver_ok": bool(run["result"].get("ok")) if isinstance(run["result"], dict) else False,
                    "timeout": bool(run["timed_out"]),
                    "timeout_ms": run["timeout_ms"],
                    "wall_ms": run["wall_ms"],
                    "stderr_tail": run["stderr_tail"],
                    "raw_result_artifact": f"cases/{case_id}.result.json",
                    "raw_telemetry_artifact": f"cases/{case_id}.telemetry.json",
                },
            }
        )
    summary_rows = build_summary_rows(trials)
    plan_wo_sha = {
        "seed": seed,
        "pairs": len(cases),
        "order": [{"pair_index": i, "arms": ["wasm"]} for i in range(len(cases))],
        "warmups": 0,
        "cases": cases,
        "exclusion_rules": {
            "drop_silently": False,
            "max_busy": 0,
            "max_load_per_core": 0,
            "max_start_temp_c": 90,
            "max_pair_temp_delta_c": 5,
            "max_throttle_delta": 0,
            "max_fd_leak": int(sla.get("max_fd_delta", 2)),
        },
    }
    plan_doc = dict(plan_wo_sha)
    plan_doc["sha256"] = plan_sha256(plan_wo_sha)
    created = datetime.now(timezone.utc)
    run_id = f"playback-{profile}-{created.strftime('%Y%m%dT%H%M%SZ')}-{fixtures['wasm_sha256'][:8]}"
    playback: dict[str, Any] = {
        "harness": "offline-multi-source-wasm-v1",
        "driver": "bench/adapters/playback_wasm_driver.mjs",
        "source_model": "bench/adapters/playback_source_sim.mjs",
        "profile_config": profile_config(profile),
        "config": config,
        "network_profile": network_profile,
        "seed": seed,
        "slas": sla,
        "tolerances": tolerances,
        "gate_passed": False,
        "baseline_check": None,
    }
    record: dict[str, Any] = {
        "schema_version": 1,
        "kind": "playback",
        "run_id": run_id,
        "created_utc": created.isoformat(),
        "profile": profile,
        "outcome": "failed",
        "plan": plan_doc,
        "builds": _builds(fixtures["wasm_sha256"]),
        "target": _build_target(network_profile),
        "fixtures": [fixtures["video"], fixtures["audio"]],
        "trials": trials,
        "summary": summary_rows,
        "playback": playback,
        "artifacts": [],
    }
    baseline_result: dict[str, Any] | None = None
    if baseline_path is not None:
        baseline_doc = json.loads(Path(baseline_path).read_text(encoding="utf-8"))
        baseline_result = compare_to_baseline(summary_rows, baseline_doc, tolerances)
        playback["baseline_check"] = baseline_result
    all_cases_ok = all(bool(t.get("ok")) and not t.get("errors") for t in trials)
    baseline_ok = baseline_result is None or bool(baseline_result.get("ok"))
    gate_passed = all_cases_ok and baseline_ok
    playback["gate_passed"] = gate_passed
    record["outcome"] = "passed" if gate_passed else "failed"
    playback["wall_seconds"] = round(time.monotonic() - total_start, 3)
    # Write summary + raw artifacts, then record with artifact hashes.
    summary_path = out_dir / "summary.md"
    _write_summary_md(summary_path, record, baseline_result=baseline_result)
    artifacts: list[dict[str, Any]] = [
        _artifact_entry("summary_markdown", summary_path, "summary.md"),
        _artifact_entry("reference_frames", ref_path, "reference_frames.json"),
    ]
    for case_id in cases:
        res_path = out_dir / "cases" / f"{case_id}.result.json"
        tel_path = out_dir / "cases" / f"{case_id}.telemetry.json"
        if res_path.is_file():
            artifacts.append(_artifact_entry("case_result", res_path, f"cases/{case_id}.result.json"))
        if tel_path.is_file():
            artifacts.append(
                _artifact_entry("case_telemetry", tel_path, f"cases/{case_id}.telemetry.json")
            )
    record["artifacts"] = artifacts
    bench_path = out_dir / "BENCH.v1.json"
    _write_json(bench_path, record)
    baseline_written = None
    if update_baseline_path is not None:
        if not gate_passed:
            raise RuntimeError("refusing to update baseline from a failed playback run")
        baseline_doc = build_baseline(record)
        out_baseline = Path(update_baseline_path)
        out_baseline.parent.mkdir(parents=True, exist_ok=True)
        _write_json(out_baseline, baseline_doc)
        baseline_written = str(out_baseline)
    return {
        "record": record,
        "record_path": str(bench_path),
        "summary_path": str(summary_path),
        "reference_path": str(ref_path),
        "baseline_result": baseline_result,
        "baseline_written": baseline_written,
        "ok": gate_passed,
    }


def run_playback_controls(
    *,
    out_dir: Path,
    seed: int = DEFAULT_SEED,
    network_profile: str = DEFAULT_NETWORK_PROFILE,
) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures = fixture_metadata()
    profile = "playback-control"
    base_config = build_driver_config(profile)
    reference = run_reference(
        out_dir,
        profile=profile,
        seed=seed,
        network_profile=network_profile,
        fixtures=fixtures,
        config=base_config,
    )
    ref_path = out_dir / "reference_frames.json"
    results: list[dict[str, Any]] = []
    for ctrl in CONTROL_DEFS:
        config = build_driver_config(profile, faults=list(ctrl.faults))
        run = run_case_process(
            ctrl.case,
            profile=profile,
            config=config,
            out_dir=out_dir,
            reference_path=ref_path,
            seed=seed,
            network_profile=network_profile,
            fixtures=fixtures,
            timeout_s=ctrl.timeout_s,
            artifact_prefix=ctrl.name,
        )
        evaluation = evaluate_trial(
            ctrl.case,
            run["result"],
            run["telemetry"],
            config=config,
            sla=default_sla(),
            engine_sha256=fixtures["wasm_sha256"],
            fixture_shas={
                "video": fixtures["video"]["sha256"],
                "audio": fixtures["audio"]["sha256"],
            },
            timed_out=run["timed_out"],
            timeout_ms=run["timeout_ms"],
            driver_errors=run["driver_errors"],
        )
        judged = judge_control(
            {
                "name": ctrl.name,
                "case": ctrl.case,
                "faults": list(ctrl.faults),
                "expect_fail": ctrl.expect_fail,
                "expected_error": ctrl.expected_error,
            },
            evaluation,
        )
        results.append(
            {
                "name": ctrl.name,
                "description": ctrl.description,
                "case": ctrl.case,
                "faults": list(ctrl.faults),
                "expect_fail": ctrl.expect_fail,
                "expected_error": ctrl.expected_error,
                "observed_ok": judged["observed_ok"],
                "matched_expected_error": judged["matched_expected_error"],
                "passed": judged["passed"],
                "reason": judged["reason"],
                "errors": evaluation["errors"],
                "metrics": evaluation["metrics"],
                "samples": evaluation["samples"],
                "telemetry": run["telemetry"],
                "timed_out": run["timed_out"],
                "timeout_ms": run["timeout_ms"],
                "wall_ms": run["wall_ms"],
                "engine_sha256": fixtures["wasm_sha256"],
                "video_fixture_sha256": fixtures["video"]["sha256"],
                "audio_fixture_sha256": fixtures["audio"]["sha256"],
                "reference_engine_sha256": reference.get("engine_sha256"),
                "result_artifact": f"{ctrl.name}/{ctrl.name}-{ctrl.case}.result.json",
                "telemetry_artifact": f"{ctrl.name}/{ctrl.name}-{ctrl.case}.telemetry.json",
            }
        )
    all_passed = all(bool(r["passed"]) for r in results)
    payload = {
        "schema": "PEARTUBE_PLAYBACK_CONTROLS.v1",
        "profile": profile,
        "seed": seed,
        "network_profile": network_profile,
        "engine_sha256": fixtures["wasm_sha256"],
        "fixtures": [fixtures["video"], fixtures["audio"]],
        "passed": all_passed,
        "controls": results,
    }
    controls_json = out_dir / "controls.json"
    _write_json(controls_json, payload)
    controls_md = out_dir / "controls.md"
    _write_controls_md(controls_md, payload)
    return {
        "payload": payload,
        "controls_json": str(controls_json),
        "controls_md": str(controls_md),
        "ok": all_passed,
    }
