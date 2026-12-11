"""Phase-1 benchmark case: `p2p_range_16m` (16 MiB HTTP Range P2P streaming).

Runs a fixed seeder, starts a fresh uncached receiver (`bare_receiver.mjs` on
the repo's actual pinned `bare` binary, or a Rust serve adapter), executes the
external `bench/lib/verifier.py` in a separate process for `Range: bytes=0-16777215`,
collects engine-only process-tree telemetry + FD-leak deltas, and executes
mandatory positive and negative controls (wrong hash + seeder offline).
"""

from __future__ import annotations

import hashlib
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from bench.lib import hostguard
from bench.lib.telemetry import ProcessTreeSampler
from bench.lib.verifier import verifier_source_sha256

CASE_ID = "p2p_range_16m"
DEFAULT_FIXTURE_BYTES = 16 * 1024 * 1024  # 16 MiB
DEFAULT_FIXTURE_SEED = 20261211

REPO_ROOT = Path(__file__).resolve().parents[2]
BARE_ADAPTER = REPO_ROOT / "bench" / "adapters" / "bare_receiver.mjs"


def generate_deterministic_fixture(
    dest_path: Path,
    *,
    size_bytes: int = DEFAULT_FIXTURE_BYTES,
    seed: int = DEFAULT_FIXTURE_SEED,
) -> dict[str, Any]:
    """Generate a deterministic incompressible fixture via SHA-256 CTR blocks."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    hasher = hashlib.sha256()
    written = 0
    block_idx = 0
    chunk_target = 65_536
    # Deterministic SHA-256 CTR stream: fast in stdlib, incompressible, reproducible.
    seed_prefix = f"peartube-bench-fixture-v1:{seed}:".encode("ascii")
    with open(dest_path, "wb") as handle:
        while written < size_bytes:
            buf = bytearray()
            need = min(chunk_target, size_bytes - written)
            while len(buf) < need:
                block = hashlib.sha256(seed_prefix + block_idx.to_bytes(8, "little")).digest()
                buf.extend(block)
                block_idx += 1
            view = memoryview(buf)[:need]
            handle.write(view)
            hasher.update(view)
            written += need
    return {
        "id": f"deterministic-{size_bytes // (1024 * 1024)}m-seed{seed}",
        "bytes": size_bytes,
        "sha256": hasher.hexdigest(),
        "seed": seed,
        "generator": "sha256-ctr-v1",
        "path": str(dest_path),
    }


def resolve_bare_binary(repo_root: Path = REPO_ROOT, explicit: str | None = None) -> Path:
    """Resolve the repository's actual pinned `bare` binary (never Node.js)."""
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_bare = os.environ.get("PEARTUBE_BARE_BIN")
    if env_bare:
        candidates.append(Path(env_bare))
    candidates.append(repo_root / "node_modules" / ".bin" / "bare")
    which_bare = shutil.which("bare")
    if which_bare:
        candidates.append(Path(which_bare))
    for cand in candidates:
        if cand.is_file() and os.access(cand, os.X_OK):
            return cand.resolve()
    raise FileNotFoundError(
        "pinned Bare binary not found; expected node_modules/.bin/bare or PEARTUBE_BARE_BIN"
    )


def _read_json_line(proc: subprocess.Popen[str], timeout_s: float) -> dict[str, Any]:
    """Read one JSON object line from a subprocess stdout with timeout."""
    assert proc.stdout is not None
    deadline = time.monotonic() + timeout_s
    fd = proc.stdout.fileno()
    buf = ""
    while time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        ready, _, _ = select.select([fd], [], [], min(remaining, 0.5))
        if ready:
            line = proc.stdout.readline()
            if not line:
                stderr_out = proc.stderr.read() if proc.stderr else ""
                raise RuntimeError(
                    f"process exited early (rc={proc.poll()}): {stderr_out[-600:]}"
                )
            text = line.strip()
            if text.startswith("{"):
                return json.loads(text)
            buf += text + "\n"
        elif proc.poll() is not None:
            stderr_out = proc.stderr.read() if proc.stderr else ""
            raise RuntimeError(
                f"process exited (rc={proc.returncode}) before JSON event: {stderr_out[-600:]}"
            )
    raise TimeoutError(f"timed out after {timeout_s}s waiting for JSON event; log={buf[-300:]}")


def _run_verifier_subprocess(
    *,
    url: str,
    start: int,
    expected_bytes: int,
    total_size: int,
    expected_sha256: str,
    mode: str = "positive",
    timeout_s: float = 120.0,
    rate_bytes_per_s: float | None = None,
) -> dict[str, Any]:
    """Launch `bench/lib/verifier.py` in a separate OS process."""
    cmd = [
        sys.executable,
        "-m",
        "bench.lib.verifier",
        "--url",
        url,
        "--start",
        str(start),
        "--bytes",
        str(expected_bytes),
        "--total-size",
        str(total_size),
        "--sha256",
        expected_sha256,
        "--timeout",
        str(timeout_s),
        "--mode",
        mode,
    ]
    if rate_bytes_per_s is not None:
        cmd.extend(["--rate", str(rate_bytes_per_s)])
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + (
        os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""
    )
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout_s + 30.0,
    )
    lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip().startswith("{")]
    if not lines:
        raise RuntimeError(
            f"verifier subprocess ({mode}) produced no JSON (rc={proc.returncode}): "
            f"{proc.stderr[-600:]}"
        )
    return json.loads(lines[-1])


def start_seeder(
    fixture_path: Path,
    *,
    bare_bin: Path | None = None,
    rust_seed_bin: Path | None = None,
    timeout_s: float = 60.0,
) -> tuple[subprocess.Popen[str], dict[str, Any]]:
    """Start either a Rust `seed_ab` or Bare `bare_receiver.mjs seed` seeder."""
    if rust_seed_bin is not None:
        cmd = [str(rust_seed_bin), str(fixture_path)]
    else:
        resolved_bare = resolve_bare_binary(explicit=str(bare_bin) if bare_bin else None)
        cmd = [str(resolved_bare), str(BARE_ADAPTER), "seed", str(fixture_path)]
    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    try:
        ready = _read_json_line(proc, timeout_s=timeout_s)
        if ready.get("event") != "seed":
            raise RuntimeError(f"unexpected seeder event: {ready}")
        return proc, ready
    except Exception:
        proc.kill()
        proc.wait(timeout=5)
        raise


def stop_process(proc: subprocess.Popen[str] | None, timeout_s: float = 15.0) -> None:
    """Gracefully close stdin and wait for process exit, killing on timeout."""
    if proc is None:
        return
    try:
        if proc.stdin and not proc.stdin.closed:
            proc.stdin.close()
    except OSError:
        pass
    try:
        proc.wait(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def run_negative_controls(
    *,
    fixture: dict[str, Any],
    bare_bin: Path | None = None,
    rust_seed_bin: Path | None = None,
    timeout_s: float = 60.0,
) -> dict[str, Any]:
    """Run both mandatory Phase-1 negative controls:
    1. wrong_hash: live seeder + live receiver, corrupted expected SHA-256 -> verifier must reject.
    2. seeder_offline: seeder closed after dial -> HTTP Range fetch must fail visibly.
    """
    seeder_proc, seed_info = start_seeder(
        Path(fixture["path"]),
        bare_bin=bare_bin,
        rust_seed_bin=rust_seed_bin,
        timeout_s=timeout_s,
    )
    resolved_bare = resolve_bare_binary(explicit=str(bare_bin) if bare_bin else None)
    cfg = {
        "host": "127.0.0.1",
        "worklet": True,
        "peers": [seed_info["peer"]],
        "entry": seed_info["entry"],
    }
    recv_proc: subprocess.Popen[str] | None = None
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tmp:
        json.dump(cfg, tmp)
        cfg_path = tmp.name
    try:
        recv_proc = subprocess.Popen(
            [str(resolved_bare), str(BARE_ADAPTER), "serve", cfg_path],
            cwd=str(REPO_ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        ready = _read_json_line(recv_proc, timeout_s=timeout_s)
        url = ready["url"]

        # Control 1: wrong expected hash (on first 1 MiB slice for speed, full proof check).
        probe_bytes = min(fixture["bytes"], 1024 * 1024)
        wrong_hash = _run_verifier_subprocess(
            url=url,
            start=0,
            expected_bytes=probe_bytes,
            total_size=fixture["bytes"],
            expected_sha256=fixture["sha256"],
            mode="wrong-hash",
            timeout_s=30.0,
        )

        # Control 2: terminate seeder and start a fresh uncached receiver targeting the dead port.
        stop_process(recv_proc)
        recv_proc = None
        stop_process(seeder_proc)
        seeder_proc = None

        offline_cfg = dict(cfg, skipConnect=True)
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tmp2:
            json.dump(offline_cfg, tmp2)
            offline_cfg_path = tmp2.name
        try:
            recv_proc = subprocess.Popen(
                [str(resolved_bare), str(BARE_ADAPTER), "serve", offline_cfg_path],
                cwd=str(REPO_ROOT),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
            offline_ready = _read_json_line(recv_proc, timeout_s=30.0)
            seeder_offline = _run_verifier_subprocess(
                url=offline_ready["url"],
                start=0,
                expected_bytes=probe_bytes,
                total_size=fixture["bytes"],
                expected_sha256=fixture["sha256"],
                mode="seeder-offline",
                timeout_s=4.0,
            )
        finally:
            try:
                os.unlink(offline_cfg_path)
            except OSError:
                pass

        return {
            "wrong_hash": wrong_hash,
            "seeder_offline": seeder_offline,
            "wrong_hash_rejected": bool(wrong_hash.get("rejected")),
            "seeder_offline_rejected": bool(seeder_offline.get("rejected")),
        }
    finally:
        stop_process(recv_proc)
        stop_process(seeder_proc)
        try:
            os.unlink(cfg_path)
        except OSError:
            pass


def run_trial(
    *,
    trial_id: str,
    pair_index: int,
    order_in_pair: int,
    arm: str,
    warmup: bool,
    fixture: dict[str, Any],
    seed_info: dict[str, Any],
    negative_controls: dict[str, bool],
    bare_bin: Path | None = None,
    rust_serve_bin: Path | None = None,
    affinity_prefix: list[str] | None = None,
    host_gate_kwargs: dict[str, Any] | None = None,
    max_fd_leak: int = 2,
    timeout_s: float = 120.0,
    rate_bytes_per_s: float | None = None,
    telemetry_out: Path | None = None,
) -> dict[str, Any]:
    """Execute one timed, externally verified `p2p_range_16m` trial."""
    gate_kw = dict(host_gate_kwargs or {})
    host_pre = hostguard.require_quiet(wait_s=gate_kw.pop("wait_s", 60.0), **gate_kw)
    throttles_pre = host_pre.get("throttles") or hostguard.read_throttle_counts()
    thermal_start = (host_pre.get("thermal") or {}).get("temp_c")
    started_utc = datetime.now(timezone.utc).isoformat()

    cfg = {
        "host": "127.0.0.1",
        "worklet": True,
        "peers": [seed_info["peer"]],
        "entry": seed_info["entry"],
        "start": 0,
        "bytes": fixture["bytes"],
    }
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as tmp:
        json.dump(cfg, tmp)
        cfg_path = tmp.name

    prefix = list(affinity_prefix or [])
    if arm == "js":
        resolved_bare = resolve_bare_binary(explicit=str(bare_bin) if bare_bin else None)
        cmd = [*prefix, str(resolved_bare), str(BARE_ADAPTER), "serve", cfg_path]
    elif arm == "rust":
        if rust_serve_bin is None:
            os.unlink(cfg_path)
            raise FileNotFoundError("Rust serve adapter binary not provided (--rust-serve-bin)")
        cmd = [*prefix, str(rust_serve_bin), cfg_path]
    else:
        os.unlink(cfg_path)
        raise ValueError(f"unsupported arm: {arm}")

    errors: list[str] = []
    recv_proc: subprocess.Popen[str] | None = None
    sampler: ProcessTreeSampler | None = None
    verifier_res: dict[str, Any] | None = None
    rx_before = 0
    rx_after = 0
    active_streams_after = 0
    tele_summary: dict[str, Any] = {}

    try:
        recv_proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        ready = _read_json_line(recv_proc, timeout_s=min(60.0, timeout_s))
        if ready.get("event") != "ready":
            raise RuntimeError(f"receiver did not emit ready event: {ready}")
        rx_before = int(ready.get("peer_rx_bytes") or 0)
        url = ready["url"]

        # Start engine-only process tree sampler AFTER receiver is ready and BEFORE HTTP Range GET.
        sampler = ProcessTreeSampler(recv_proc.pid, interval_s=0.1)
        sampler.start()

        verifier_res = _run_verifier_subprocess(
            url=url,
            start=0,
            expected_bytes=fixture["bytes"],
            total_size=fixture["bytes"],
            expected_sha256=fixture["sha256"],
            mode="positive",
            timeout_s=timeout_s,
            rate_bytes_per_s=rate_bytes_per_s,
        )

        # Allow any in-flight HTTP close/destroy callbacks to settle before sampling final FDs.
        time.sleep(0.15)
        if recv_proc.stdin and not recv_proc.stdin.closed:
            recv_proc.stdin.write("stats\n")
            recv_proc.stdin.flush()
            stats_evt = _read_json_line(recv_proc, timeout_s=10.0)
            rx_after = int(stats_evt.get("peer_rx_bytes") or 0)
            active_streams_after = int(stats_evt.get("active_streams") or 0)

        tele_summary = sampler.stop()
        if recv_proc.stdin and not recv_proc.stdin.closed:
            recv_proc.stdin.close()
        try:
            final_evt = _read_json_line(recv_proc, timeout_s=15.0)
            if final_evt.get("event") == "final":
                rx_after = max(rx_after, int(final_evt.get("peer_rx_bytes") or 0))
                active_streams_after = int(final_evt.get("active_streams") or 0)
        except (RuntimeError, TimeoutError):
            pass
        recv_proc.wait(timeout=15.0)
    except Exception as exc:
        errors.append(str(exc))
        if sampler is not None and not tele_summary:
            tele_summary = sampler.stop()
    finally:
        stop_process(recv_proc)
        try:
            os.unlink(cfg_path)
        except OSError:
            pass

    host_post = hostguard.state(window_s=0.25)
    throttles_post = host_post.get("throttles") or hostguard.read_throttle_counts()
    t_delta = hostguard.throttle_delta(throttles_pre, throttles_post)
    thermal_end = (host_post.get("thermal") or {}).get("temp_c")

    # Write per-trial telemetry JSONL if requested.
    trial_artifacts: list[str] = []
    if telemetry_out is not None and tele_summary.get("samples"):
        telemetry_out.parent.mkdir(parents=True, exist_ok=True)
        with open(telemetry_out, "a", encoding="utf-8") as handle:
            for sample in tele_summary["samples"]:
                handle.write(json.dumps({"trial_id": trial_id, "arm": arm, **sample}) + "\n")
        trial_artifacts.append(str(telemetry_out))

    v_proof = (verifier_res or {}).get("proof") or {}
    v_metrics = (verifier_res or {}).get("metrics") or {}
    v_parity = (verifier_res or {}).get("parity") or {}
    errors.extend((verifier_res or {}).get("errors") or [])

    peer_rx_delta = max(0, rx_after - rx_before)
    actual_bytes = int(v_proof.get("actual_bytes") or 0)
    cpu_s = tele_summary.get("cpu_s_delta")
    cpu_s_per_gib = (
        round(cpu_s * (1024 ** 3) / actual_bytes, 6)
        if (cpu_s is not None and actual_bytes > 0)
        else None
    )
    fd_delta = tele_summary.get("fd_delta")
    fd_leak_ok = (fd_delta is None or fd_delta <= max_fd_leak) and active_streams_after == 0
    silent_drop_ok = (actual_bytes == fixture["bytes"]) and (peer_rx_delta > 0)

    if peer_rx_delta <= 0:
        errors.append(f"peer_rx_delta_bytes={peer_rx_delta} must be > 0")
    if not fd_leak_ok:
        errors.append(
            f"fd_leak_detected: fd_delta={fd_delta} (max {max_fd_leak}), "
            f"active_streams_after={active_streams_after}"
        )

    throttled = bool(
        t_delta.get("supported")
        and ((t_delta.get("package") or 0) > 0 or (t_delta.get("core") or 0) > 0)
    )
    ok = len(errors) == 0 and bool((verifier_res or {}).get("ok"))
    excluded = throttled
    exclusion_reason = "thermal_throttle_delta_nonzero" if throttled else None

    return {
        "trial_id": trial_id,
        "pair_index": pair_index,
        "order_in_pair": order_in_pair,
        "arm": arm,
        "case": CASE_ID,
        "warmup": warmup,
        "started_utc": started_utc,
        "ok": ok,
        "excluded": excluded,
        "exclusion_reason": exclusion_reason,
        "host_pre": host_pre,
        "host_post": host_post,
        "thermal_c_start": thermal_start,
        "thermal_c_end": thermal_end,
        "throttle_delta": t_delta,
        "metrics": {
            "ttfb_ms": v_metrics.get("ttfb_ms"),
            "elapsed_s": v_metrics.get("elapsed_s"),
            "goodput_mbps": v_metrics.get("goodput_mbps"),
            "mid80_goodput_mbps": v_metrics.get("mid80_goodput_mbps"),
            "bytes": actual_bytes,
            "cpu_s": cpu_s,
            "cpu_s_per_gib": cpu_s_per_gib,
            "pss_bytes": tele_summary.get("pss_peak_bytes"),
            "private_dirty_bytes": tele_summary.get("private_dirty_peak_bytes"),
            "rss_bytes": tele_summary.get("rss_peak_bytes"),
            "fd_start": tele_summary.get("fd_start"),
            "fd_end": tele_summary.get("fd_end"),
            "fd_delta": fd_delta,
            "threads_peak": tele_summary.get("threads_peak"),
            "chunk_latency_ms": v_metrics.get("chunk_latency_ms"),
        },
        "proof": {
            "verifier_sha256": v_proof.get("verifier_sha256") or verifier_source_sha256(),
            "http_status": v_proof.get("http_status"),
            "content_range": v_proof.get("content_range"),
            "expected_content_range": v_proof.get("expected_content_range")
            or f"bytes 0-{fixture['bytes'] - 1}/{fixture['bytes']}",
            "expected_bytes": fixture["bytes"],
            "actual_bytes": actual_bytes,
            "expected_sha256": fixture["sha256"],
            "actual_sha256": v_proof.get("actual_sha256"),
            "peer_rx_delta_bytes": peer_rx_delta,
            "positive_control_ok": bool((verifier_res or {}).get("ok")),
            "negative_controls": {
                "seeder_offline_rejected": bool(negative_controls.get("seeder_offline_rejected")),
                "wrong_hash_rejected": bool(negative_controls.get("wrong_hash_rejected")),
            },
        },
        "parity": {
            "canonical_status": v_parity.get("canonical_status"),
            "canonical_range": v_parity.get("canonical_range"),
            "canonical_headers": v_parity.get("canonical_headers") or {},
            "fd_leak_ok": fd_leak_ok,
            "silent_drop_ok": silent_drop_ok,
        },
        "errors": errors,
        "artifacts": trial_artifacts,
    }
