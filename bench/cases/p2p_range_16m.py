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
import signal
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


def file_range_sha256(path: Path, start: int, length: int) -> str:
    """Compute exact SHA-256 of the byte slice `[start, start + length)` from `path`."""
    if start < 0 or length <= 0:
        raise ValueError(f"invalid range: start={start}, length={length}")
    hasher = hashlib.sha256()
    remaining = length
    with open(path, "rb") as handle:
        handle.seek(start)
        while remaining > 0:
            chunk = handle.read(min(65_536, remaining))
            if not chunk:
                raise ValueError(
                    f"fixture {path} shorter than requested range [{start}, {start + length})"
                )
            hasher.update(chunk)
            remaining -= len(chunk)
    return hasher.hexdigest()


def resolve_bare_binary(repo_root: Path | None = None, explicit: str | None = None) -> Path:
    """Resolve the repository's actual pinned `bare` binary (never Node.js)."""
    root = REPO_ROOT if repo_root is None else repo_root
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_bare = os.environ.get("PEARTUBE_BARE_BIN")
    if env_bare:
        candidates.append(Path(env_bare))
    candidates.append(root / "node_modules" / ".bin" / "bare")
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
    result = json.loads(lines[-1])
    result["returncode"] = proc.returncode
    if proc.returncode != 0:
        errs = list(result.get("errors") or [])
        stderr_tail = proc.stderr[-600:].strip()
        note = f" ({stderr_tail})" if stderr_tail else ""
        errs.append(f"verifier_subprocess_nonzero_exit ({mode}): rc={proc.returncode}{note}")
        result["errors"] = errs
        if mode == "positive":
            result["ok"] = False
        else:
            result["rejected"] = False
        if not result.get("failure_code"):
            result["failure_code"] = "verifier_nonzero_exit"
    return result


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
        start_new_session=(os.name == "posix"),
    )
    try:
        ready = _read_json_line(proc, timeout_s=timeout_s)
        if ready.get("event") != "seed":
            raise RuntimeError(f"unexpected seeder event: {ready}")
        return proc, ready
    except Exception:
        stop_process(proc, timeout_s=2.0)
        raise


def stop_process(proc: subprocess.Popen[str] | None, timeout_s: float = 15.0) -> dict[str, Any]:
    """Gracefully close stdin, verify clean exit & process-group cleanup, and close pipes."""
    if proc is None:
        return {
            "returncode": None,
            "killed": False,
            "stray_processes_killed": False,
            "stderr": "",
        }
    pgid: int | None = None
    if os.name == "posix":
        try:
            cand_pgid = os.getpgid(proc.pid)
            if cand_pgid == proc.pid:
                pgid = cand_pgid
        except OSError:
            pgid = None

    killed = False
    stray_killed = False
    stderr_tail = ""
    try:
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass

        try:
            proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            killed = True
            if pgid is not None:
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except OSError:
                    proc.kill()
            else:
                proc.kill()
            proc.wait(timeout=5)

        if pgid is not None:
            try:
                os.killpg(pgid, 0)
            except ProcessLookupError:
                pass
            except OSError:
                pass
            else:
                stray_killed = True
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except OSError:
                    pass

        if proc.stderr and not proc.stderr.closed:
            try:
                stderr_tail = proc.stderr.read()[-600:].strip()
            except OSError:
                stderr_tail = ""
    finally:
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    pass

    return {
        "returncode": proc.returncode,
        "killed": killed,
        "stray_processes_killed": stray_killed,
        "stderr": stderr_tail,
    }


def _teardown_errors(label: str, teardown: dict[str, Any]) -> list[str]:
    errs: list[str] = []
    if teardown.get("killed"):
        errs.append(f"{label}_teardown_killed: process did not exit cleanly before timeout")
    if teardown.get("stray_processes_killed"):
        errs.append(f"{label}_stray_processes_killed: descendant processes remained after exit")
    rc = teardown.get("returncode")
    if rc not in (0, None):
        stderr_note = f" ({teardown['stderr']})" if teardown.get("stderr") else ""
        errs.append(f"{label}_nonzero_exit: rc={rc}{stderr_note}")
    return errs


def run_negative_controls(
    *,
    fixture: dict[str, Any],
    bare_bin: Path | None = None,
    rust_seed_bin: Path | None = None,
    timeout_s: float = 60.0,
) -> dict[str, Any]:
    """Run same-range positive control and both mandatory Phase-1 negative controls:
    0. positive_control: live seeder + live receiver on [0, probe_bytes) with exact range SHA-256.
    1. wrong_hash: same range with mutated expected SHA-256 -> HTTP 206 rejected specifically for sha256_mismatch.
    2. seeder_offline: seeder closed -> uncached receiver HTTP Range fetch fails via transport/HTTP/incomplete transfer.
    """
    probe_bytes = min(int(fixture["bytes"]), 1024 * 1024)
    probe_sha256 = file_range_sha256(Path(fixture["path"]), 0, probe_bytes)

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
    control_errors: list[str] = []
    live_storage_dir: str | None = None
    offline_storage_dir: str | None = None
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
            start_new_session=(os.name == "posix"),
        )
        ready = _read_json_line(recv_proc, timeout_s=timeout_s)
        live_storage_dir = ready.get("storage")
        url = ready["url"]

        # Same-range positive control: exact 1 MiB slice must verify against its exact 1 MiB SHA-256.
        positive_control = _run_verifier_subprocess(
            url=url,
            start=0,
            expected_bytes=probe_bytes,
            total_size=fixture["bytes"],
            expected_sha256=probe_sha256,
            mode="positive",
            timeout_s=30.0,
        )

        # Control 1: wrong expected hash on the exact same 1 MiB slice (mutating probe_sha256).
        wrong_hash = _run_verifier_subprocess(
            url=url,
            start=0,
            expected_bytes=probe_bytes,
            total_size=fixture["bytes"],
            expected_sha256=probe_sha256,
            mode="wrong-hash",
            timeout_s=30.0,
        )

        # Control 2: terminate live control receiver and seeder, checking clean exit codes.
        live_recv_td = stop_process(recv_proc)
        recv_proc = None
        control_errors.extend(_teardown_errors("control_live_receiver", live_recv_td))
        if live_storage_dir and Path(live_storage_dir).exists():
            control_errors.append(f"control_live_receiver_storage_not_cleaned: {live_storage_dir}")
            shutil.rmtree(live_storage_dir, ignore_errors=True)
            live_storage_dir = None

        seeder_td = stop_process(seeder_proc)
        seeder_proc = None
        control_errors.extend(_teardown_errors("control_seeder", seeder_td))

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
                start_new_session=(os.name == "posix"),
            )
            offline_ready = _read_json_line(recv_proc, timeout_s=30.0)
            offline_storage_dir = offline_ready.get("storage")
            seeder_offline = _run_verifier_subprocess(
                url=offline_ready["url"],
                start=0,
                expected_bytes=probe_bytes,
                total_size=fixture["bytes"],
                expected_sha256=probe_sha256,
                mode="seeder-offline",
                timeout_s=4.0,
            )
        finally:
            offline_recv_td = stop_process(recv_proc)
            recv_proc = None
            control_errors.extend(_teardown_errors("control_offline_receiver", offline_recv_td))
            if offline_storage_dir and Path(offline_storage_dir).exists():
                control_errors.append(
                    f"control_offline_receiver_storage_not_cleaned: {offline_storage_dir}"
                )
                shutil.rmtree(offline_storage_dir, ignore_errors=True)
                offline_storage_dir = None
            try:
                os.unlink(offline_cfg_path)
            except OSError:
                pass

        controls_teardown_ok = len(control_errors) == 0
        return {
            "probe_bytes": probe_bytes,
            "probe_sha256": probe_sha256,
            "positive_control": positive_control,
            "positive_control_ok": bool(positive_control.get("ok")) and controls_teardown_ok,
            "wrong_hash": wrong_hash,
            "seeder_offline": seeder_offline,
            "wrong_hash_rejected": bool(wrong_hash.get("rejected")) and controls_teardown_ok,
            "seeder_offline_rejected": bool(seeder_offline.get("rejected")) and controls_teardown_ok,
            "controls_teardown_ok": controls_teardown_ok,
            "control_errors": control_errors,
        }
    finally:
        stop_process(recv_proc)
        stop_process(seeder_proc)
        if live_storage_dir and Path(live_storage_dir).exists():
            shutil.rmtree(live_storage_dir, ignore_errors=True)
        if offline_storage_dir and Path(offline_storage_dir).exists():
            shutil.rmtree(offline_storage_dir, ignore_errors=True)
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
    if negative_controls.get("positive_control_ok") is False:
        errors.append("same_range_positive_control_failed")
    for ctrl_err in negative_controls.get("control_errors") or []:
        errors.append(str(ctrl_err))

    recv_proc: subprocess.Popen[str] | None = None
    sampler: ProcessTreeSampler | None = None
    verifier_res: dict[str, Any] | None = None
    storage_dir: str | None = None
    rx_before = 0
    rx_after = 0
    active_streams_after = 0
    tele_summary: dict[str, Any] = {}
    teardown: dict[str, Any] = {
        "returncode": None,
        "killed": False,
        "stray_processes_killed": False,
        "stderr": "",
    }

    try:
        recv_proc = subprocess.Popen(
            cmd,
            cwd=str(REPO_ROOT),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            start_new_session=(os.name == "posix"),
        )
        ready = _read_json_line(recv_proc, timeout_s=min(60.0, timeout_s))
        if ready.get("event") != "ready":
            raise RuntimeError(f"receiver did not emit ready event: {ready}")
        storage_dir = ready.get("storage")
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
            if stats_evt.get("event") != "stats":
                errors.append(f"receiver_stats_event_unexpected: {stats_evt.get('event')!r}")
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
            else:
                errors.append(f"receiver_final_event_unexpected: {final_evt.get('event')!r}")
        except (RuntimeError, TimeoutError) as exc:
            errors.append(f"receiver_final_event_error: {exc}")
    except Exception as exc:
        errors.append(str(exc))
        if sampler is not None and not tele_summary:
            tele_summary = sampler.stop()
    finally:
        teardown = stop_process(recv_proc)
        if recv_proc is not None:
            if teardown["killed"]:
                errors.append("receiver_teardown_killed: process did not exit cleanly before timeout")
            if teardown["stray_processes_killed"]:
                errors.append("receiver_stray_processes_killed: descendant processes remained after exit")
            if teardown["returncode"] != 0:
                stderr_note = f" ({teardown['stderr']})" if teardown["stderr"] else ""
                errors.append(f"receiver_nonzero_exit: rc={teardown['returncode']}{stderr_note}")
        if storage_dir and Path(storage_dir).exists():
            errors.append(f"receiver_storage_not_cleaned: {storage_dir}")
            shutil.rmtree(storage_dir, ignore_errors=True)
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
    fd_start = tele_summary.get("fd_start")
    fd_end = tele_summary.get("fd_end")
    fd_delta = tele_summary.get("fd_delta")
    fd_missing = fd_start is None or fd_end is None or fd_delta is None
    fd_leak_ok = (not fd_missing) and (fd_delta <= max_fd_leak) and (active_streams_after == 0)
    silent_drop_ok = (actual_bytes == fixture["bytes"]) and (peer_rx_delta > 0)

    if peer_rx_delta <= 0:
        errors.append(f"peer_rx_delta_bytes={peer_rx_delta} must be > 0")
    if fd_missing:
        errors.append(
            f"fd_telemetry_missing: fd_start={fd_start}, fd_end={fd_end}, fd_delta={fd_delta}"
        )
    elif not fd_leak_ok:
        errors.append(
            f"fd_leak_detected: fd_delta={fd_delta} (max {max_fd_leak}), "
            f"active_streams_after={active_streams_after}"
        )

    throttled = bool(
        t_delta.get("supported")
        and ((t_delta.get("package") or 0) > 0 or (t_delta.get("core") or 0) > 0)
    )
    positive_ok = bool((verifier_res or {}).get("ok")) and bool(
        negative_controls.get("positive_control_ok", True)
    )
    ok = len(errors) == 0 and positive_ok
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
            "fd_start": fd_start,
            "fd_end": fd_end,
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
            "positive_control_ok": positive_ok,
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
